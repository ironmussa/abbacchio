//! Load generator for the ingest endpoints.
//!
//! loadgen [--url http://localhost:4000] [--endpoint otlp|plain] [--batch 100]
//!         [--connections 32] [--duration 10] [--rate REQUESTS_PER_SECOND]
//!
//! Without `--rate` every connection sends as fast as the server answers.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use serde_json::{json, Value};

const LEVELS: [u64; 6] = [10, 20, 30, 40, 50, 60];
const SEVERITIES: [u64; 6] = [1, 5, 9, 13, 17, 21];
const NAMESPACES: [&str; 5] = ["http", "db", "auth", "queue", "cache"];

struct Args {
    url: String,
    endpoint: String,
    batch: usize,
    connections: usize,
    duration: u64,
    /// Requests per second over all connections; None sends flat out.
    rate: Option<f64>,
}

fn parse_args() -> Args {
    let mut args = Args {
        url: "http://localhost:4000".into(),
        endpoint: "otlp".into(),
        batch: 100,
        connections: 32,
        duration: 10,
        rate: None,
    };
    let mut it = std::env::args().skip(1);

    while let Some(flag) = it.next() {
        let value = it.next().unwrap_or_else(|| panic!("missing value for {flag}"));

        match flag.as_str() {
            "--url" => args.url = value,
            "--endpoint" => args.endpoint = value,
            "--batch" => args.batch = value.parse().expect("--batch"),
            "--connections" => args.connections = value.parse().expect("--connections"),
            "--duration" => args.duration = value.parse().expect("--duration"),
            "--rate" => args.rate = Some(value.parse().expect("--rate")),
            other => panic!("unknown flag {other}"),
        }
    }

    args
}

fn message(i: usize) -> String {
    format!(
        "GET /api/users/{}/orders?page={} completed in {}ms with status {}",
        i * 7919 % 100_000,
        i % 50,
        i * 31 % 900,
        [200, 201, 304, 404, 500][i % 5]
    )
}

fn plain_body(batch: usize) -> Value {
    let logs: Vec<Value> = (0..batch)
        .map(|i| {
            json!({
                "level": LEVELS[i % 6],
                "time": 1_760_000_000_000u64 + i as u64,
                "msg": message(i),
                "namespace": NAMESPACES[i % 5],
                "requestId": format!("req-{:08x}", i * 2_654_435_761usize % 0xffff_ffff),
                "userId": i * 13 % 5000,
                "durationMs": i * 31 % 900,
                "cached": i % 3 == 0,
            })
        })
        .collect();

    json!({ "logs": logs })
}

fn otlp_body(batch: usize) -> Value {
    let records: Vec<Value> = (0..batch)
        .map(|i| {
            json!({
                "timeUnixNano": format!("{}", 1_760_000_000_000_000_000u64 + i as u64 * 1_000_000),
                "severityNumber": SEVERITIES[i % 6],
                "body": { "stringValue": message(i) },
                "attributes": [
                    { "key": "namespace", "value": { "stringValue": NAMESPACES[i % 5] } },
                    { "key": "requestId", "value": { "stringValue": format!("req-{:08x}", i * 2_654_435_761usize % 0xffff_ffff) } },
                    { "key": "userId", "value": { "intValue": i * 13 % 5000 } },
                    { "key": "durationMs", "value": { "doubleValue": (i * 31 % 900) as f64 + 0.5 } },
                    { "key": "cached", "value": { "boolValue": i % 3 == 0 } },
                ],
            })
        })
        .collect();

    json!({
        "resourceLogs": [{
            "resource": { "attributes": [
                { "key": "service.name", "value": { "stringValue": "bench" } },
                { "key": "service.instance.id", "value": { "stringValue": "bench-1" } },
            ]},
            "scopeLogs": [{ "logRecords": records }],
        }]
    })
}

#[tokio::main]
async fn main() {
    let args = parse_args();

    let (path, body) = match args.endpoint.as_str() {
        "otlp" => ("/v1/logs", otlp_body(args.batch)),
        "plain" => ("/api/logs?channel=bench", plain_body(args.batch)),
        other => panic!("unknown endpoint {other} (otlp|plain)"),
    };
    let url = format!("{}{}", args.url, path);
    let body = Bytes::from(serde_json::to_vec(&body).unwrap());

    println!(
        "{} | batch={} | connections={} | {}s | body={} bytes",
        url,
        args.batch,
        args.connections,
        args.duration,
        body.len()
    );

    let client = reqwest::Client::builder()
        .pool_max_idle_per_host(args.connections)
        .build()
        .unwrap();
    let ok = Arc::new(AtomicU64::new(0));
    let failed = Arc::new(AtomicU64::new(0));
    let deadline = Instant::now() + Duration::from_secs(args.duration);
    let started = Instant::now();

    // Each connection takes an equal share of the rate.
    let pace = args
        .rate
        .map(|rate| Duration::from_secs_f64(args.connections as f64 / rate));
    let mut workers = Vec::new();

    for _ in 0..args.connections {
        let client = client.clone();
        let url = url.clone();
        let body = body.clone();
        let ok = ok.clone();
        let failed = failed.clone();

        workers.push(tokio::spawn(async move {
            let mut latencies: Vec<u32> = Vec::new();
            let mut pace = pace.map(tokio::time::interval);

            while Instant::now() < deadline {
                if let Some(pace) = &mut pace {
                    pace.tick().await;
                }

                let sent = Instant::now();
                let response = client
                    .post(&url)
                    .header("content-type", "application/json")
                    .body(body.clone())
                    .send()
                    .await;

                match response {
                    Ok(r) if r.status().is_success() => {
                        let _ = r.bytes().await;
                        ok.fetch_add(1, Ordering::Relaxed);
                        latencies.push(sent.elapsed().as_micros() as u32);
                    }
                    Ok(r) => {
                        let _ = r.bytes().await;
                        failed.fetch_add(1, Ordering::Relaxed);
                    }
                    Err(_) => {
                        failed.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }

            latencies
        }));
    }

    let mut latencies: Vec<u32> = Vec::new();

    for worker in workers {
        latencies.extend(worker.await.unwrap());
    }

    let elapsed = started.elapsed().as_secs_f64();
    let ok = ok.load(Ordering::Relaxed);
    let failed = failed.load(Ordering::Relaxed);
    latencies.sort_unstable();

    let pct = |p: f64| -> f64 {
        if latencies.is_empty() {
            return 0.0;
        }

        latencies[((latencies.len() - 1) as f64 * p) as usize] as f64 / 1000.0
    };

    println!("requests ok:     {ok}");
    println!("requests failed: {failed}");
    println!("req/s:           {:.0}", ok as f64 / elapsed);
    println!("logs/s:          {:.0}", ok as f64 * args.batch as f64 / elapsed);
    println!(
        "latency ms:      p50={:.2} p95={:.2} p99={:.2} max={:.2}",
        pct(0.50),
        pct(0.95),
        pct(0.99),
        pct(1.0)
    );
}
