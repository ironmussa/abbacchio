//! Experimental Rust ingest server for Abbacchio.
//!
//! Serves the Bun API's HTTP contract over the same SQLite schema: log, metric
//! and trace ingestion, log queries, channels, stats and the SSE stream.
//! It also serves the dashboard build in production.

mod channels;
mod model;
mod ratelimit;
mod site;
mod sql;
mod store;
mod telemetry;

use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::rejection::BytesRejection;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Query, Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::stream::{self, Stream, StreamExt};
use serde_json::{json, Value};
use tokio::sync::broadcast;
use tokio_stream::wrappers::BroadcastStream;

use channels::Channels;
use model::{normalize_otlp, normalize_plain, now_ms, Identity, LogEntry, OtlpLogsRequest, DEFAULT_CHANNEL};
use ratelimit::{Decision, RateLimiter};
use store::{FtsMode, LogFilter, Store, StoreConfig};
use telemetry::{
    parse_metrics, parse_traces, ChannelBuffer, MetricDataPoint, OtlpMetricsRequest, OtlpTracesRequest, TraceSpan,
};

#[derive(Clone)]
enum StreamEvent {
    Logs(Arc<Vec<LogEntry>>),
    Clear(Option<String>),
}

struct AppState {
    store: Store,
    metrics: ChannelBuffer<MetricDataPoint>,
    traces: ChannelBuffer<TraceSpan>,
    channels: Channels,
    events: broadcast::Sender<StreamEvent>,
    open_streams: AtomicUsize,
    max_streams: usize,
    max_batch_size: usize,
    max_single_log_size: usize,
    max_payload_size: usize,
    api_key: Option<String>,
    /// None when `ENABLE_RATE_LIMIT=false`.
    rate_limiter: Option<RateLimiter>,
    /// Believe X-Forwarded-For / X-Real-IP. Only safe behind a proxy that sets them.
    trust_proxy: bool,
    production: bool,
    sql_enabled: bool,
    log_otlp_ingest: bool,
    cors_origins: CorsOrigins,
    /// The dashboard build to serve, when there is one and this is production.
    dashboard: Option<PathBuf>,
    port: u16,
    started: Instant,
}

type Shared = Arc<AppState>;
type Params = Query<HashMap<String, String>>;

fn env_or<T: std::str::FromStr>(name: &str, default: T) -> T {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

/// Parse the lines of a `.env` file: `KEY=value`, optional quotes, `#` comments.
fn parse_env(contents: &str) -> Vec<(String, String)> {
    contents
        .lines()
        .filter_map(|line| {
            let line = line.trim();
            let line = line.strip_prefix("export ").unwrap_or(line);
            let (key, value) = line.split_once('=')?;
            let (key, value) = (key.trim(), value.trim());

            if key.is_empty() || key.starts_with('#') {
                return None;
            }

            let quoted = ['"', '\'']
                .into_iter()
                .find_map(|quote| value.strip_prefix(quote)?.strip_suffix(quote));

            // Outside quotes, ` #` starts a comment.
            let value = quoted.unwrap_or_else(|| value.split(" #").next().unwrap_or(value).trim_end());

            Some((key.to_owned(), value.to_owned()))
        })
        .collect()
}

/// Load `.env` from the working directory, as the Bun server does. Variables
/// already in the environment win.
fn load_dotenv() {
    let Ok(contents) = std::fs::read_to_string(".env") else {
        return;
    };

    for (key, value) in parse_env(&contents) {
        if std::env::var_os(&key).is_none() {
            std::env::set_var(key, value);
        }
    }
}

fn db_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());

    match std::env::var("SQLITE_PATH") {
        Ok(path) if !path.is_empty() => match path.strip_prefix("~/") {
            Some(rest) => PathBuf::from(home).join(rest),
            None => PathBuf::from(path),
        },
        _ => PathBuf::from(home).join(".abbacchio").join("logs.db"),
    }
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.is_empty())
}

fn param<'a>(params: &'a HashMap<String, String>, name: &str) -> Option<&'a str> {
    params.get(name).map(String::as_str).filter(|v| !v.is_empty())
}

fn channel_of(headers: &HeaderMap, params: &HashMap<String, String>) -> String {
    header(headers, "x-channel")
        .or_else(|| param(params, "channel"))
        .unwrap_or(DEFAULT_CHANNEL)
        .to_owned()
}

fn identity_of(headers: &HeaderMap) -> Identity {
    Identity {
        source: header(headers, "x-source").map(str::to_owned),
        instance_id: header(headers, "x-instance-id").map(str::to_owned),
    }
}

fn error(status: StatusCode, body: Value) -> Response {
    (status, Json(body)).into_response()
}

/// Hand a batch to the buffers, the SSE subscribers and the writer.
async fn accept(state: &AppState, entries: Vec<LogEntry>) -> bool {
    if entries.is_empty() {
        return true;
    }

    let entries = Arc::new(entries);

    state.channels.record(&entries, now_ms());

    if state.events.receiver_count() > 0 {
        let _ = state.events.send(StreamEvent::Logs(entries.clone()));
    }

    state.store.insert(entries).await
}

fn unavailable() -> Response {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        json!({ "error": "Server is shutting down" }),
    )
}

type Body = Result<Bytes, BytesRejection>;

fn payload_too_large(message: Option<String>) -> Response {
    let body = match message {
        Some(message) => json!({ "error": "Payload Too Large", "message": message }),
        None => json!({ "error": "Payload Too Large" }),
    };

    error(StatusCode::PAYLOAD_TOO_LARGE, body)
}

fn bad_request(message: impl Into<String>) -> Response {
    error(
        StatusCode::BAD_REQUEST,
        json!({ "error": "Bad Request", "message": message.into() }),
    )
}

/// The request body, or the response for one that is over `MAX_PAYLOAD_SIZE` or could not be read.
fn read_body(body: Body) -> Result<Bytes, Box<Response>> {
    body.map_err(|rejection| {
        Box::new(if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE {
            payload_too_large(None)
        } else {
            error(StatusCode::BAD_REQUEST, json!({ "error": "Invalid request body" }))
        })
    })
}

/// Whether a log is over `limit`, measured as the Bun server does: the
/// length of its compact JSON in UTF-16 code units.
fn exceeds_size(log: &serde_json::Map<String, Value>, limit: usize) -> bool {
    let Ok(json) = serde_json::to_string(log) else {
        return true;
    };

    // UTF-8 never takes fewer bytes than UTF-16 takes units, so only a log
    // over the limit in bytes needs the exact count.
    json.len() > limit && json.encode_utf16().count() > limit
}

const NOT_AN_OBJECT: &str = "Log entry must be a JSON object";
const LOG_TOO_LARGE: &str = "Log entry exceeds maximum allowed size";

/// POST /api/logs: one log object, or `{ "logs": [...] }`.
async fn ingest_logs(State(state): State<Shared>, Query(params): Params, headers: HeaderMap, body: Body) -> Response {
    let body = match read_body(body) {
        Ok(body) => body,
        Err(response) => return *response,
    };

    let channel = channel_of(&headers, &params);
    let identity = identity_of(&headers);

    let Ok(value) = serde_json::from_slice::<Value>(&body) else {
        return error(
            StatusCode::BAD_REQUEST,
            json!({ "error": "Invalid JSON", "message": "Request body must be valid JSON" }),
        );
    };

    let Value::Object(mut raw) = value else {
        return bad_request(NOT_AN_OBJECT);
    };

    // No log can be over the limit when the whole body is under it, which
    // spares measuring each one on the usual small batch.
    let measure = body.len() > state.max_single_log_size;
    let too_large = |log: &serde_json::Map<String, Value>| measure && exceeds_size(log, state.max_single_log_size);

    let entries = match raw.remove("logs") {
        Some(Value::Array(logs)) => {
            if logs.len() > state.max_batch_size {
                return payload_too_large(Some("Batch size exceeds maximum allowed".into()));
            }

            let mut entries = Vec::with_capacity(logs.len());

            for (index, log) in logs.into_iter().enumerate() {
                let Value::Object(log) = log else {
                    return bad_request(format!("Log entry at index {index}: {NOT_AN_OBJECT}"));
                };

                if too_large(&log) {
                    return payload_too_large(Some(format!("Log entry at index {index}: {LOG_TOO_LARGE}")));
                }

                entries.push(normalize_plain(log, &channel, &identity));
            }

            entries
        }
        Some(_) => return bad_request("logs must be an array"),
        None => {
            if too_large(&raw) {
                return payload_too_large(Some(LOG_TOO_LARGE.into()));
            }

            vec![normalize_plain(raw, &channel, &identity)]
        }
    };

    let received = entries.len();

    if !accept(&state, entries).await {
        return unavailable();
    }

    (
        StatusCode::CREATED,
        Json(json!({ "received": received, "channel": channel })),
    )
        .into_response()
}

/// POST /v1/logs: OTLP/HTTP JSON.
async fn ingest_otlp_logs(
    State(state): State<Shared>,
    Query(params): Params,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let body = match read_body(body) {
        Ok(body) => body,
        Err(response) => return *response,
    };

    let Ok(request) = serde_json::from_slice::<OtlpLogsRequest>(&body) else {
        return error(StatusCode::BAD_REQUEST, json!({ "error": "Invalid OTLP JSON" }));
    };

    let entries = normalize_otlp(request, &channel_of(&headers, &params), &identity_of(&headers));

    if !accept(&state, entries).await {
        return unavailable();
    }

    Json(json!({})).into_response()
}

/// POST /v1/metrics: OTLP/HTTP JSON.
async fn ingest_otlp_metrics(
    State(state): State<Shared>,
    Query(params): Params,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let body = match read_body(body) {
        Ok(body) => body,
        Err(response) => return *response,
    };

    let Ok(request) = serde_json::from_slice::<OtlpMetricsRequest>(&body) else {
        return error(StatusCode::BAD_REQUEST, json!({ "error": "Invalid OTLP JSON" }));
    };

    let points = parse_metrics(request, &channel_of(&headers, &params));

    if !points.is_empty() {
        state.metrics.add_batch(&points);

        if !state.store.insert_metrics(points).await {
            return unavailable();
        }
    }

    Json(json!({})).into_response()
}

/// POST /v1/traces: OTLP/HTTP JSON.
async fn ingest_otlp_traces(
    State(state): State<Shared>,
    Query(params): Params,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let body = match read_body(body) {
        Ok(body) => body,
        Err(response) => return *response,
    };

    let Ok(request) = serde_json::from_slice::<OtlpTracesRequest>(&body) else {
        return error(StatusCode::BAD_REQUEST, json!({ "error": "Invalid OTLP JSON" }));
    };

    let spans = parse_traces(request, &channel_of(&headers, &params));

    if !spans.is_empty() {
        state.traces.add_batch(&spans);

        if !state.store.insert_spans(spans).await {
            return unavailable();
        }
    }

    Json(json!({})).into_response()
}

/// GET /api/metrics: the buffered data points of one channel.
async fn get_metrics(State(state): State<Shared>, Query(params): Params) -> Response {
    let channel = param(&params, "channel").unwrap_or(DEFAULT_CHANNEL);
    let metrics = state.metrics.get_all(channel);

    Json(json!({ "count": metrics.len(), "metrics": metrics, "channel": channel })).into_response()
}

/// GET /api/traces: the buffered spans of one channel.
async fn get_traces(State(state): State<Shared>, Query(params): Params) -> Response {
    let channel = param(&params, "channel").unwrap_or(DEFAULT_CHANNEL);
    let traces = state.traces.get_all(channel);

    Json(json!({ "count": traces.len(), "traces": traces, "channel": channel })).into_response()
}

/// GET /api/stats: per-channel activity since the server started.
async fn get_stats(State(state): State<Shared>) -> Response {
    Json(json!({ "channels": state.channels.stats() })).into_response()
}

/// DELETE /api/channels?name=: delete a channel and all its data.
async fn delete_channel(State(state): State<Shared>, Query(params): Params) -> Response {
    let Some(name) = param(&params, "name").map(str::to_owned) else {
        return error(
            StatusCode::BAD_REQUEST,
            json!({ "error": "Missing \"name\" query parameter" }),
        );
    };

    if name == DEFAULT_CHANNEL {
        return error(
            StatusCode::BAD_REQUEST,
            json!({ "error": "Cannot delete the default channel" }),
        );
    }

    state.store.clear(Some(name.clone())).await;
    state.channels.remove(&name);

    Json(json!({ "success": true, "channel": name })).into_response()
}

fn list_param(params: &HashMap<String, String>, name: &str) -> Vec<String> {
    param(params, name)
        .map(|v| v.split(',').filter(|s| !s.is_empty()).map(str::to_owned).collect())
        .unwrap_or_default()
}

/// GET /api/logs: the newest logs, or a page after/before a cursor id.
async fn get_logs(State(state): State<Shared>, Query(params): Params) -> Response {
    // Polling for newer logs is answered from memory when it can be. The
    // buffer cannot filter, so a request with filters goes to SQLite.
    if let Some(after_id) = param(&params, "afterId") {
        if param(&params, "levels").is_none() && param(&params, "namespaces").is_none() {
            if let Some(body) = state.channels.after(after_id, param(&params, "channel")) {
                return Json(body).into_response();
            }
        }
    }

    state.store.flush().await;

    let result = tokio::task::spawn_blocking(move || -> rusqlite::Result<Value> {
        let filter = LogFilter {
            channel: param(&params, "channel").map(str::to_owned),
            levels: list_param(&params, "levels"),
            namespaces: list_param(&params, "namespaces"),
        };
        let limit = param(&params, "limit")
            .and_then(|l| l.parse::<i64>().ok())
            .map(|l| l.clamp(1, 10_000));
        let channel = filter.channel.clone().unwrap_or_else(|| "all".into());

        if let Some(after_id) = params.get("afterId").filter(|id| !id.is_empty()) {
            let logs = state.store.after(after_id, &filter, limit.unwrap_or(500))?;

            return Ok(json!({ "count": logs.len(), "logs": logs, "channel": channel }));
        }

        if let Some(before_id) = params.get("beforeId").filter(|id| !id.is_empty()) {
            let (logs, has_more) = state.store.before(before_id, &filter, limit.unwrap_or(500))?;

            return Ok(json!({ "count": logs.len(), "logs": logs, "hasMore": has_more, "channel": channel }));
        }

        let (mut logs, total) = state
            .store
            .newest(&filter, param(&params, "search"), limit.unwrap_or(1000))?;

        // Oldest first for display.
        logs.reverse();

        Ok(json!({ "count": logs.len(), "logs": logs, "total": total, "channel": channel }))
    })
    .await;

    match result {
        Ok(Ok(body)) => Json(body).into_response(),
        Ok(Err(err)) => {
            eprintln!("[logs] query failed: {err}");
            error(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "Query failed" }))
        }
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "Query failed" })),
    }
}

/// DELETE /api/logs: clear one channel, or everything.
async fn clear_logs(State(state): State<Shared>, Query(params): Params) -> Response {
    let channel = param(&params, "channel").map(str::to_owned);

    state.store.clear(channel.clone()).await;

    state.channels.clear(channel.as_deref(), now_ms());

    let _ = state.events.send(StreamEvent::Clear(channel.clone()));

    Json(json!({ "success": true, "channel": channel.unwrap_or_else(|| "all".into()) })).into_response()
}

async fn get_counts(State(state): State<Shared>, Query(params): Params) -> Response {
    state.store.flush().await;

    Json(state.store.counts(param(&params, "channel"))).into_response()
}

/// GET /api/channels: channels that hold logs or received some since the start.
async fn get_channels(State(state): State<Shared>) -> Response {
    let mut channels = state.store.channels();

    channels.extend(state.channels.names());
    channels.sort();
    channels.dedup();

    Json(json!({ "channels": channels })).into_response()
}

async fn health(State(state): State<Shared>) -> Response {
    Json(json!({
        "status": "ok",
        "uptime": state.started.elapsed().as_secs_f64(),
        "channels": state.channels.len(),
    }))
    .into_response()
}

/// POST /api/sql: run one read-only query. Off in production unless `ENABLE_SQL_ENDPOINT=true`.
async fn execute_sql(State(state): State<Shared>, body: Body) -> Response {
    if state.production && !state.sql_enabled {
        return error(
            StatusCode::FORBIDDEN,
            json!({
                "error": "SQL endpoint is disabled in production by default. Set ENABLE_SQL_ENDPOINT=true to override."
            }),
        );
    }

    // Production hides everything but the guard's own messages, which say nothing about the schema.
    let production = state.production;
    let failed = move |message: String, safe: bool| {
        let shown = if production && !safe {
            "Query execution failed".to_owned()
        } else {
            message
        };

        error(StatusCode::BAD_REQUEST, json!({ "error": shown }))
    };

    let body = match read_body(body) {
        Ok(body) => body,
        Err(response) => return *response,
    };

    let Ok(request) = serde_json::from_slice::<Value>(&body) else {
        return failed("Request body must be valid JSON".into(), false);
    };

    let Some(query) = request.get("sql").and_then(Value::as_str).filter(|sql| !sql.is_empty()) else {
        return error(
            StatusCode::BAD_REQUEST,
            json!({ "error": "Missing \"sql\" field in request body" }),
        );
    };

    let query = match sql::prepare(query) {
        Ok(query) => query,
        Err(message) => return failed(message.to_owned(), true),
    };

    // So the query sees what was ingested just before it.
    state.store.flush().await;

    let store_state = state.clone();

    match tokio::task::spawn_blocking(move || store_state.store.execute_sql(&query)).await {
        Ok(Ok(result)) => Json(result).into_response(),
        Ok(Err(err)) => failed(err.to_string(), false),
        Err(_) => failed("Query execution failed".into(), false),
    }
}

/// Who a request counts against: the proxy-reported address when proxies are
/// trusted, otherwise the address of the connection.
fn client_key(state: &AppState, request: &Request) -> String {
    if state.trust_proxy {
        let forwarded = header(request.headers(), "x-forwarded-for")
            .and_then(|chain| chain.split(',').next())
            .map(str::trim)
            .filter(|ip| !ip.is_empty());

        if let Some(ip) = forwarded.or_else(|| header(request.headers(), "x-real-ip")) {
            return ip.to_owned();
        }
    }

    request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map_or_else(|| "unknown".to_owned(), |info| info.0.ip().to_string())
}

fn set_header(response: &mut Response, name: &'static str, value: i64) {
    response
        .headers_mut()
        .insert(HeaderName::from_static(name), HeaderValue::from(value));
}

async fn rate_limit(State(state): State<Shared>, request: Request, next: Next) -> Response {
    let Some(limiter) = state.rate_limiter.as_ref().filter(|_| is_guarded(request.uri().path())) else {
        return next.run(request).await;
    };

    match limiter.check(&client_key(&state, &request), now_ms()) {
        Decision::Allowed { remaining } => {
            let mut response = next.run(request).await;

            set_header(&mut response, "x-ratelimit-limit", limiter.max_requests);
            set_header(&mut response, "x-ratelimit-remaining", remaining);
            response
        }
        Decision::Limited { retry_after_secs } => {
            discard_body(request, state.max_payload_size).await;

            let mut response = error(
                StatusCode::TOO_MANY_REQUESTS,
                json!({ "error": "Too Many Requests", "retryAfter": retry_after_secs }),
            );

            set_header(&mut response, "retry-after", retry_after_secs);
            set_header(&mut response, "x-ratelimit-limit", limiter.max_requests);
            set_header(&mut response, "x-ratelimit-remaining", 0);
            response
        }
    }
}

/// How long a request took, as hono's logger prints it.
fn elapsed_label(elapsed: Duration) -> String {
    let ms = elapsed.as_millis();

    if ms < 1000 {
        format!("{ms}ms")
    } else {
        format!("{}s", (ms as f64 / 1000.0).round())
    }
}

/// Log each request as the Bun server does and add the security headers. The
/// OTLP endpoints are far too busy to log unless `LOG_OTLP_INGEST=true`.
async fn log_and_secure(State(state): State<Shared>, request: Request, next: Next) -> Response {
    let method = request.method().clone();
    let target = request
        .uri()
        .path_and_query()
        .map_or_else(|| request.uri().path().to_owned(), |pq| pq.to_string());
    let https = header(request.headers(), "x-forwarded-proto") == Some("https");
    let logged = state.log_otlp_ingest || !request.uri().path().starts_with("/v1/");
    let started = Instant::now();

    if logged {
        println!("<-- {method} {target}");
    }

    let mut response = next.run(request).await;

    // The router adds Allow to a route asked for a method it lacks; the Bun server sends none.
    response.headers_mut().remove(axum::http::header::ALLOW);
    site::add_security_headers(response.headers_mut(), state.production, https);

    if logged {
        println!(
            "--> {method} {target} {} {}",
            response.status().as_u16(),
            elapsed_label(started.elapsed())
        );
    }

    response
}

/// Answer HEAD with the headers of GET and no body, as the Bun server does.
async fn head_without_body(request: Request, next: Next) -> Response {
    let head = request.method() == Method::HEAD;
    let response = next.run(request).await;

    if !head {
        return response;
    }

    let (mut parts, _) = response.into_parts();

    parts
        .headers
        .insert(axum::http::header::CONTENT_LENGTH, HeaderValue::from(0));

    Response::from_parts(parts, axum::body::Body::empty())
}

fn not_found() -> Response {
    (
        StatusCode::NOT_FOUND,
        [(axum::http::header::CONTENT_TYPE, "text/plain; charset=UTF-8")],
        "404 Not Found",
    )
        .into_response()
}

/// Everything that is not an API route: the dashboard build, or the landing
/// page at `/`. Also what a known route answers to a method it does not have.
async fn site_fallback(State(state): State<Shared>, request: Request) -> Response {
    let path = request.uri().path();

    if request.method() != Method::GET && request.method() != Method::HEAD {
        return not_found();
    }

    match &state.dashboard {
        Some(root) => site::serve_dashboard(root, path).await,
        None if path == "/" => site::landing_page(state.production, state.port),
        None => not_found(),
    }
}

/// Frees the stream's slot when the client goes away.
struct StreamSlot(Shared);

impl Drop for StreamSlot {
    fn drop(&mut self) {
        self.0.open_streams.fetch_sub(1, Ordering::Relaxed);
    }
}

fn stream_event(event: StreamEvent, channel: Option<&str>) -> Option<Event> {
    match event {
        StreamEvent::Logs(logs) => {
            let data = match channel {
                None => serde_json::to_string(&*logs),
                Some(channel) => {
                    let matching: Vec<&LogEntry> = logs.iter().filter(|l| l.channel == channel).collect();

                    if matching.is_empty() {
                        return None;
                    }

                    serde_json::to_string(&matching)
                }
            };

            Some(Event::default().event("logs").data(data.ok()?))
        }
        StreamEvent::Clear(cleared) => {
            if channel.is_some() && cleared.is_some() && cleared.as_deref() != channel {
                return None;
            }

            let data = json!({ "channel": cleared.unwrap_or_else(|| "all".into()) }).to_string();

            Some(Event::default().event("clear").data(data))
        }
    }
}

/// GET /api/stream: new logs and clears as Server-Sent Events.
async fn stream_logs(State(state): State<Shared>, Query(params): Params) -> Response {
    if state.open_streams.fetch_add(1, Ordering::Relaxed) >= state.max_streams {
        state.open_streams.fetch_sub(1, Ordering::Relaxed);

        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "error": "Too many open streams" }),
        );
    }

    let slot = StreamSlot(state.clone());
    let channel = param(&params, "channel").map(str::to_owned);
    let connected = stream::once(async { Event::default().event("connected").data("ok") });

    let events = BroadcastStream::new(state.events.subscribe()).filter_map(move |event| {
        let _held = &slot;
        // A subscriber that falls behind skips the batches it missed.
        let event = event.ok().and_then(|event| stream_event(event, channel.as_deref()));

        async move { event }
    });

    let body: std::pin::Pin<Box<dyn Stream<Item = Result<Event, Infallible>> + Send>> =
        Box::pin(connected.chain(events).map(Ok));

    Sse::new(body)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .event(Event::default().event("ping").data("ping")),
        )
        .into_response()
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Read and drop the rest of a request that is being turned away. Answering
/// while the client is still sending makes the connection close under it, and
/// the client then sees a broken connection instead of the 401 or 429.
async fn discard_body(request: Request, limit: usize) {
    let _ = axum::body::to_bytes(request.into_body(), limit).await;
}

/// Whether the rate limit and the API key apply: everything under `/api` and `/v1`, existing route or not.
fn is_guarded(path: &str) -> bool {
    ["/api", "/v1"].iter().any(|prefix| {
        path.strip_prefix(prefix)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    })
}

async fn require_api_key(State(state): State<Shared>, request: Request, next: Next) -> Response {
    let Some(expected) = state.api_key.as_ref().filter(|_| is_guarded(request.uri().path())) else {
        return next.run(request).await;
    };

    match header(request.headers(), "x-api-key") {
        Some(key) if constant_time_eq(key.as_bytes(), expected.as_bytes()) => next.run(request).await,
        _ => {
            discard_body(request, state.max_payload_size).await;

            error(
                StatusCode::UNAUTHORIZED,
                json!({ "error": "Unauthorized", "message": "Valid API key required" }),
            )
        }
    }
}

/// Origins allowed to call the API: any, or a fixed list.
enum CorsOrigins {
    Any,
    List(Vec<String>),
}

fn cors_origins() -> CorsOrigins {
    let configured =
        std::env::var("CORS_ORIGIN").unwrap_or_else(|_| "http://localhost:4001,http://localhost:5173".into());

    if configured == "*" {
        return CorsOrigins::Any;
    }

    CorsOrigins::List(
        configured
            .split(',')
            .map(|origin| origin.trim().to_owned())
            .filter(|origin| !origin.is_empty())
            .collect(),
    )
}

const CORS_ALLOW_METHODS: &str = "GET,HEAD,PUT,POST,DELETE,PATCH,QUERY";
const CORS_ALLOW_HEADERS: &str = "Content-Type,X-Channel,X-API-KEY,X-Source,X-Instance-Id";

/// CORS, header for header what hono's `cors()` sends for the Bun server:
/// the allowed origin on every response, and a 204 to any OPTIONS request.
async fn cors(State(state): State<Shared>, request: Request, next: Next) -> Response {
    use axum::http::header::{
        ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN, VARY,
    };

    let allowed = match &state.cors_origins {
        CorsOrigins::Any => Some(HeaderValue::from_static("*")),
        CorsOrigins::List(origins) => header(request.headers(), "origin")
            .filter(|origin| origins.iter().any(|allowed| allowed == origin))
            .and_then(|origin| HeaderValue::from_str(origin).ok()),
    };
    let fixed_list = matches!(state.cors_origins, CorsOrigins::List(_));
    let preflight = request.method() == Method::OPTIONS;

    let mut response = if preflight {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(request).await
    };
    let headers = response.headers_mut();

    if let Some(origin) = allowed {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    }

    // The answer depends on the Origin only when it is matched against a list.
    let vary = match (fixed_list, preflight) {
        (true, true) => Some("Origin, Access-Control-Request-Headers"),
        (true, false) => Some("Origin"),
        (false, true) => Some("Access-Control-Request-Headers"),
        (false, false) => None,
    };

    if let Some(vary) = vary {
        headers.insert(VARY, HeaderValue::from_static(vary));
    }

    if preflight {
        headers.insert(
            ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static(CORS_ALLOW_METHODS),
        );
        headers.insert(
            ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static(CORS_ALLOW_HEADERS),
        );
    }

    response
}

async fn shutdown_signal() {
    let ctrl_c = tokio::signal::ctrl_c();

    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM");

        tokio::select! {
            _ = ctrl_c => {}
            _ = term.recv() => {}
        }
    }

    #[cfg(not(unix))]
    {
        let _ = ctrl_c.await;
    }
}

fn main() {
    // Before any thread exists, so changing the environment is safe.
    load_dotenv();

    let port: u16 = env_or("PORT", 4000);
    let path = db_path();
    let fts = match std::env::var("FTS_MODE").as_deref() {
        Ok("sync") => FtsMode::Sync,
        Ok("deferred") => FtsMode::Deferred,
        _ => FtsMode::Batch,
    };
    let production = std::env::var("NODE_ENV").as_deref() == Ok("production");
    let api_key = std::env::var("API_KEY").ok().filter(|k| !k.is_empty());

    if production && api_key.is_none() && std::env::var("ALLOW_ANON").as_deref() != Ok("true") {
        eprintln!("FATAL: API_KEY is required in production. Set API_KEY or ALLOW_ANON=true. Exiting.");
        std::process::exit(1);
    }

    let dashboard = Some(site::dashboard_dir()).filter(|dir| production && dir.join("index.html").is_file());
    let rate_limiter = (std::env::var("ENABLE_RATE_LIMIT").as_deref() != Ok("false")).then(|| {
        RateLimiter::new(
            env_or("RATE_LIMIT_WINDOW", 60_000),
            env_or("RATE_LIMIT_MAX", 1000),
            env_or("RATE_LIMIT_MAX_BUCKETS", 10_000),
        )
    });

    if std::env::var("SQLITE_EPHEMERAL").as_deref() == Ok("true") {
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    let (store, writer) = Store::open(StoreConfig {
        path: path.clone(),
        fts,
        max_logs: env_or("SQLITE_MAX_LOGS", 100_000),
        ttl_ms: env_or("SQLITE_TTL_MS", 0),
        cache_size: env_or("SQLITE_CACHE_SIZE", -64_000),
        mmap_size: env_or("SQLITE_MMAP_SIZE", 268_435_456),
        queue_batches: env_or("INGEST_QUEUE_BATCHES", 1024),
    })
    .unwrap_or_else(|err| {
        eprintln!("FATAL: cannot open {}: {err}", path.display());
        std::process::exit(1);
    });

    let state = Arc::new(AppState {
        store,
        metrics: ChannelBuffer::new(env_or("MAX_METRICS", 5000), env_or("MAX_CHANNELS", 10_000)),
        traces: ChannelBuffer::new(env_or("MAX_SPANS", 10_000), env_or("MAX_CHANNELS", 10_000)),
        channels: Channels::new(
            env_or("MAX_CHANNELS", 10_000),
            env_or("MAX_LOGS_PER_CHANNEL", 5000),
            now_ms(),
        ),
        events: broadcast::channel(env_or("SSE_BUFFER_BATCHES", 256)).0,
        open_streams: AtomicUsize::new(0),
        max_streams: env_or("MAX_SSE_CONNECTIONS", 200),
        max_batch_size: env_or("MAX_BATCH_SIZE", 1000),
        max_single_log_size: env_or("MAX_SINGLE_LOG_SIZE", 65_536),
        max_payload_size: env_or("MAX_PAYLOAD_SIZE", 1_048_576),
        api_key,
        rate_limiter,
        trust_proxy: std::env::var("TRUST_PROXY").as_deref() == Ok("true"),
        production,
        sql_enabled: std::env::var("ENABLE_SQL_ENDPOINT").as_deref() == Ok("true"),
        log_otlp_ingest: std::env::var("LOG_OTLP_INGEST").as_deref() == Ok("true"),
        cors_origins: cors_origins(),
        dashboard: dashboard.clone(),
        port,
        started: Instant::now(),
    });

    let expiry_state = state.clone();

    let routes = Router::new()
        .route("/api/logs", post(ingest_logs).get(get_logs).delete(clear_logs))
        .route("/api/logs/counts", get(get_counts))
        .route("/api/channels", get(get_channels).delete(delete_channel))
        .route("/api/metrics", get(get_metrics))
        .route("/api/traces", get(get_traces))
        .route("/api/stats", get(get_stats))
        .route("/api/sql", post(execute_sql))
        .route("/api/stream", get(stream_logs))
        .route("/v1/logs", post(ingest_otlp_logs))
        .route("/v1/metrics", post(ingest_otlp_metrics))
        .route("/v1/traces", post(ingest_otlp_traces))
        .route("/health", get(health))
        .fallback(site_fallback)
        .method_not_allowed_fallback(site_fallback)
        .layer(DefaultBodyLimit::max(state.max_payload_size))
        .with_state(state.clone());

    // The middleware wraps the router as a whole, so it also sees what the
    // router itself answers (an unknown route, a method a route lacks). Layers
    // run from the last one added to the first: CORS, HEAD, logging and
    // security headers, rate limit, API key, and then the routes.
    let app = Router::new()
        .fallback_service(routes)
        .layer(middleware::from_fn_with_state(state.clone(), require_api_key))
        .layer(middleware::from_fn_with_state(state.clone(), rate_limit))
        .layer(middleware::from_fn_with_state(state.clone(), log_and_secure))
        .layer(middleware::from_fn(head_without_body))
        .layer(middleware::from_fn_with_state(state, cors));

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    // Hourly, as the Bun server's buffer does. The task owns its handle on the
    // state, so shutting the runtime down releases it.
    let channel_ttl: i64 = env_or("CHANNEL_TTL", 86_400_000);

    runtime.spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(3600));

        loop {
            tick.tick().await;
            expiry_state.channels.expire(now_ms(), channel_ttl);
        }
    });

    runtime.block_on(async {
        let listener = tokio::net::TcpListener::bind(("0.0.0.0", port))
            .await
            .unwrap_or_else(|err| {
                eprintln!("FATAL: cannot listen on port {port}: {err}");
                std::process::exit(1);
            });

        println!(
            "Abbacchio (Rust) on http://localhost:{port}  db={}  fts={fts:?}  dashboard={}",
            path.display(),
            dashboard
                .as_ref()
                .map_or("not served".to_owned(), |dir| dir.display().to_string())
        );

        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let server = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
            .with_graceful_shutdown(async {
                let _ = stopped.await;
            });

        tokio::select! {
            result = server => {
                if let Err(err) = result {
                    eprintln!("server error: {err}");
                }
            }
            // Open SSE streams never finish on their own, so give in-flight
            // requests a moment and then stop waiting.
            _ = async {
                shutdown_signal().await;
                let _ = stop.send(());
                tokio::time::sleep(Duration::from_secs(2)).await;
            } => {}
        }
    });

    // Dropping the runtime drops every handler and with them the last queue
    // senders; the writer then commits what is left and exits.
    runtime.shutdown_timeout(Duration::from_secs(2));
    let _ = writer.join();
    println!("Shutdown complete");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_size_counts_utf16_units_like_json_stringify() {
        let log = |msg: &str| {
            let Value::Object(map) = json!({ "msg": msg }) else {
                panic!("object")
            };

            map
        };

        // {"msg":"…"} adds 10 characters around the message.
        assert!(!exceeds_size(&log(&"a".repeat(90)), 100));
        assert!(exceeds_size(&log(&"a".repeat(91)), 100));
        // "é" is two bytes in UTF-8 but one UTF-16 unit; an emoji is two units.
        assert!(!exceeds_size(&log(&"é".repeat(90)), 100));
        assert!(!exceeds_size(&log(&"😀".repeat(45)), 100));
        assert!(exceeds_size(&log(&"😀".repeat(46)), 100));
    }

    #[test]
    fn request_durations_print_like_hono() {
        assert_eq!(elapsed_label(Duration::from_millis(7)), "7ms");
        assert_eq!(elapsed_label(Duration::from_millis(999)), "999ms");
        assert_eq!(elapsed_label(Duration::from_millis(1499)), "1s");
        assert_eq!(elapsed_label(Duration::from_millis(2600)), "3s");
    }

    #[test]
    fn env_file_lines_parse_like_dotenv() {
        let parsed = parse_env(
            "# comment\nPORT=4100\n\nexport NAME = \"two words\"\nEMPTY=\nORIGIN=http://a,http://b # trailing\nKEY='a#b'\nnot a pair\n",
        );
        let expected = [
            ("PORT", "4100"),
            ("NAME", "two words"),
            ("EMPTY", ""),
            ("ORIGIN", "http://a,http://b"),
            ("KEY", "a#b"),
        ];

        assert_eq!(parsed.len(), expected.len());

        for ((key, value), (expected_key, expected_value)) in parsed.iter().zip(expected) {
            assert_eq!((key.as_str(), value.as_str()), (expected_key, expected_value));
        }
    }
}
