//! The channels the server has seen since it started: the activity
//! `/api/stats` reports, and each channel's newest logs, which answer
//! `GET /api/logs?afterId=` without touching SQLite. Mirrors the Bun server's
//! `LogBuffer` (`packages/api/src/lib/log-buffer.ts`).

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::{json, Value};

use crate::model::{LogEntry, DEFAULT_CHANNEL};

/// A log held in memory: its batch, shared with the writer, and its place in it.
struct BufferedLog {
    batch: Arc<Vec<LogEntry>>,
    index: usize,
}

impl BufferedLog {
    fn entry(&self) -> &LogEntry {
        &self.batch[self.index]
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ChannelInfo {
    name: String,
    created_at: i64,
    last_activity: i64,
    log_count: u64,
    /// Order of registration, which is the order `/api/stats` lists them in.
    #[serde(skip)]
    seq: u64,
    /// The newest logs, oldest first.
    #[serde(skip)]
    logs: VecDeque<BufferedLog>,
}

#[derive(Default)]
struct Registered {
    by_name: HashMap<String, ChannelInfo>,
    next_seq: u64,
}

impl Registered {
    fn register(&mut self, name: &str, now: i64) {
        let info = ChannelInfo {
            name: name.to_owned(),
            created_at: now,
            last_activity: now,
            log_count: 0,
            seq: self.next_seq,
            logs: VecDeque::new(),
        };

        self.next_seq += 1;
        self.by_name.insert(name.to_owned(), info);
    }

    /// In order of registration.
    fn ordered(&self) -> Vec<&ChannelInfo> {
        let mut infos: Vec<&ChannelInfo> = self.by_name.values().collect();

        infos.sort_by_key(|info| info.seq);
        infos
    }
}

pub struct Channels {
    registered: Mutex<Registered>,
    max_channels: usize,
    /// Logs kept in memory per channel; 0 keeps none and every read goes to SQLite.
    max_logs_per_channel: usize,
}

impl Channels {
    pub fn new(max_channels: usize, max_logs_per_channel: usize, now: i64) -> Self {
        let mut registered = Registered::default();

        registered.register(DEFAULT_CHANNEL, now);

        Channels {
            registered: Mutex::new(registered),
            max_channels,
            max_logs_per_channel,
        }
    }

    /// Count a batch into its channels and keep its logs in their buffers. At
    /// the channel cap, the one idle longest (never the default) makes room for a new one.
    pub fn record(&self, batch: &Arc<Vec<LogEntry>>, now: i64) {
        let mut registered = self.registered.lock().unwrap();

        for (index, entry) in batch.iter().enumerate() {
            if !registered.by_name.contains_key(&entry.channel) {
                if registered.by_name.len() >= self.max_channels {
                    let stalest = registered
                        .by_name
                        .values()
                        .filter(|info| info.name != DEFAULT_CHANNEL)
                        .min_by_key(|info| (info.last_activity, info.seq))
                        .map(|info| info.name.clone());

                    if let Some(stalest) = stalest {
                        registered.by_name.remove(&stalest);
                    }
                }

                registered.register(&entry.channel, now);
            }

            let info = registered.by_name.get_mut(&entry.channel).expect("registered above");

            info.log_count += 1;
            info.last_activity = now;

            if self.max_logs_per_channel > 0 {
                info.logs.push_back(BufferedLog {
                    batch: batch.clone(),
                    index,
                });

                if info.logs.len() > self.max_logs_per_channel {
                    info.logs.pop_front();
                }
            }
        }
    }

    /// The buffered logs that came after `after_id`, as the response body:
    /// those of one channel in arrival order, or of every channel ordered by
    /// time. None when the id is not in the buffer (already dropped, or never
    /// held), which sends the caller to SQLite.
    pub fn after(&self, after_id: &str, channel: Option<&str>) -> Option<Value> {
        let registered = self.registered.lock().unwrap();

        let logs: Vec<&LogEntry> = match channel {
            Some(name) => registered
                .by_name
                .get(name)?
                .logs
                .iter()
                .map(BufferedLog::entry)
                .collect(),
            None => {
                let mut logs: Vec<&LogEntry> = registered
                    .ordered()
                    .into_iter()
                    .flat_map(|info| info.logs.iter().map(BufferedLog::entry))
                    .collect();

                // Stable, so logs with the same time keep their channel and arrival order.
                logs.sort_by_key(|log| log.time);
                logs
            }
        };

        let position = logs.iter().position(|log| log.id == after_id)?;
        let newer = &logs[position + 1..];

        Some(json!({ "count": newer.len(), "logs": newer, "channel": channel.unwrap_or("all") }))
    }

    /// Empty one channel's buffer and count, or go back to just the default channel.
    pub fn clear(&self, channel: Option<&str>, now: i64) {
        let mut registered = self.registered.lock().unwrap();

        match channel {
            Some(name) => {
                if let Some(info) = registered.by_name.get_mut(name) {
                    info.log_count = 0;
                    info.logs.clear();
                }
            }
            None => {
                registered.by_name.clear();
                registered.register(DEFAULT_CHANNEL, now);
            }
        }
    }

    pub fn remove(&self, name: &str) {
        self.registered.lock().unwrap().by_name.remove(name);
    }

    /// Forget the channels idle for longer than `ttl_ms`, except the default one.
    pub fn expire(&self, now: i64, ttl_ms: i64) {
        self.registered
            .lock()
            .unwrap()
            .by_name
            .retain(|name, info| name == DEFAULT_CHANNEL || now - info.last_activity <= ttl_ms);
    }

    pub fn names(&self) -> Vec<String> {
        self.registered.lock().unwrap().by_name.keys().cloned().collect()
    }

    pub fn len(&self) -> usize {
        self.registered.lock().unwrap().by_name.len()
    }

    /// The body of `/api/stats`.
    pub fn stats(&self) -> Value {
        let registered = self.registered.lock().unwrap();
        let channels = registered.ordered();

        json!({ "channelCount": channels.len(), "maxChannels": self.max_channels, "channels": channels })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{normalize_plain, Identity};

    fn batch(logs: Value) -> Arc<Vec<LogEntry>> {
        let Value::Array(logs) = logs else { panic!("array") };

        Arc::new(
            logs.into_iter()
                .map(|log| {
                    let Value::Object(log) = log else { panic!("object") };

                    normalize_plain(log, DEFAULT_CHANNEL, &Identity::default())
                })
                .collect(),
        )
    }

    fn messages(body: Option<Value>) -> Option<Vec<String>> {
        let body = body?;
        let logs = body["logs"].as_array().unwrap();

        assert_eq!(body["count"], logs.len());

        Some(logs.iter().map(|log| log["msg"].as_str().unwrap().to_owned()).collect())
    }

    #[test]
    fn after_returns_what_followed_an_id_in_one_channel() {
        let channels = Channels::new(100, 10, 0);
        let first = batch(json!([{ "msg": "a", "channel": "web" }, { "msg": "b", "channel": "web" }]));
        let second = batch(json!([{ "msg": "c", "channel": "web" }, { "msg": "other", "channel": "api" }]));

        channels.record(&first, 1);
        channels.record(&second, 2);

        assert_eq!(
            messages(channels.after(&first[0].id, Some("web"))).unwrap(),
            vec!["b", "c"]
        );
        assert_eq!(
            messages(channels.after(&second[0].id, Some("web"))).unwrap(),
            Vec::<String>::new()
        );
        // The id belongs to another channel, or to none: SQLite decides.
        assert!(channels.after(&first[0].id, Some("api")).is_none());
        assert!(channels.after("unknown", Some("web")).is_none());
        assert!(channels.after(&first[0].id, Some("never-seen")).is_none());
    }

    #[test]
    fn after_orders_every_channel_by_time() {
        let channels = Channels::new(100, 10, 0);
        let logs = batch(json!([
            { "msg": "web 10", "channel": "web", "time": 10 },
            { "msg": "api 5", "channel": "api", "time": 5 },
            { "msg": "web 20", "channel": "web", "time": 20 },
            { "msg": "api 15", "channel": "api", "time": 15 }
        ]));

        channels.record(&logs, 1);

        assert_eq!(
            messages(channels.after(&logs[1].id, None)).unwrap(),
            vec!["web 10", "api 15", "web 20"]
        );
    }

    #[test]
    fn the_buffer_keeps_only_the_newest_logs_and_none_at_zero() {
        let channels = Channels::new(100, 2, 0);
        let logs = batch(json!([{ "msg": "a" }, { "msg": "b" }, { "msg": "c" }]));

        channels.record(&logs, 1);

        // "a" was dropped, so its id no longer resolves here.
        assert!(channels.after(&logs[0].id, None).is_none());
        assert_eq!(messages(channels.after(&logs[1].id, None)).unwrap(), vec!["c"]);

        let disk_only = Channels::new(100, 0, 0);

        disk_only.record(&logs, 1);

        assert!(disk_only.after(&logs[0].id, None).is_none());
        assert_eq!(disk_only.stats()["channels"][0]["logCount"], 3);
    }

    #[test]
    fn stats_list_channels_in_order_of_registration_and_clear_resets_them() {
        let channels = Channels::new(100, 10, 5);

        channels.record(
            &batch(json!([{ "msg": "x", "channel": "zeta" }, { "msg": "y", "channel": "alpha" }])),
            7,
        );

        let stats = channels.stats();
        let names: Vec<&str> = stats["channels"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["name"].as_str().unwrap())
            .collect();

        assert_eq!(names, vec!["default", "zeta", "alpha"]);
        assert_eq!(stats["channelCount"], 3);
        assert_eq!(
            stats["channels"][1],
            json!({ "name": "zeta", "createdAt": 7, "lastActivity": 7, "logCount": 1 })
        );

        channels.clear(Some("zeta"), 8);

        assert_eq!(channels.stats()["channels"][1]["logCount"], 0);

        channels.clear(None, 9);

        assert_eq!(channels.names(), vec!["default"]);
    }

    #[test]
    fn at_the_cap_the_idlest_channel_goes_and_idle_ones_expire() {
        let channels = Channels::new(3, 10, 0);

        channels.record(&batch(json!([{ "msg": "1", "channel": "old" }])), 100);
        channels.record(&batch(json!([{ "msg": "2", "channel": "fresh" }])), 900);
        channels.record(&batch(json!([{ "msg": "3", "channel": "new" }])), 950);

        let mut names = channels.names();

        names.sort();

        assert_eq!(names, vec!["default", "fresh", "new"]);

        // The default channel never expires, however long it has been idle.
        channels.expire(1000, 60);

        assert_eq!(channels.len(), 2);
        assert!(channels.names().contains(&"new".to_owned()));
    }
}
