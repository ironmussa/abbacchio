//! Log normalization: turns plain and OTLP JSON payloads into `LogEntry` rows.
//! Mirrors `packages/api/src/lib/log-buffer.ts` and `otlp-parser.ts`.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::{Map, Value};

pub const DEFAULT_CHANNEL: &str = "default";

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub id: String,
    pub level: i64,
    pub level_label: &'static str,
    pub time: i64,
    pub msg: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    pub channel: String,
    /// Already serialized, so the writer thread and SSE never re-encode it.
    pub data: Box<RawValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<String>,
    pub source_verified: bool,
}

/// Emitter identity from the X-Source / X-Instance-Id headers. It overrides
/// whatever the payload carries.
#[derive(Default)]
pub struct Identity {
    pub source: Option<String>,
    pub instance_id: Option<String>,
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn level_label(level: i64) -> &'static str {
    match level {
        10 => "trace",
        20 => "debug",
        40 => "warn",
        50 => "error",
        60 => "fatal",
        _ => "info",
    }
}

// ──────── IDS ────────

static ID_COUNTER: AtomicU64 = AtomicU64::new(0);
static ID_INSTANCE: OnceLock<String> = OnceLock::new();
static ID_RANDOM: OnceLock<bool> = OnceLock::new();

/// A 21-character id. By default it is time-ordered (11 hex digits of
/// milliseconds, 6 of a process-wide counter, 4 random characters per process)
/// so inserts append to the primary-key index instead of landing on random
/// pages. `ID_MODE=random` gives nanoids like the Bun server.
pub fn next_id() -> String {
    if *ID_RANDOM.get_or_init(|| std::env::var("ID_MODE").as_deref() == Ok("random")) {
        return nanoid::nanoid!();
    }

    let instance = ID_INSTANCE.get_or_init(|| nanoid::nanoid!(4));
    let counter = ID_COUNTER.fetch_add(1, Ordering::Relaxed) & 0xff_ffff;

    format!("{:011x}{:06x}{}", now_ms(), counter, instance)
}

// ──────── NORMALIZATION ────────

/// An incoming log while its fields are collected. `set` applies the same
/// known-field rules to plain logs and to OTLP attributes.
#[derive(Default)]
struct Draft {
    level: Option<f64>,
    time: Option<f64>,
    msg: Option<String>,
    message: Option<String>,
    namespace: Option<String>,
    name: Option<String>,
    channel: Option<String>,
    trace_id: Option<String>,
    span_id: Option<String>,
    source: Option<String>,
    instance_id: Option<String>,
    data: Map<String, Value>,
}

fn non_empty(value: &Value) -> Option<String> {
    value.as_str().filter(|s| !s.is_empty()).map(str::to_owned)
}

impl Draft {
    fn set(&mut self, key: String, value: Value) {
        match key.as_str() {
            "level" => self.level = value.as_f64(),
            "time" => self.time = value.as_f64(),
            "msg" => self.msg = non_empty(&value),
            "message" => self.message = non_empty(&value),
            "namespace" => self.namespace = non_empty(&value),
            "name" => self.name = non_empty(&value),
            "channel" => self.channel = non_empty(&value),
            "source" => self.source = non_empty(&value),
            "instanceId" => self.instance_id = non_empty(&value),
            "sourceVerified" => {}
            // The correlation ids are columns and also stay in `data`.
            "traceId" => {
                self.trace_id = non_empty(&value);
                self.data.insert(key, value);
            }
            "spanId" => {
                self.span_id = non_empty(&value);
                self.data.insert(key, value);
            }
            _ => {
                self.data.insert(key, value);
            }
        }
    }

    fn finish(self, default_channel: &str, identity: &Identity) -> LogEntry {
        let level = self.level.map_or(30, |l| l as i64);
        let data = serde_json::to_string(&self.data).unwrap_or_else(|_| "{}".into());

        LogEntry {
            id: next_id(),
            level,
            level_label: level_label(level),
            time: self.time.filter(|t| *t != 0.0).map_or_else(now_ms, |t| t as i64),
            msg: self.msg.or(self.message).unwrap_or_default(),
            namespace: self.namespace.or(self.name),
            channel: self.channel.unwrap_or_else(|| default_channel.to_owned()),
            data: RawValue::from_string(data).expect("serialized JSON object"),
            trace_id: self.trace_id,
            span_id: self.span_id,
            source: identity.source.clone().or(self.source),
            instance_id: identity.instance_id.clone().or(self.instance_id),
            source_verified: false,
        }
    }
}

/// Normalize one plain log object (`POST /api/logs`).
pub fn normalize_plain(log: Map<String, Value>, default_channel: &str, identity: &Identity) -> LogEntry {
    let mut draft = Draft::default();

    for (key, value) in log {
        draft.set(key, value);
    }

    draft.finish(default_channel, identity)
}

// ──────── OTLP ────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OtlpLogsRequest {
    #[serde(default)]
    resource_logs: Vec<ResourceLogs>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResourceLogs {
    resource: Option<Resource>,
    #[serde(default)]
    scope_logs: Vec<ScopeLogs>,
}

#[derive(Deserialize)]
pub struct Resource {
    #[serde(default)]
    attributes: Vec<KeyValue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScopeLogs {
    #[serde(default)]
    log_records: Vec<LogRecord>,
}

#[derive(Deserialize)]
pub struct KeyValue {
    pub key: String,
    pub value: Option<AnyValue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnyValue {
    string_value: Option<String>,
    int_value: Option<Value>,
    double_value: Option<f64>,
    bool_value: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LogRecord {
    time_unix_nano: Option<Value>,
    observed_time_unix_nano: Option<Value>,
    severity_number: Option<Value>,
    body: Option<AnyValue>,
    #[serde(default)]
    attributes: Vec<KeyValue>,
    trace_id: Option<String>,
    span_id: Option<String>,
}

/// A JSON number or numeric string, as OTLP JSON encodes 64-bit integers.
pub fn numeric(value: &Value) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

fn nanos_to_ms(value: &Value) -> Option<f64> {
    let ms = match value {
        // Parsed as an integer so nanosecond timestamps keep their precision.
        Value::String(s) => s.parse::<u128>().ok().map(|n| (n / 1_000_000) as f64),
        other => numeric(other).map(|n| (n / 1_000_000.0).floor()),
    };

    ms.filter(|ms| *ms != 0.0)
}

fn severity_to_level(severity: Option<f64>) -> f64 {
    match severity {
        None | Some(0.0) => 30.0,
        Some(s) if s <= 4.0 => 10.0,
        Some(s) if s <= 8.0 => 20.0,
        Some(s) if s <= 12.0 => 30.0,
        Some(s) if s <= 16.0 => 40.0,
        Some(s) if s <= 20.0 => 50.0,
        Some(_) => 60.0,
    }
}

pub fn attribute_value(value: AnyValue) -> Option<Value> {
    if let Some(s) = value.string_value {
        return Some(Value::String(s));
    }

    if let Some(int) = value.int_value {
        return match &int {
            Value::String(s) => s
                .parse::<i64>()
                .map(Value::from)
                .ok()
                .or_else(|| s.parse::<f64>().ok().map(Value::from)),
            Value::Number(_) => Some(int),
            _ => None,
        };
    }

    if let Some(double) = value.double_value {
        return Some(Value::from(double));
    }

    value.bool_value.map(Value::Bool)
}

pub fn resource_string<'a>(resource: Option<&'a Resource>, key: &str) -> Option<&'a str> {
    resource?
        .attributes
        .iter()
        .find(|attr| attr.key == key)
        .and_then(|attr| attr.value.as_ref()?.string_value.as_deref())
        .filter(|s| !s.is_empty())
}

/// Flatten an OTLP logs request into entries. The channel is the resource's
/// `service.name`, or `default_channel` without one.
pub fn normalize_otlp(request: OtlpLogsRequest, default_channel: &str, identity: &Identity) -> Vec<LogEntry> {
    let mut entries = Vec::new();

    for resource_logs in request.resource_logs {
        let resource = resource_logs.resource.as_ref();
        let channel = resource_string(resource, "service.name").unwrap_or(default_channel);
        let source = resource_string(resource, "service.source");
        let instance_id = resource_string(resource, "service.instance.id");

        for scope in resource_logs.scope_logs {
            entries.reserve(scope.log_records.len());

            for record in scope.log_records {
                let mut draft = Draft {
                    time: record
                        .time_unix_nano
                        .as_ref()
                        .and_then(nanos_to_ms)
                        .or_else(|| record.observed_time_unix_nano.as_ref().and_then(nanos_to_ms)),
                    level: Some(severity_to_level(record.severity_number.as_ref().and_then(numeric))),
                    msg: record.body.and_then(|b| b.string_value).filter(|s| !s.is_empty()),
                    channel: Some(channel.to_owned()),
                    source: source.map(str::to_owned),
                    instance_id: instance_id.map(str::to_owned),
                    ..Draft::default()
                };

                if let Some(trace_id) = record.trace_id {
                    draft.set("traceId".into(), Value::String(trace_id));
                }

                if let Some(span_id) = record.span_id {
                    draft.set("spanId".into(), Value::String(span_id));
                }

                for attr in record.attributes {
                    if let Some(value) = attr.value.and_then(attribute_value) {
                        draft.set(attr.key, value);
                    }
                }

                entries.push(draft.finish(default_channel, identity));
            }
        }
    }

    entries
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn plain(value: Value) -> LogEntry {
        let Value::Object(map) = value else { panic!("object") };

        normalize_plain(map, "default", &Identity::default())
    }

    #[test]
    fn plain_log_splits_known_fields_from_data() {
        let entry = plain(json!({
            "level": 50, "time": 1700000000000u64, "message": "boom", "name": "db",
            "userId": 7, "traceId": "abc"
        }));

        assert_eq!(entry.level, 50);
        assert_eq!(entry.level_label, "error");
        assert_eq!(entry.time, 1_700_000_000_000);
        assert_eq!(entry.msg, "boom");
        assert_eq!(entry.namespace.as_deref(), Some("db"));
        assert_eq!(entry.channel, "default");
        assert_eq!(entry.trace_id.as_deref(), Some("abc"));
        assert_eq!(entry.data.get(), r#"{"userId":7,"traceId":"abc"}"#);
        assert!(!entry.source_verified);
    }

    #[test]
    fn plain_log_falls_back_on_wrong_types() {
        let entry = plain(json!({ "level": "loud", "msg": "", "channel": "app" }));

        assert_eq!(entry.level, 30);
        assert_eq!(entry.level_label, "info");
        assert_eq!(entry.msg, "");
        assert_eq!(entry.channel, "app");
        assert!(entry.time > 0);
    }

    #[test]
    fn header_identity_overrides_the_payload() {
        let Value::Object(map) = json!({ "source": "payload", "instanceId": "p-1" }) else {
            panic!("object")
        };
        let identity = Identity {
            source: Some("header".into()),
            instance_id: None,
        };
        let entry = normalize_plain(map, "default", &identity);

        assert_eq!(entry.source.as_deref(), Some("header"));
        assert_eq!(entry.instance_id.as_deref(), Some("p-1"));
    }

    #[test]
    fn otlp_record_maps_severity_time_channel_and_attributes() {
        let request: OtlpLogsRequest = serde_json::from_value(json!({
            "resourceLogs": [{
                "resource": { "attributes": [
                    { "key": "service.name", "value": { "stringValue": "checkout" } },
                    { "key": "service.instance.id", "value": { "stringValue": "pod-3" } }
                ]},
                "scopeLogs": [{ "logRecords": [{
                    "timeUnixNano": "1700000000123456789",
                    "severityNumber": 17,
                    "body": { "stringValue": "payment failed" },
                    "traceId": "t1",
                    "attributes": [
                        { "key": "namespace", "value": { "stringValue": "pay" } },
                        { "key": "attempt", "value": { "intValue": "3" } },
                        { "key": "ratio", "value": { "doubleValue": 0.5 } },
                        { "key": "retry", "value": { "boolValue": true } }
                    ]
                }]}]
            }]
        }))
        .unwrap();

        let entries = normalize_otlp(request, "default", &Identity::default());
        let entry = &entries[0];

        assert_eq!(entries.len(), 1);
        assert_eq!(entry.channel, "checkout");
        assert_eq!(entry.level, 50);
        assert_eq!(entry.time, 1_700_000_000_123);
        assert_eq!(entry.msg, "payment failed");
        assert_eq!(entry.namespace.as_deref(), Some("pay"));
        assert_eq!(entry.instance_id.as_deref(), Some("pod-3"));
        assert_eq!(entry.trace_id.as_deref(), Some("t1"));
        assert_eq!(
            entry.data.get(),
            r#"{"traceId":"t1","attempt":3,"ratio":0.5,"retry":true}"#
        );
    }

    #[test]
    fn otlp_without_service_name_uses_the_default_channel() {
        let request: OtlpLogsRequest = serde_json::from_value(json!({
            "resourceLogs": [{ "scopeLogs": [{ "logRecords": [{ "body": { "stringValue": "hi" } }] }] }]
        }))
        .unwrap();

        let entries = normalize_otlp(request, "fallback", &Identity::default());

        assert_eq!(entries[0].channel, "fallback");
        assert_eq!(entries[0].level, 30);
    }

    #[test]
    fn sortable_ids_are_unique_and_21_chars() {
        let a = next_id();
        let b = next_id();

        assert_eq!(a.len(), 21);
        assert_ne!(a, b);
        assert!(a < b);
    }
}
