//! OTLP metrics and traces: parsing and the in-memory buffers the dashboard
//! polls. Mirrors `otlp-parser.ts`, `channel-buffer.ts`, `metric-buffer.ts`
//! and `trace-buffer.ts` in `packages/api`.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value};

use crate::model::{attribute_value, numeric, resource_string, KeyValue, Resource};

type Attributes = Map<String, Value>;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MetricDataPoint {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub channel: String,
    pub time_unix_nano: Number,
    pub value: Number,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bucket_counts: Option<Vec<Number>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub explicit_bounds: Option<Vec<Number>>,
    pub attributes: Attributes,
}

#[derive(Serialize, Clone, Debug)]
pub struct SpanStatus {
    pub code: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TraceSpan {
    pub trace_id: String,
    pub span_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_span_id: Option<String>,
    pub name: String,
    pub start_time_ms: i64,
    pub end_time_ms: i64,
    pub channel: String,
    pub attributes: Attributes,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<SpanStatus>,
}

pub trait InChannel {
    fn channel(&self) -> &str;
}

impl InChannel for MetricDataPoint {
    fn channel(&self) -> &str {
        &self.channel
    }
}

impl InChannel for TraceSpan {
    fn channel(&self) -> &str {
        &self.channel
    }
}

fn attributes(list: Vec<KeyValue>) -> Attributes {
    let mut result = Map::new();

    for attr in list {
        if let Some(value) = attr.value.and_then(attribute_value) {
            result.insert(attr.key, value);
        }
    }

    result
}

/// A JSON number that prints whole values without a fraction, as JavaScript does.
fn number(value: f64) -> Number {
    if value.fract() == 0.0 && value.abs() < 9.2e18 {
        return Number::from(value as i64);
    }

    Number::from_f64(value).unwrap_or_else(|| Number::from(0))
}

fn numbers(list: Option<Vec<Value>>) -> Option<Vec<Number>> {
    list.map(|values| values.iter().map(|v| number(numeric(v).unwrap_or(0.0))).collect())
}

// ──────── METRICS ────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OtlpMetricsRequest {
    #[serde(default)]
    resource_metrics: Vec<ResourceMetrics>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResourceMetrics {
    resource: Option<Resource>,
    #[serde(default)]
    scope_metrics: Vec<ScopeMetrics>,
}

#[derive(Deserialize)]
struct ScopeMetrics {
    #[serde(default)]
    metrics: Vec<Metric>,
}

#[derive(Deserialize)]
struct Metric {
    #[serde(default)]
    name: String,
    description: Option<String>,
    unit: Option<String>,
    sum: Option<Series<NumberPoint>>,
    gauge: Option<Series<NumberPoint>>,
    histogram: Option<Series<HistogramPoint>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Series<P> {
    #[serde(default = "Vec::new")]
    data_points: Vec<P>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NumberPoint {
    time_unix_nano: Option<Value>,
    as_double: Option<f64>,
    as_int: Option<Value>,
    #[serde(default)]
    attributes: Vec<KeyValue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistogramPoint {
    time_unix_nano: Option<Value>,
    sum: Option<f64>,
    count: Option<Value>,
    bucket_counts: Option<Vec<Value>>,
    explicit_bounds: Option<Vec<Value>>,
    #[serde(default)]
    attributes: Vec<KeyValue>,
}

fn time_nanos(value: Option<&Value>) -> Number {
    number(value.and_then(numeric).unwrap_or(0.0))
}

/// Flatten an OTLP metrics request into one data point per sum, gauge or histogram point.
pub fn parse_metrics(request: OtlpMetricsRequest, default_channel: &str) -> Vec<MetricDataPoint> {
    let mut points = Vec::new();

    for resource_metrics in request.resource_metrics {
        let channel = resource_string(resource_metrics.resource.as_ref(), "service.name").unwrap_or(default_channel);

        for metric in resource_metrics
            .scope_metrics
            .into_iter()
            .flat_map(|scope| scope.metrics)
        {
            let Metric {
                name,
                description,
                unit,
                sum,
                gauge,
                histogram,
            } = metric;

            for (kind, series) in [("Sum", sum), ("Gauge", gauge)] {
                for point in series.into_iter().flat_map(|s| s.data_points) {
                    points.push(MetricDataPoint {
                        name: name.clone(),
                        description: description.clone(),
                        unit: unit.clone(),
                        kind,
                        channel: channel.to_owned(),
                        time_unix_nano: time_nanos(point.time_unix_nano.as_ref()),
                        value: number(
                            point
                                .as_double
                                .or_else(|| point.as_int.as_ref().and_then(numeric))
                                .unwrap_or(0.0),
                        ),
                        count: None,
                        bucket_counts: None,
                        explicit_bounds: None,
                        attributes: attributes(point.attributes),
                    });
                }
            }

            for point in histogram.into_iter().flat_map(|s| s.data_points) {
                points.push(MetricDataPoint {
                    name: name.clone(),
                    description: description.clone(),
                    unit: unit.clone(),
                    kind: "Histogram",
                    channel: channel.to_owned(),
                    time_unix_nano: time_nanos(point.time_unix_nano.as_ref()),
                    value: number(point.sum.unwrap_or(0.0)),
                    count: Some(number(point.count.as_ref().and_then(numeric).unwrap_or(0.0))),
                    bucket_counts: numbers(point.bucket_counts),
                    explicit_bounds: numbers(point.explicit_bounds),
                    attributes: attributes(point.attributes),
                });
            }
        }
    }

    points
}

// ──────── TRACES ────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OtlpTracesRequest {
    #[serde(default)]
    resource_spans: Vec<ResourceSpans>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResourceSpans {
    resource: Option<Resource>,
    #[serde(default)]
    scope_spans: Vec<ScopeSpans>,
}

#[derive(Deserialize)]
struct ScopeSpans {
    #[serde(default)]
    spans: Vec<Span>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Span {
    #[serde(default)]
    trace_id: String,
    #[serde(default)]
    span_id: String,
    parent_span_id: Option<String>,
    #[serde(default)]
    name: String,
    start_time_unix_nano: Option<Value>,
    end_time_unix_nano: Option<Value>,
    #[serde(default)]
    attributes: Vec<KeyValue>,
    status: Option<Status>,
}

#[derive(Deserialize)]
struct Status {
    #[serde(default)]
    code: i64,
    message: Option<String>,
}

/// Nanoseconds to milliseconds. Strings go through an integer, because a
/// nanosecond timestamp has more digits than a double keeps.
fn nanos_to_ms(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::String(s)) => s.parse::<u128>().map(|n| (n / 1_000_000) as i64).unwrap_or(0),
        Some(other) => numeric(other).map_or(0, |n| (n / 1_000_000.0) as i64),
        None => 0,
    }
}

pub fn parse_traces(request: OtlpTracesRequest, default_channel: &str) -> Vec<TraceSpan> {
    let mut spans = Vec::new();

    for resource_spans in request.resource_spans {
        let channel = resource_string(resource_spans.resource.as_ref(), "service.name").unwrap_or(default_channel);

        for span in resource_spans.scope_spans.into_iter().flat_map(|scope| scope.spans) {
            spans.push(TraceSpan {
                trace_id: span.trace_id,
                span_id: span.span_id,
                parent_span_id: span.parent_span_id.filter(|id| !id.is_empty()),
                name: span.name,
                start_time_ms: nanos_to_ms(span.start_time_unix_nano.as_ref()),
                end_time_ms: nanos_to_ms(span.end_time_unix_nano.as_ref()),
                channel: channel.to_owned(),
                attributes: attributes(span.attributes),
                status: span.status.map(|s| SpanStatus {
                    code: s.code,
                    message: s.message,
                }),
            });
        }
    }

    spans
}

// ──────── BUFFER ────────

struct Buffered<T> {
    last_write: u64,
    items: VecDeque<T>,
}

struct Channels<T> {
    by_name: HashMap<String, Buffered<T>>,
    clock: u64,
}

/// The latest `max_per_channel` items of at most `max_channels` channels.
/// At the cap, the channel written longest ago makes room for a new one.
pub struct ChannelBuffer<T> {
    channels: Mutex<Channels<T>>,
    max_per_channel: usize,
    max_channels: usize,
}

impl<T: InChannel + Clone> ChannelBuffer<T> {
    pub fn new(max_per_channel: usize, max_channels: usize) -> Self {
        ChannelBuffer {
            channels: Mutex::new(Channels {
                by_name: HashMap::new(),
                clock: 0,
            }),
            max_per_channel,
            max_channels,
        }
    }

    pub fn add_batch(&self, items: &[T]) {
        let mut channels = self.channels.lock().unwrap();

        for item in items {
            channels.clock += 1;

            let clock = channels.clock;

            if !channels.by_name.contains_key(item.channel()) && channels.by_name.len() >= self.max_channels {
                let oldest = channels
                    .by_name
                    .iter()
                    .min_by_key(|(_, b)| b.last_write)
                    .map(|(name, _)| name.clone());

                if let Some(oldest) = oldest {
                    channels.by_name.remove(&oldest);
                }
            }

            let buffered = channels
                .by_name
                .entry(item.channel().to_owned())
                .or_insert_with(|| Buffered {
                    last_write: clock,
                    items: VecDeque::new(),
                });

            buffered.last_write = clock;
            buffered.items.push_back(item.clone());

            if buffered.items.len() > self.max_per_channel {
                buffered.items.pop_front();
            }
        }
    }

    pub fn get_all(&self, channel: &str) -> Vec<T> {
        let channels = self.channels.lock().unwrap();

        channels
            .by_name
            .get(channel)
            .map(|b| b.items.iter().cloned().collect())
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn metrics_flatten_sum_gauge_and_histogram_points() {
        let request: OtlpMetricsRequest = serde_json::from_value(json!({
            "resourceMetrics": [{
                "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "api" } }] },
                "scopeMetrics": [{ "metrics": [
                    { "name": "requests", "unit": "1", "sum": { "dataPoints": [
                        { "timeUnixNano": "1700000000000000000", "asInt": "42",
                          "attributes": [{ "key": "route", "value": { "stringValue": "/x" } }] }
                    ]}},
                    { "name": "temp", "gauge": { "dataPoints": [{ "timeUnixNano": 5, "asDouble": 21.5 }] } },
                    { "name": "latency", "histogram": { "dataPoints": [
                        { "timeUnixNano": "7", "sum": 9.5, "count": "3", "bucketCounts": ["1", 2], "explicitBounds": [10, 20] }
                    ]}}
                ]}]
            }]
        }))
        .unwrap();

        let points = parse_metrics(request, "default");

        assert_eq!(points.len(), 3);
        assert_eq!(
            (points[0].kind, points[0].value.as_f64(), points[0].channel.as_str()),
            ("Sum", Some(42.0), "api")
        );
        assert_eq!(points[0].attributes["route"], "/x");
        assert_eq!((points[1].kind, points[1].value.as_f64()), ("Gauge", Some(21.5)));
        assert_eq!(points[2].count, Some(Number::from(3)));
        assert_eq!(serde_json::to_string(&points[2].bucket_counts).unwrap(), "[1,2]");
        assert_eq!(
            serde_json::to_value(&points[1]).unwrap(),
            json!({ "name": "temp", "type": "Gauge", "channel": "api", "timeUnixNano": 5, "value": 21.5, "attributes": {} })
        );
    }

    #[test]
    fn spans_keep_nanosecond_precision_and_status() {
        let request: OtlpTracesRequest = serde_json::from_value(json!({
            "resourceSpans": [{ "scopeSpans": [{ "spans": [{
                "traceId": "t", "spanId": "s", "parentSpanId": "", "name": "GET /",
                "startTimeUnixNano": "1700000000123456789", "endTimeUnixNano": "1700000000223456789",
                "status": { "code": 2, "message": "boom" }
            }]}]}]
        }))
        .unwrap();

        let spans = parse_traces(request, "fallback");

        assert_eq!(spans[0].channel, "fallback");
        assert_eq!(spans[0].start_time_ms, 1_700_000_000_123);
        assert_eq!(spans[0].end_time_ms, 1_700_000_000_223);
        assert_eq!(spans[0].parent_span_id, None);
        assert_eq!(spans[0].status.as_ref().map(|s| s.code), Some(2));
    }

    fn span(channel: &str, id: &str) -> TraceSpan {
        TraceSpan {
            trace_id: "t".into(),
            span_id: id.into(),
            parent_span_id: None,
            name: "op".into(),
            start_time_ms: 0,
            end_time_ms: 0,
            channel: channel.into(),
            attributes: Map::new(),
            status: None,
        }
    }

    #[test]
    fn buffer_keeps_the_latest_items_and_evicts_the_stalest_channel() {
        let buffer: ChannelBuffer<TraceSpan> = ChannelBuffer::new(2, 2);

        buffer.add_batch(&[span("a", "1"), span("a", "2"), span("a", "3"), span("b", "4")]);

        let ids = |channel: &str| {
            buffer
                .get_all(channel)
                .into_iter()
                .map(|s| s.span_id)
                .collect::<Vec<_>>()
        };

        assert_eq!(ids("a"), vec!["2", "3"]);

        buffer.add_batch(&[span("a", "5"), span("c", "6")]);

        assert_eq!(ids("b"), Vec::<String>::new());
        assert_eq!(ids("a"), vec!["3", "5"]);
        assert_eq!(ids("c"), vec!["6"]);
    }
}
