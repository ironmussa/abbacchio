//! SQLite persistence. One writer thread owns the write connection and drains
//! a queue of batches; reads go through a separate read-only connection.
//!
//! The schema is the one `packages/api/src/lib/database.ts` creates, so both
//! servers and the MCP server can open the same file. Rows reach the full-text
//! index in bulk, never through a per-row insert trigger (that trigger costs
//! more than the rest of the insert): in the inserting transaction (`Batch`,
//! what the Bun server does) or while the ingest queue is empty (`Deferred`).
//! Only `Deferred` leaves rows unindexed for a while, so only it keeps a
//! watermark, in `logs_fts_state.indexed_rowid`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OpenFlags, Row};
use serde::Serialize;
use serde_json::value::RawValue;
use tokio::sync::{mpsc, oneshot};

use crate::model::{now_ms, LogEntry};
use crate::telemetry::{MetricDataPoint, TraceSpan};

const NO_NAMESPACE: &str = "(none)";
/// Rows written per transaction at most.
const MAX_TX_ROWS: usize = 5_000;
/// Rows indexed into FTS per idle step. Small, so a burst waits little.
const FTS_CHUNK_ROWS: i64 = 2_000;
const PRUNE_INTERVAL: Duration = Duration::from_secs(30);
const LOG_COLUMNS: &str = "logs.id, logs.level, logs.level_label, logs.time, logs.msg, logs.namespace, \
     logs.channel, logs.data, logs.trace_id, logs.span_id, logs.source, logs.instance_id, logs.source_verified";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum FtsMode {
    /// Per-row insert trigger, as the Bun server did before: searchable at
    /// once, slow inserts. Kept as the baseline to measure against.
    Sync,
    /// Indexed in bulk in the transaction that inserts the rows: searchable at
    /// once. The Bun server does the same, with the same triggers.
    Batch,
    /// Indexed in bulk while the ingest queue is empty: fastest ingest, and
    /// search trails behind under sustained load.
    Deferred,
}

pub struct StoreConfig {
    pub path: PathBuf,
    pub fts: FtsMode,
    /// 0 = unlimited
    pub max_logs: i64,
    /// 0 = unlimited
    pub ttl_ms: i64,
    pub cache_size: i64,
    pub mmap_size: i64,
    /// Batches the ingest queue holds before senders wait.
    pub queue_batches: usize,
}

pub enum Msg {
    Logs(Arc<Vec<LogEntry>>),
    Metrics(Vec<MetricDataPoint>),
    Spans(Vec<TraceSpan>),
    /// Answered once everything queued before it is committed.
    Flush(oneshot::Sender<()>),
    /// Delete the logs, metrics and traces of one channel, or of all of them.
    Clear(Option<String>, oneshot::Sender<()>),
}

/// What one transaction writes.
#[derive(Default)]
struct Pending {
    logs: Vec<Arc<Vec<LogEntry>>>,
    metrics: Vec<MetricDataPoint>,
    spans: Vec<TraceSpan>,
    rows: usize,
}

#[derive(Default)]
struct ChannelTally {
    levels: HashMap<String, i64>,
    namespaces: HashMap<String, i64>,
}

/// Level and namespace counts per channel, moved with every insert and delete
/// so `/api/logs/counts` never scans the table.
#[derive(Default)]
struct Tallies(HashMap<String, ChannelTally>);

fn bump(map: &mut HashMap<String, i64>, key: &str, delta: i64) {
    let next = map.get(key).copied().unwrap_or(0) + delta;

    if next > 0 {
        map.insert(key.to_owned(), next);
    } else {
        map.remove(key);
    }
}

impl Tallies {
    fn add(&mut self, channel: &str, level_label: &str, namespace: &str, delta: i64) {
        let tally = self.0.entry(channel.to_owned()).or_default();

        bump(&mut tally.levels, level_label, delta);
        bump(&mut tally.namespaces, namespace, delta);

        if tally.levels.is_empty() {
            self.0.remove(channel);
        }
    }
}

#[derive(Serialize)]
pub struct LogCounts {
    pub levels: HashMap<String, i64>,
    pub namespaces: HashMap<String, i64>,
    pub total: i64,
}

/// A stored log as the API returns it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredLog {
    id: String,
    level: i64,
    level_label: String,
    time: i64,
    msg: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    namespace: Option<String>,
    channel: String,
    data: Box<RawValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    trace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    span_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    instance_id: Option<String>,
    source_verified: bool,
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.filter(|s| !s.is_empty())
}

fn row_to_log(row: &Row) -> rusqlite::Result<StoredLog> {
    let data: Option<String> = row.get(7)?;
    let data = data
        .and_then(|d| RawValue::from_string(d).ok())
        .unwrap_or_else(|| RawValue::from_string("{}".into()).expect("valid JSON"));

    Ok(StoredLog {
        id: row.get(0)?,
        level: row.get(1)?,
        level_label: row.get(2)?,
        time: row.get(3)?,
        msg: row.get(4)?,
        namespace: non_empty(row.get(5)?),
        channel: row.get(6)?,
        data,
        trace_id: non_empty(row.get(8)?),
        span_id: non_empty(row.get(9)?),
        source: non_empty(row.get(10)?),
        instance_id: non_empty(row.get(11)?),
        source_verified: row.get::<_, i64>(12)? == 1,
    })
}

#[derive(Default, Clone)]
pub struct LogFilter {
    pub channel: Option<String>,
    pub levels: Vec<String>,
    pub namespaces: Vec<String>,
}

/// Turn free text into an FTS5 query: every word a quoted prefix, all required.
pub fn build_fts_query(input: &str) -> String {
    input
        .split_whitespace()
        .filter_map(|token| {
            let sanitized: String = token
                .chars()
                .filter(|c| !"\"'*(){}[]^~\\:+-!,;.".contains(*c))
                .collect();

            (!sanitized.is_empty()).then(|| format!("\"{sanitized}\"*"))
        })
        .collect::<Vec<_>>()
        .join(" AND ")
}

fn placeholders(count: usize) -> String {
    vec!["?"; count].join(", ")
}

/// Append the channel, level and namespace conditions and their bindings.
fn add_filter(conditions: &mut Vec<String>, binds: &mut Vec<SqlValue>, filter: &LogFilter) {
    if let Some(channel) = &filter.channel {
        conditions.push("logs.channel = ?".into());
        binds.push(SqlValue::Text(channel.clone()));
    }

    if !filter.levels.is_empty() {
        conditions.push(format!("logs.level_label IN ({})", placeholders(filter.levels.len())));
        binds.extend(filter.levels.iter().cloned().map(SqlValue::Text));
    }

    if !filter.namespaces.is_empty() {
        let named: Vec<&String> = filter.namespaces.iter().filter(|n| *n != NO_NAMESPACE).collect();
        let mut parts = Vec::new();

        if named.len() < filter.namespaces.len() {
            parts.push("logs.namespace IS NULL".to_owned());
        }

        if !named.is_empty() {
            parts.push(format!("logs.namespace IN ({})", placeholders(named.len())));
            binds.extend(named.into_iter().cloned().map(SqlValue::Text));
        }

        conditions.push(format!("({})", parts.join(" OR ")));
    }
}

fn where_clause(conditions: &[String]) -> String {
    if conditions.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", conditions.join(" AND "))
    }
}

fn select_logs(conn: &Connection, sql: &str, binds: Vec<SqlValue>) -> rusqlite::Result<Vec<StoredLog>> {
    let mut stmt = conn.prepare_cached(sql)?;
    let rows = stmt.query_map(params_from_iter(binds), row_to_log)?;

    rows.collect()
}

/// The result of `POST /api/sql`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlResult {
    columns: Vec<String>,
    rows: Vec<serde_json::Map<String, serde_json::Value>>,
    row_count: usize,
    execution_time_ms: f64,
    truncated: bool,
}

/// Bytes of rows `POST /api/sql` returns at most.
const MAX_SQL_RESPONSE_BYTES: usize = 10 * 1024 * 1024;

fn sql_cell(value: rusqlite::types::ValueRef) -> serde_json::Value {
    use rusqlite::types::ValueRef;

    match value {
        ValueRef::Null => serde_json::Value::Null,
        ValueRef::Integer(n) => n.into(),
        ValueRef::Real(n) => serde_json::Number::from_f64(n).map_or(serde_json::Value::Null, Into::into),
        ValueRef::Text(text) => String::from_utf8_lossy(text).into_owned().into(),
        ValueRef::Blob(bytes) => bytes.to_vec().into(),
    }
}

fn open_read_only(path: &std::path::Path, mmap_size: i64) -> rusqlite::Result<Connection> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;

    conn.busy_timeout(Duration::from_secs(5))?;
    conn.pragma_update(None, "mmap_size", mmap_size)?;

    Ok(conn)
}

pub struct Store {
    tx: mpsc::Sender<Msg>,
    read: Mutex<Connection>,
    /// Its own read-only connection, so a slow ad-hoc query never holds up the dashboard's reads.
    sql: Mutex<Connection>,
    tallies: Arc<Mutex<Tallies>>,
    /// Highest rowid written and highest rowid in the full-text index.
    // Only the tests read these two; the writer holds its own handles.
    #[cfg_attr(not(test), allow(dead_code))]
    written_rowid: Arc<AtomicI64>,
    #[cfg_attr(not(test), allow(dead_code))]
    indexed_rowid: Arc<AtomicI64>,
}

impl Store {
    /// Open the database and start the writer thread. Joining the returned
    /// handle after every `Store` clone of the sender is gone flushes the queue.
    pub fn open(config: StoreConfig) -> rusqlite::Result<(Store, JoinHandle<()>)> {
        if let Some(dir) = config.path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }

        let conn = Connection::open(&config.path)?;

        // Same pragmas, in the same order, as the Bun server.
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "OFF")?;
        conn.pragma_update(None, "cache_size", config.cache_size)?;
        conn.pragma_update(None, "temp_store", "MEMORY")?;
        conn.pragma_update(None, "mmap_size", config.mmap_size)?;
        conn.pragma_update(None, "page_size", 8192)?;
        conn.busy_timeout(Duration::from_secs(5))?;

        let auto_vacuum: i64 = conn.query_row("PRAGMA auto_vacuum", [], |row| row.get(0))?;

        conn.pragma_update(None, "auto_vacuum", "INCREMENTAL")?;

        if auto_vacuum != 2 {
            conn.execute_batch("VACUUM")?;
        }

        create_tables(&conn)?;

        let indexed = configure_fts(&conn, config.fts)?;
        let written: i64 = conn.query_row("SELECT COALESCE(MAX(rowid), 0) FROM logs", [], |row| row.get(0))?;

        let mut tallies = Tallies::default();

        {
            let mut stmt = conn.prepare(&format!("SELECT {TALLY_COLUMNS} FROM logs GROUP BY 1, 2, 3"))?;
            let mut rows = stmt.query([])?;

            while let Some(row) = rows.next()? {
                tallies.add(
                    &row.get::<_, String>(0)?,
                    &row.get::<_, String>(1)?,
                    &row.get::<_, String>(2)?,
                    row.get(3)?,
                );
            }
        }

        let read = open_read_only(&config.path, config.mmap_size)?;
        let sql = open_read_only(&config.path, config.mmap_size)?;

        let (tx, rx) = mpsc::channel(config.queue_batches);
        let tallies = Arc::new(Mutex::new(tallies));
        let written_rowid = Arc::new(AtomicI64::new(written));
        let indexed_rowid = Arc::new(AtomicI64::new(indexed.unwrap_or(written)));

        let writer = Writer {
            conn,
            rx,
            fts: config.fts,
            max_logs: config.max_logs,
            ttl_ms: config.ttl_ms,
            tallies: tallies.clone(),
            written_rowid: written_rowid.clone(),
            indexed_rowid: indexed_rowid.clone(),
        };

        let handle = std::thread::Builder::new()
            .name("sqlite-writer".into())
            .spawn(move || writer.run())
            .expect("spawn writer thread");

        Ok((
            Store {
                tx,
                read: Mutex::new(read),
                sql: Mutex::new(sql),
                tallies,
                written_rowid,
                indexed_rowid,
            },
            handle,
        ))
    }

    /// Queue a batch for the writer. Waits while the queue is full, which is
    /// the backpressure on producers.
    pub async fn insert(&self, entries: Arc<Vec<LogEntry>>) -> bool {
        self.tx.send(Msg::Logs(entries)).await.is_ok()
    }

    pub async fn insert_metrics(&self, points: Vec<MetricDataPoint>) -> bool {
        self.tx.send(Msg::Metrics(points)).await.is_ok()
    }

    pub async fn insert_spans(&self, spans: Vec<TraceSpan>) -> bool {
        self.tx.send(Msg::Spans(spans)).await.is_ok()
    }

    /// Wait until everything queued so far is committed.
    pub async fn flush(&self) {
        let (done, wait) = oneshot::channel();

        if self.tx.send(Msg::Flush(done)).await.is_ok() {
            let _ = wait.await;
        }
    }

    pub async fn clear(&self, channel: Option<String>) {
        let (done, wait) = oneshot::channel();

        if self.tx.send(Msg::Clear(channel, done)).await.is_ok() {
            let _ = wait.await;
        }
    }

    /// Run an ad-hoc read-only query. `sql` must come from `crate::sql::prepare`.
    pub fn execute_sql(&self, sql: &str) -> rusqlite::Result<SqlResult> {
        let conn = self.sql.lock().unwrap();
        let started = Instant::now();
        let mut stmt = conn.prepare(sql)?;
        let names: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
        let mut rows = Vec::new();
        let mut bytes = 0;
        let mut truncated = false;
        let mut cursor = stmt.query([])?;

        while let Some(row) = cursor.next()? {
            let mut object = serde_json::Map::with_capacity(names.len());

            for (index, name) in names.iter().enumerate() {
                object.insert(name.clone(), sql_cell(row.get_ref(index)?));
            }

            bytes += serde_json::to_string(&object).map_or(0, |json| json.len());

            if bytes > MAX_SQL_RESPONSE_BYTES {
                truncated = true;
                break;
            }

            rows.push(object);
        }

        Ok(SqlResult {
            // As the Bun server does, an empty result names no columns.
            columns: if rows.is_empty() { Vec::new() } else { names },
            row_count: rows.len(),
            rows,
            execution_time_ms: (started.elapsed().as_secs_f64() * 100_000.0).round() / 100.0,
            truncated,
        })
    }

    /// Rows written but not yet in the full-text index.
    #[cfg(test)]
    pub fn fts_backlog(&self) -> i64 {
        (self.written_rowid.load(Ordering::Relaxed) - self.indexed_rowid.load(Ordering::Relaxed)).max(0)
    }

    pub fn counts(&self, channel: Option<&str>) -> LogCounts {
        let tallies = self.tallies.lock().unwrap();
        let mut levels: HashMap<String, i64> = HashMap::new();
        let mut namespaces: HashMap<String, i64> = HashMap::new();

        for (name, tally) in &tallies.0 {
            if channel.is_some_and(|c| c != name) {
                continue;
            }

            for (key, count) in &tally.levels {
                *levels.entry(key.clone()).or_default() += count;
            }

            for (key, count) in &tally.namespaces {
                *namespaces.entry(key.clone()).or_default() += count;
            }
        }

        let total = levels.values().sum();

        LogCounts {
            levels,
            namespaces,
            total,
        }
    }

    /// Channels that hold logs, plus the default one, sorted.
    pub fn channels(&self) -> Vec<String> {
        let tallies = self.tallies.lock().unwrap();
        let mut channels: Vec<String> = tallies.0.keys().cloned().collect();

        if !tallies.0.contains_key(crate::model::DEFAULT_CHANNEL) {
            channels.push(crate::model::DEFAULT_CHANNEL.to_owned());
        }

        channels.sort();
        channels
    }

    /// The newest `limit` logs matching the filter, newest first, and how many match in all.
    pub fn newest(
        &self,
        filter: &LogFilter,
        search: Option<&str>,
        limit: i64,
    ) -> rusqlite::Result<(Vec<StoredLog>, i64)> {
        let mut conditions = Vec::new();
        let mut binds = Vec::new();
        let mut from = "logs";

        add_filter(&mut conditions, &mut binds, filter);

        let fts_query = search.map(build_fts_query).filter(|q| !q.is_empty());

        if let Some(query) = fts_query {
            from = "logs JOIN logs_fts ON logs.rowid = logs_fts.rowid";
            conditions.push("logs_fts MATCH ?".into());
            binds.push(SqlValue::Text(query));
        }

        let where_sql = where_clause(&conditions);
        let conn = self.read.lock().unwrap();

        let total: i64 = conn
            .prepare_cached(&format!("SELECT COUNT(*) FROM {from} {where_sql}"))?
            .query_row(params_from_iter(binds.iter()), |row| row.get(0))?;

        binds.push(SqlValue::Integer(limit));

        let logs = select_logs(
            &conn,
            &format!("SELECT {LOG_COLUMNS} FROM {from} {where_sql} ORDER BY logs.time DESC, logs.rowid DESC LIMIT ?"),
            binds,
        )?;

        Ok((logs, total))
    }

    /// Logs inserted after `after_id`, oldest first. A cursor that retention
    /// already pruned starts from the oldest remaining log.
    pub fn after(&self, after_id: &str, filter: &LogFilter, limit: i64) -> rusqlite::Result<Vec<StoredLog>> {
        let mut conditions = vec!["logs.rowid > COALESCE((SELECT rowid FROM logs WHERE id = ?), 0)".to_owned()];
        let mut binds = vec![SqlValue::Text(after_id.to_owned())];

        add_filter(&mut conditions, &mut binds, filter);
        binds.push(SqlValue::Integer(limit));

        select_logs(
            &self.read.lock().unwrap(),
            &format!(
                "SELECT {LOG_COLUMNS} FROM logs {} ORDER BY logs.time ASC LIMIT ?",
                where_clause(&conditions)
            ),
            binds,
        )
    }

    /// Up to `limit` logs inserted before `before_id`, oldest first, and whether older ones remain.
    pub fn before(&self, before_id: &str, filter: &LogFilter, limit: i64) -> rusqlite::Result<(Vec<StoredLog>, bool)> {
        let mut conditions = vec!["logs.rowid < (SELECT rowid FROM logs WHERE id = ?)".to_owned()];
        let mut binds = vec![SqlValue::Text(before_id.to_owned())];

        add_filter(&mut conditions, &mut binds, filter);
        binds.push(SqlValue::Integer(limit + 1));

        let mut logs = select_logs(
            &self.read.lock().unwrap(),
            &format!(
                "SELECT {LOG_COLUMNS} FROM logs {} ORDER BY logs.rowid DESC LIMIT ?",
                where_clause(&conditions)
            ),
            binds,
        )?;

        let has_more = logs.len() as i64 > limit;

        logs.truncate(limit as usize);
        logs.reverse();

        Ok((logs, has_more))
    }
}

const TALLY_COLUMNS: &str = "channel, level_label, COALESCE(namespace, '(none)') as ns, COUNT(*) as count";

fn create_tables(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS logs (
            id TEXT PRIMARY KEY,
            level INTEGER NOT NULL,
            level_label TEXT NOT NULL,
            time INTEGER NOT NULL,
            msg TEXT NOT NULL DEFAULT '',
            namespace TEXT,
            channel TEXT NOT NULL DEFAULT 'default',
            data TEXT DEFAULT '{}',
            trace_id TEXT,
            span_id TEXT,
            source TEXT,
            instance_id TEXT,
            source_verified INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_logs_channel_time ON logs(channel, time DESC);
        CREATE INDEX IF NOT EXISTS idx_logs_level ON logs(level);
        CREATE INDEX IF NOT EXISTS idx_logs_time ON logs(time DESC);
        CREATE INDEX IF NOT EXISTS idx_logs_trace_id ON logs(trace_id);
        CREATE TABLE IF NOT EXISTS metrics (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            description TEXT,
            unit TEXT,
            type TEXT NOT NULL,
            channel TEXT NOT NULL DEFAULT 'default',
            time_unix_nano INTEGER NOT NULL,
            value REAL NOT NULL,
            attributes TEXT DEFAULT '{}'
        );
        CREATE INDEX IF NOT EXISTS idx_metrics_channel_time ON metrics(channel, time_unix_nano DESC);
        CREATE INDEX IF NOT EXISTS idx_metrics_name ON metrics(name);
        CREATE TABLE IF NOT EXISTS traces (
            trace_id TEXT NOT NULL,
            span_id TEXT NOT NULL,
            parent_span_id TEXT,
            name TEXT NOT NULL,
            start_time_ms INTEGER NOT NULL,
            end_time_ms INTEGER NOT NULL,
            channel TEXT NOT NULL DEFAULT 'default',
            attributes TEXT DEFAULT '{}',
            status_code INTEGER,
            status_message TEXT,
            PRIMARY KEY (trace_id, span_id)
        );
        CREATE INDEX IF NOT EXISTS idx_traces_channel ON traces(channel, start_time_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_traces_trace_id ON traces(trace_id);",
    )?;

    let fts_exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='logs_fts')",
        [],
        |row| row.get(0),
    )?;

    conn.execute_batch(
        "CREATE VIRTUAL TABLE IF NOT EXISTS logs_fts USING fts5(
            msg, data,
            content=logs,
            content_rowid=rowid,
            tokenize='unicode61 remove_diacritics 2'
        );",
    )?;

    if !fts_exists {
        conn.execute_batch("INSERT INTO logs_fts(logs_fts) VALUES('rebuild')")?;
    }

    Ok(())
}

const PLAIN_DELETE_TRIGGER: &str = "CREATE TRIGGER logs_fts_delete AFTER DELETE ON logs BEGIN
       INSERT INTO logs_fts(logs_fts, rowid, msg, data) VALUES('delete', old.rowid, old.msg, old.data);
     END;";

/// Install the triggers for `mode`. Returns the full-text watermark when the
/// index is deferred, and None when every row is indexed as it is inserted.
fn configure_fts(conn: &Connection, mode: FtsMode) -> rusqlite::Result<Option<i64>> {
    let has_state: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='logs_fts_state')",
        [],
        |row| row.get(0),
    )?;

    // The modes define the same trigger names differently, so start clean.
    conn.execute_batch("DROP TRIGGER IF EXISTS logs_fts_insert; DROP TRIGGER IF EXISTS logs_fts_delete;")?;

    if mode != FtsMode::Deferred && has_state {
        // A deferred run left rows unindexed: catch up, then drop the watermark.
        conn.execute_batch(
            "BEGIN;
             INSERT INTO logs_fts(rowid, msg, data)
               SELECT rowid, msg, data FROM logs
               WHERE rowid > (SELECT indexed_rowid FROM logs_fts_state);
             DROP TABLE logs_fts_state;
             COMMIT;",
        )?;
    }

    match mode {
        FtsMode::Sync => {
            conn.execute_batch(
                "CREATE TRIGGER logs_fts_insert AFTER INSERT ON logs BEGIN
                   INSERT INTO logs_fts(rowid, msg, data) VALUES (new.rowid, new.msg, new.data);
                 END;",
            )?;
            conn.execute_batch(PLAIN_DELETE_TRIGGER)?;

            Ok(None)
        }
        FtsMode::Batch => {
            conn.execute_batch(PLAIN_DELETE_TRIGGER)?;

            Ok(None)
        }
        FtsMode::Deferred => {
            if !has_state {
                // Until now every row was indexed as it was inserted, so the index is complete.
                conn.execute_batch(
                    "CREATE TABLE logs_fts_state (id INTEGER PRIMARY KEY CHECK (id = 1), indexed_rowid INTEGER NOT NULL);
                     INSERT INTO logs_fts_state (id, indexed_rowid) SELECT 1, COALESCE(MAX(rowid), 0) FROM logs;",
                )?;
            }

            // Only rows at or below the watermark are in the index; telling
            // FTS5 to delete a row it never indexed corrupts it.
            conn.execute_batch(
                "CREATE TRIGGER logs_fts_delete AFTER DELETE ON logs
                 WHEN old.rowid <= (SELECT indexed_rowid FROM logs_fts_state) BEGIN
                   INSERT INTO logs_fts(logs_fts, rowid, msg, data) VALUES('delete', old.rowid, old.msg, old.data);
                 END;",
            )?;

            conn.query_row("SELECT indexed_rowid FROM logs_fts_state", [], |row| row.get(0))
                .map(Some)
        }
    }
}

struct Writer {
    conn: Connection,
    rx: mpsc::Receiver<Msg>,
    fts: FtsMode,
    max_logs: i64,
    ttl_ms: i64,
    tallies: Arc<Mutex<Tallies>>,
    written_rowid: Arc<AtomicI64>,
    indexed_rowid: Arc<AtomicI64>,
}

impl Writer {
    fn backlog(&self) -> bool {
        self.fts == FtsMode::Deferred
            && self.indexed_rowid.load(Ordering::Relaxed) < self.written_rowid.load(Ordering::Relaxed)
    }

    fn run(mut self) {
        // Only used to wait on the queue with a timeout.
        let waiter = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("writer runtime");
        let mut last_prune = Instant::now();

        loop {
            // With rows left to index, never block: ingest goes first, and the
            // index advances one chunk each time the queue is empty.
            let next = if self.backlog() {
                match self.rx.try_recv() {
                    Ok(msg) => Some(msg),
                    Err(mpsc::error::TryRecvError::Empty) => None,
                    Err(mpsc::error::TryRecvError::Disconnected) => break,
                }
            } else {
                let rx = &mut self.rx;

                match waiter.block_on(async { tokio::time::timeout(Duration::from_secs(1), rx.recv()).await }) {
                    Ok(Some(msg)) => Some(msg),
                    Ok(None) => break,
                    Err(_) => None,
                }
            };

            match next {
                Some(msg) => self.drain(msg),
                None if self.backlog() => report("fts index", self.index_chunk()),
                None => {}
            }

            if last_prune.elapsed() >= PRUNE_INTERVAL {
                report("prune", self.prune());
                last_prune = Instant::now();
            }
        }
    }

    /// Write `first` and whatever data is already queued behind it in one
    /// transaction, then run the control message that ended the run, if any.
    fn drain(&mut self, first: Msg) {
        let mut pending = Pending::default();
        let mut control = None;
        let mut next = Some(first);

        while let Some(msg) = next.take() {
            match msg {
                Msg::Logs(batch) => {
                    pending.rows += batch.len();
                    pending.logs.push(batch);
                }
                Msg::Metrics(mut points) => {
                    pending.rows += points.len();
                    pending.metrics.append(&mut points);
                }
                Msg::Spans(mut spans) => {
                    pending.rows += spans.len();
                    pending.spans.append(&mut spans);
                }
                other => {
                    control = Some(other);
                    break;
                }
            }

            if pending.rows < MAX_TX_ROWS {
                next = self.rx.try_recv().ok();
            }
        }

        if pending.rows > 0 {
            report("insert", self.write(&pending));
        }

        match control {
            Some(Msg::Flush(done)) => {
                let _ = done.send(());
            }
            Some(Msg::Clear(channel, done)) => {
                report("clear", self.clear(channel.as_deref()));
                let _ = done.send(());
            }
            _ => {}
        }
    }

    fn write(&mut self, pending: &Pending) -> rusqlite::Result<()> {
        let tx = self.conn.transaction()?;
        let mut written: Vec<&LogEntry> = Vec::new();

        // New rows take rowids above the current maximum, so everything above
        // it after the inserts is exactly what this transaction wrote.
        let rowid_before: i64 = if self.fts == FtsMode::Batch && !pending.logs.is_empty() {
            tx.prepare_cached("SELECT COALESCE(MAX(rowid), 0) FROM logs")?
                .query_row([], |row| row.get(0))?
        } else {
            0
        };

        if !pending.logs.is_empty() {
            let mut stmt = tx.prepare_cached(
                "INSERT OR IGNORE INTO logs (id, level, level_label, time, msg, namespace, channel, data, \
                 trace_id, span_id, source, instance_id, source_verified) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            )?;

            for entry in pending.logs.iter().flat_map(|batch| batch.iter()) {
                let changes = stmt.execute(params![
                    entry.id,
                    entry.level,
                    entry.level_label,
                    entry.time,
                    entry.msg,
                    entry.namespace,
                    entry.channel,
                    entry.data.get(),
                    entry.trace_id,
                    entry.span_id,
                    entry.source,
                    entry.instance_id,
                    entry.source_verified as i64,
                ])?;

                // INSERT OR IGNORE skips a duplicate id, so only written rows are tallied.
                if changes > 0 {
                    written.push(entry);
                }
            }
        }

        let last_rowid = tx.last_insert_rowid();

        if self.fts == FtsMode::Batch && !written.is_empty() {
            tx.prepare_cached(
                "INSERT INTO logs_fts(rowid, msg, data) SELECT rowid, msg, data FROM logs WHERE rowid > ?1",
            )?
            .execute(params![rowid_before])?;
        }

        if !pending.metrics.is_empty() {
            let mut stmt = tx.prepare_cached(
                "INSERT INTO metrics (name, description, unit, type, channel, time_unix_nano, value, attributes) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )?;

            for point in &pending.metrics {
                stmt.execute(params![
                    point.name,
                    point.description,
                    point.unit,
                    point.kind,
                    point.channel,
                    point.time_unix_nano.as_f64().unwrap_or(0.0) as i64,
                    point.value.as_f64().unwrap_or(0.0),
                    serde_json::to_string(&point.attributes).unwrap_or_else(|_| "{}".into()),
                ])?;
            }
        }

        if !pending.spans.is_empty() {
            let mut stmt = tx.prepare_cached(
                "INSERT OR REPLACE INTO traces (trace_id, span_id, parent_span_id, name, start_time_ms, end_time_ms, \
                 channel, attributes, status_code, status_message) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            )?;

            for span in &pending.spans {
                stmt.execute(params![
                    span.trace_id,
                    span.span_id,
                    span.parent_span_id,
                    span.name,
                    span.start_time_ms,
                    span.end_time_ms,
                    span.channel,
                    serde_json::to_string(&span.attributes).unwrap_or_else(|_| "{}".into()),
                    span.status.as_ref().map(|status| status.code),
                    span.status.as_ref().and_then(|status| status.message.as_deref()),
                ])?;
            }
        }

        tx.commit()?;

        if written.is_empty() {
            return Ok(());
        }

        self.written_rowid.fetch_max(last_rowid, Ordering::Relaxed);

        if self.fts != FtsMode::Deferred {
            self.indexed_rowid.fetch_max(last_rowid, Ordering::Relaxed);
        }

        let mut tallies = self.tallies.lock().unwrap();

        for entry in written {
            tallies.add(
                &entry.channel,
                entry.level_label,
                entry.namespace.as_deref().unwrap_or(NO_NAMESPACE),
                1,
            );
        }

        Ok(())
    }

    /// Index the next rows above the watermark into the full-text index.
    fn index_chunk(&mut self) -> rusqlite::Result<()> {
        let from = self.indexed_rowid.load(Ordering::Relaxed);
        let tx = self.conn.transaction()?;

        let upto: Option<i64> = tx
            .prepare_cached("SELECT MAX(rowid) FROM (SELECT rowid FROM logs WHERE rowid > ?1 ORDER BY rowid LIMIT ?2)")?
            .query_row(params![from, FTS_CHUNK_ROWS], |row| row.get(0))?;

        // Nothing above the watermark: the rows were pruned before their turn.
        let upto = upto.unwrap_or_else(|| self.written_rowid.load(Ordering::Relaxed));

        index_rows(&tx, from, upto)?;
        tx.commit()?;

        self.indexed_rowid.store(upto, Ordering::Relaxed);

        Ok(())
    }

    /// Reload the rowid marks after a delete. Deleting the newest rows lets
    /// SQLite hand their rowids out again, so the watermark must not stay above them.
    fn resync_rowids(&mut self) -> rusqlite::Result<()> {
        let max: i64 = self
            .conn
            .query_row("SELECT COALESCE(MAX(rowid), 0) FROM logs", [], |row| row.get(0))?;

        self.written_rowid.store(max, Ordering::Relaxed);

        if self.fts == FtsMode::Deferred {
            self.conn.execute(
                "UPDATE logs_fts_state SET indexed_rowid = MIN(indexed_rowid, ?1)",
                params![max],
            )?;
            self.indexed_rowid.fetch_min(max, Ordering::Relaxed);
        } else {
            self.indexed_rowid.store(max, Ordering::Relaxed);
        }

        Ok(())
    }

    fn clear(&mut self, channel: Option<&str>) -> rusqlite::Result<()> {
        match channel {
            Some(channel) => {
                let tx = self.conn.transaction()?;

                for table in ["logs", "metrics", "traces"] {
                    tx.execute(&format!("DELETE FROM {table} WHERE channel = ?1"), params![channel])?;
                }

                tx.commit()?;
                self.tallies.lock().unwrap().0.remove(channel);
            }
            None => {
                self.conn
                    .execute_batch("DELETE FROM logs; DELETE FROM metrics; DELETE FROM traces;")?;
                self.tallies.lock().unwrap().0.clear();
            }
        }

        self.resync_rowids()
    }

    /// Delete the logs matching `condition` and take them out of the tallies.
    fn delete_where(&mut self, condition: &str, param: i64) -> rusqlite::Result<()> {
        let doomed: Vec<(String, String, String, i64)> = self
            .conn
            .prepare_cached(&format!(
                "SELECT {TALLY_COLUMNS} FROM logs WHERE {condition} GROUP BY 1, 2, 3"
            ))?
            .query_map(params![param], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })?
            .collect::<rusqlite::Result<_>>()?;

        if doomed.is_empty() {
            return Ok(());
        }

        self.conn
            .prepare_cached(&format!("DELETE FROM logs WHERE {condition}"))?
            .execute(params![param])?;

        let mut tallies = self.tallies.lock().unwrap();

        for (channel, level_label, namespace, count) in doomed {
            tallies.add(&channel, &level_label, &namespace, -count);
        }

        Ok(())
    }

    /// Enforce the time and count retention, then hand freed pages back to the OS.
    fn prune(&mut self) -> rusqlite::Result<()> {
        if self.ttl_ms > 0 {
            let cutoff = now_ms() - self.ttl_ms;

            self.delete_where("time < ?1", cutoff)?;
            // Metrics keep nanoseconds.
            self.conn.execute(
                "DELETE FROM metrics WHERE time_unix_nano < ?1",
                params![cutoff * 1_000_000],
            )?;
            self.conn
                .execute("DELETE FROM traces WHERE start_time_ms < ?1", params![cutoff])?;
        }

        if self.max_logs > 0 {
            let cutoff: Option<i64> = self
                .conn
                .prepare_cached("SELECT rowid FROM logs ORDER BY rowid DESC LIMIT 1 OFFSET ?1")?
                .query_row(params![self.max_logs], |row| row.get(0))
                .map(Some)
                .or_else(|err| match err {
                    rusqlite::Error::QueryReturnedNoRows => Ok(None),
                    other => Err(other),
                })?;

            if let Some(rowid) = cutoff {
                self.delete_where("rowid <= ?1", rowid)?;
            }

            // The same count caps the metrics and the traces.
            self.conn.execute(
                "DELETE FROM metrics WHERE id <= (SELECT id FROM metrics ORDER BY id DESC LIMIT 1 OFFSET ?1)",
                params![self.max_logs],
            )?;
            self.conn.execute(
                "DELETE FROM traces WHERE rowid <= (SELECT rowid FROM traces ORDER BY rowid DESC LIMIT 1 OFFSET ?1)",
                params![self.max_logs],
            )?;
        }

        if self.ttl_ms > 0 || self.max_logs > 0 {
            self.conn.execute_batch("PRAGMA incremental_vacuum")?;
            self.resync_rowids()?;
        }

        Ok(())
    }
}

/// Add the rows in `(from, upto]` to the full-text index and move the watermark.
fn index_rows(tx: &rusqlite::Transaction, from: i64, upto: i64) -> rusqlite::Result<()> {
    tx.prepare_cached(
        "INSERT INTO logs_fts(rowid, msg, data) SELECT rowid, msg, data FROM logs WHERE rowid > ?1 AND rowid <= ?2",
    )?
    .execute(params![from, upto])?;
    tx.prepare_cached("UPDATE logs_fts_state SET indexed_rowid = ?1")?
        .execute(params![upto])?;

    Ok(())
}

fn report(what: &str, result: rusqlite::Result<()>) {
    if let Err(err) = result {
        eprintln!("[store] {what} failed: {err}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{normalize_plain, Identity};
    use serde_json::{json, Value};

    fn entry(value: Value) -> LogEntry {
        let Value::Object(map) = value else { panic!("object") };

        normalize_plain(map, "default", &Identity::default())
    }

    fn open(dir: &std::path::Path, fts: FtsMode) -> (Store, JoinHandle<()>) {
        Store::open(StoreConfig {
            path: dir.join("logs.db"),
            fts,
            max_logs: 0,
            ttl_ms: 0,
            cache_size: -8000,
            mmap_size: 0,
            queue_batches: 64,
        })
        .unwrap()
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("abbacchio-rs-{name}-{}", crate::model::next_id()));

        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    async fn wait_indexed(store: &Store) {
        for _ in 0..200 {
            if store.fts_backlog() == 0 {
                return;
            }

            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        panic!("full-text index never caught up");
    }

    #[test]
    fn fts_query_quotes_each_word_as_a_prefix() {
        assert_eq!(build_fts_query("  pay-ment  fail(ed) "), "\"payment\"* AND \"failed\"*");
        assert_eq!(build_fts_query("\"*"), "");
    }

    #[tokio::test]
    async fn stores_counts_pages_and_searches_in_both_fts_modes() {
        for mode in [FtsMode::Sync, FtsMode::Batch, FtsMode::Deferred] {
            let dir = temp_dir("roundtrip");
            let (store, writer) = open(&dir, mode);

            let batch: Vec<LogEntry> = (0..10)
                .map(|i| {
                    entry(json!({
                        "level": if i % 2 == 0 { 30 } else { 50 },
                        "time": 1000 + i,
                        "msg": format!("request {i} finished"),
                        "namespace": if i < 5 { Value::from("http") } else { Value::Null },
                        "channel": "app",
                        "orderId": format!("order{i}"),
                    }))
                })
                .collect();
            let ids: Vec<String> = batch.iter().map(|e| e.id.clone()).collect();

            assert!(store.insert(Arc::new(batch)).await);
            store.flush().await;

            let counts = store.counts(Some("app"));

            assert_eq!(counts.total, 10, "{mode:?}");
            assert_eq!(counts.levels["info"], 5);
            assert_eq!(counts.namespaces["http"], 5);
            assert_eq!(counts.namespaces["(none)"], 5);
            assert_eq!(store.channels(), vec!["app", "default"]);

            let (newest, total) = store.newest(&LogFilter::default(), None, 3).unwrap();

            assert_eq!(total, 10);
            assert_eq!(
                newest.iter().map(|l| l.time).collect::<Vec<_>>(),
                vec![1009, 1008, 1007]
            );

            let errors = LogFilter {
                levels: vec!["error".into()],
                ..LogFilter::default()
            };

            assert_eq!(store.newest(&errors, None, 100).unwrap().1, 5);

            let unnamed = LogFilter {
                namespaces: vec!["(none)".into()],
                ..LogFilter::default()
            };

            assert_eq!(store.newest(&unnamed, None, 100).unwrap().1, 5);

            let after = store.after(&ids[6], &LogFilter::default(), 500).unwrap();

            assert_eq!(after.iter().map(|l| l.time).collect::<Vec<_>>(), vec![1007, 1008, 1009]);

            let (before, has_more) = store.before(&ids[6], &LogFilter::default(), 2).unwrap();

            assert_eq!(before.iter().map(|l| l.time).collect::<Vec<_>>(), vec![1004, 1005]);
            assert!(has_more);

            wait_indexed(&store).await;

            let (found, matches) = store.newest(&LogFilter::default(), Some("order7"), 100).unwrap();

            assert_eq!(matches, 1, "{mode:?}");
            assert_eq!(found[0].msg, "request 7 finished");

            store.clear(Some("app".into())).await;

            assert_eq!(store.counts(None).total, 0);
            assert_eq!(store.newest(&LogFilter::default(), Some("order7"), 100).unwrap().1, 0);

            drop(store);
            writer.join().unwrap();
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[tokio::test]
    async fn ad_hoc_sql_reads_rows_and_cannot_write() {
        let dir = temp_dir("sql");
        let (store, writer) = open(&dir, FtsMode::Batch);

        store
            .insert(Arc::new(vec![entry(json!({ "msg": "hello", "level": 40, "time": 7 }))]))
            .await;
        store.flush().await;

        let result = store
            .execute_sql(&crate::sql::prepare("SELECT msg, level, namespace FROM logs").unwrap())
            .unwrap();

        assert_eq!(
            serde_json::to_value(&result.rows).unwrap(),
            json!([{ "msg": "hello", "level": 40, "namespace": null }])
        );
        assert_eq!(result.columns, vec!["msg", "level", "namespace"]);
        assert_eq!((result.row_count, result.truncated), (1, false));

        let empty = store
            .execute_sql("SELECT msg FROM logs WHERE level = 0 LIMIT 5")
            .unwrap();

        assert!(empty.columns.is_empty());

        // A write hidden behind a CTE passes the keyword checks; the connection refuses it.
        let write = crate::sql::prepare("WITH x AS (SELECT 1) DELETE FROM logs").unwrap();

        assert!(store.execute_sql(&write).is_err());
        assert_eq!(store.counts(None).total, 1);

        drop(store);
        writer.join().unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn persists_metrics_and_spans_and_clears_them_with_their_channel() {
        use crate::telemetry::{parse_metrics, parse_traces};

        let dir = temp_dir("telemetry");
        let (store, writer) = open(&dir, FtsMode::Batch);

        let metrics = parse_metrics(
            serde_json::from_value(json!({ "resourceMetrics": [{ "scopeMetrics": [{ "metrics": [
                { "name": "hits", "sum": { "dataPoints": [{ "timeUnixNano": "9", "asInt": "4" }] } }
            ]}]}]}))
            .unwrap(),
            "app",
        );
        let spans = parse_traces(
            serde_json::from_value(json!({ "resourceSpans": [{ "scopeSpans": [{ "spans": [
                { "traceId": "t", "spanId": "s", "name": "op", "startTimeUnixNano": "1000000", "endTimeUnixNano": "3000000",
                  "status": { "code": 2 } }
            ]}]}]}))
            .unwrap(),
            "app",
        );

        assert!(store.insert_metrics(metrics).await);
        assert!(store.insert_spans(spans).await);
        store.flush().await;

        let count = |table: &str| -> i64 {
            Connection::open(dir.join("logs.db"))
                .unwrap()
                .query_row(
                    &format!("SELECT COUNT(*) FROM {table} WHERE channel = 'app'"),
                    [],
                    |row| row.get(0),
                )
                .unwrap()
        };

        assert_eq!((count("metrics"), count("traces")), (1, 1));

        store.clear(Some("app".into())).await;

        assert_eq!((count("metrics"), count("traces")), (0, 0));

        drop(store);
        writer.join().unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn batch_mode_leaves_the_file_as_the_bun_server_expects_it() {
        let dir = temp_dir("format");
        let (store, writer) = open(&dir, FtsMode::Deferred);

        store
            .insert(Arc::new(vec![entry(json!({ "msg": "written while deferred" }))]))
            .await;
        store.flush().await;
        drop(store);
        writer.join().unwrap();

        let (store, writer) = open(&dir, FtsMode::Batch);

        assert_eq!(store.newest(&LogFilter::default(), Some("deferred"), 10).unwrap().1, 1);

        drop(store);
        writer.join().unwrap();

        let conn = Connection::open(dir.join("logs.db")).unwrap();
        let mut names: Vec<String> = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' OR name = 'logs_fts_state'")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();

        names.sort();

        assert_eq!(names, vec!["logs_fts_delete"]);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn switching_from_deferred_to_sync_indexes_the_leftover_rows() {
        let dir = temp_dir("switch");
        let (store, writer) = open(&dir, FtsMode::Deferred);

        store
            .insert(Arc::new(vec![entry(json!({ "msg": "needle in a haystack" }))]))
            .await;
        store.flush().await;
        drop(store);
        writer.join().unwrap();

        let (store, writer) = open(&dir, FtsMode::Sync);

        assert_eq!(store.newest(&LogFilter::default(), Some("needle"), 10).unwrap().1, 1);

        drop(store);
        writer.join().unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn retention_keeps_the_newest_rows_and_the_tallies_follow() {
        let dir = temp_dir("prune");
        let (store, writer) = open(&dir, FtsMode::Deferred);

        drop(store);
        writer.join().unwrap();

        // Drive a writer by hand so the prune runs on demand instead of on its timer.
        let conn = Connection::open(dir.join("logs.db")).unwrap();
        let (_tx, rx) = mpsc::channel(1);
        let mut writer = Writer {
            conn,
            rx,
            fts: FtsMode::Deferred,
            max_logs: 4,
            ttl_ms: 0,
            tallies: Arc::new(Mutex::new(Tallies::default())),
            written_rowid: Arc::new(AtomicI64::new(0)),
            indexed_rowid: Arc::new(AtomicI64::new(0)),
        };

        let batch: Vec<LogEntry> = (0..10)
            .map(|i| entry(json!({ "time": 1 + i, "msg": format!("row{i}") })))
            .collect();

        writer
            .write(&Pending {
                logs: vec![Arc::new(batch)],
                ..Pending::default()
            })
            .unwrap();
        writer.index_chunk().unwrap();
        writer.prune().unwrap();

        let left: i64 = writer
            .conn
            .query_row("SELECT COUNT(*) FROM logs", [], |row| row.get(0))
            .unwrap();
        let oldest: i64 = writer
            .conn
            .query_row("SELECT MIN(time) FROM logs", [], |row| row.get(0))
            .unwrap();
        let indexed: i64 = writer
            .conn
            .query_row("SELECT COUNT(*) FROM logs_fts WHERE logs_fts MATCH 'row*'", [], |row| {
                row.get(0)
            })
            .unwrap();

        assert_eq!(left, 4);
        assert_eq!(oldest, 7);
        assert_eq!(indexed, 4);
        assert_eq!(writer.tallies.lock().unwrap().0["default"].levels["info"], 4);

        let _ = std::fs::remove_dir_all(dir);
    }
}
