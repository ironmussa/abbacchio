# Benchmarks: Bun server and Rust server

How the two servers compare on log ingestion: throughput, latency, CPU and
memory. `packages/api` is the Bun server; `packages/api-rs` is the experimental
Rust server, which serves the same HTTP API over the same SQLite schema.

Measured on 2026-11-23. The raw numbers of every run are in
[`packages/api-rs/bench/results-2026-11-23.json`](../packages/api-rs/bench/results-2026-11-23.json).

## Summary

- **Peak ingestion:** the Rust server takes about 40% more logs per second than
  the Bun server with search always current, and about 2.3 times as many when
  the search index is allowed to trail a burst.
- **Latency:** at the same moderate load the Rust server answers in about
  2.5 ms and the Bun server in about 17 ms (median).
- **CPU:** the Rust server is not cheaper per log. At equal load it uses 15% to
  25% more CPU time than the Bun server. It reaches a higher peak because it
  spreads the work over two to three cores, where the Bun server has one.
- **Memory:** idle, the Rust server holds 7 MB and the Bun server 38 MB. Under
  moderate load, 89 MB against about 120 MB of the process's own memory.

| At peak, OTLP                     | Bun        | Rust `batch` | Rust `deferred` |
| --------------------------------- | ---------- | ------------ | --------------- |
| Logs per second                   | 83,800     | 117,700      | 195,100         |
| Latency, median / 99th percentile | 37 / 68 ms | 32 / 60 ms   | 23 / 32 ms      |
| CPU cores in use                  | 1.1        | 2.0          | 2.5             |
| Own memory at most                | 123 MB     | 164 MB       | 169 MB          |

## What was measured

Three servers, each with the same settings:

- **Bun**: `packages/api`, on Bun 1.4.6.
- **Rust `batch`**: `packages/api-rs` in its default mode. Each transaction adds
  its rows to the full-text index, so search is always current. The Bun server
  works the same way.
- **Rust `deferred`**: the same binary with `FTS_MODE=deferred`. Rows reach the
  full-text index while the ingest queue is empty, so during a burst search
  trails behind.

Five scenarios:

| Scenario        | Load                                                           |
| --------------- | -------------------------------------------------------------- |
| Idle            | No requests for 10 s, after 3 s of start-up                    |
| Fixed, 20,000/s | 200 requests per second of 100 OTLP logs each, for 15 s        |
| Fixed, 50,000/s | 500 requests per second of 100 OTLP logs each, for 15 s        |
| Peak, OTLP      | 32 connections sending 100-log `POST /v1/logs` flat out, 10 s  |
| Peak, plain     | 32 connections sending 100-log `POST /api/logs` flat out, 10 s |

Every load run starts a fresh server process on an empty database and is
repeated five times; the tables show the median. The servers take turns within
a scenario.

### Machine and settings

- AMD Ryzen AI 9 365 (10 cores, 20 threads), 30 GB RAM, Linux 7.0, database on
  ext4 on NVMe. A laptop on mains power with the `powersave` governor.
- `MAX_LOGS_PER_CHANNEL=5000`, `SQLITE_MAX_LOGS=100000`, `SQLITE_TTL_MS=0`,
  `ENABLE_RATE_LIMIT=false`, no API key. Everything else at its default, which
  includes a 64 MB SQLite cache and 256 MB of memory-mapped I/O.
- The load generator (`loadgen`, in `packages/api-rs`) runs on the same machine.

### How each number is taken

- **Logs per second** is the rows stored divided by the time from the first
  request until the server has written everything it accepted. A server cannot
  score by queueing what it has not stored.
- **Latency** is what the load generator sees per request.
- **CPU cores in use** is the server's CPU time during the load divided by the
  duration: 1.0 is one core fully busy.
- **CPU seconds per million logs** is the server's CPU time, from the first
  request until it goes quiet, per million logs stored. For `deferred` this
  includes indexing the backlog after the load ends.
- **Own memory** is the highest anonymous memory (`RssAnon`) seen, sampled five
  times a second: the heap and stacks of the process.
- **Peak RSS** adds the pages of the database file the process has mapped. The
  kernel can take those back at any time, so it overstates what the server needs.

## Results

### Idle

|            | Bun   | Rust (either mode) |
| ---------- | ----- | ------------------ |
| CPU        | 0.4%  | 0.0%               |
| Own memory | 11 MB | 1 MB               |
| RSS        | 38 MB | 7 MB               |

### The same load on each server

At a fixed load all three servers store every log, so this is the fair
comparison of what each one spends.

**20,000 logs per second**

|                                   | Bun          | Rust `batch` | Rust `deferred` |
| --------------------------------- | ------------ | ------------ | --------------- |
| Latency, median / 99th percentile | 16.7 / 47 ms | 2.6 / 4.4 ms | 2.6 / 4.8 ms    |
| CPU cores in use                  | 0.31         | 0.36         | 0.36            |
| CPU seconds per million logs      | 15.4         | 17.9         | 17.9            |
| Own memory at most                | 116 MB       | 89 MB        | 89 MB           |
| Peak RSS                          | 158 MB       | 103 MB       | 163 MB          |

**50,000 logs per second**

|                                   | Bun          | Rust `batch` | Rust `deferred` |
| --------------------------------- | ------------ | ------------ | --------------- |
| Latency, median / 99th percentile | 16.7 / 53 ms | 2.4 / 4.4 ms | 2.3 / 4.3 ms    |
| CPU cores in use                  | 0.66         | 0.83         | 0.83            |
| CPU seconds per million logs      | 13.3         | 16.6         | 16.6            |
| Own memory at most                | 122 MB       | 89 MB        | 89 MB           |
| Peak RSS                          | 232 MB       | 151 MB       | 270 MB          |

### Peak throughput

**OTLP (`POST /v1/logs`)**

|                                   | Bun             | Rust `batch`      | Rust `deferred`   |
| --------------------------------- | --------------- | ----------------- | ----------------- |
| Logs per second, median           | 83,800          | 117,700           | 195,100           |
| Logs per second, range of 5 runs  | 77,600 – 90,500 | 113,000 – 126,300 | 176,400 – 197,000 |
| Latency, median / 99th percentile | 37 / 68 ms      | 32 / 60 ms        | 23 / 32 ms        |
| CPU cores in use                  | 1.08            | 1.97              | 2.53              |
| CPU seconds per million logs      | 13.0            | 15.8              | 16.3              |
| Own memory at most                | 123 MB          | 164 MB            | 169 MB            |
| Peak RSS                          | 239 MB          | 232 MB            | 430 MB            |

**Plain (`POST /api/logs`)**

|                                   | Bun             | Rust `batch`     | Rust `deferred`   |
| --------------------------------- | --------------- | ---------------- | ----------------- |
| Logs per second, median           | 80,200          | 108,500          | 172,500           |
| Logs per second, range of 5 runs  | 78,400 – 88,000 | 94,700 – 118,100 | 164,000 – 178,900 |
| Latency, median / 99th percentile | 38 / 73 ms      | 34 / 69 ms       | 25 / 41 ms        |
| CPU cores in use                  | 1.06            | 2.30             | 3.01              |
| CPU seconds per million logs      | 13.2            | 20.4             | 22.1              |
| Own memory at most                | 124 MB          | 155 MB           | 160 MB            |
| Peak RSS                          | 234 MB          | 223 MB           | 422 MB            |

No request failed in any run.

## Reading the results

**SQLite sets the pace, not the language.** Both servers spend most of their
CPU inside SQLite, writing rows and the full-text index. That is why the CPU
time per log is close, and why the Rust server with the Bun server's original
schema was only 10% faster. The large gain on both sides came from two changes
to how SQLite is used, which both servers now share: indexing for search once
per transaction instead of once per row, and ids that grow with time. Before
them the Bun server peaked near 40,000 logs per second.

**The Rust server goes further because it uses more cores.** The Bun server
parses requests and writes to SQLite on one thread, so it tops out when that
core is full (1.1 cores at peak). The Rust server parses on several threads and
writes on another, which takes it to 2.0 cores and about 40% more logs. With
the index deferred, the writer thread only inserts during the burst, and the
peak more than doubles.

**That coordination costs CPU.** At equal load the Rust server uses 15% to 25%
more CPU time per log. Handing batches between threads is not free, and the
work it shares with the Bun server is the same SQLite work.

**Latency is the clearest difference.** The Rust server answers as soon as a
batch is queued for the writer: 2.5 ms at 50,000 logs per second. The Bun
server answers in 17 ms at the same load, which fits its design: the request
shares a thread with the writes, so it waits behind whichever write is running.

**Memory.** The Rust server starts at 7 MB and the Bun server at 38 MB, most of
it the JavaScript runtime. Under moderate load the Rust server's own memory
stays at 89 MB; at peak it rises to about 165 MB, because batches wait in its
queue while the writer catches up. The Bun server stays near 120 MB throughout.
In both, the 64 MB SQLite cache is the largest part.

**Peak RSS is higher in `deferred` mode** because it stores more rows in the
same time, the database file grows larger (880 MB against 550 MB), and more of
it is mapped.

## Which one to use

- Below roughly 80,000 logs per second, the Bun server keeps up, uses the least
  CPU, and is the one the project ships.
- The Rust server fits when bursts go beyond that, when ingestion latency
  matters to the producers, or when a single binary with no runtime and a 7 MB
  idle footprint is worth having.
- `deferred` buys the highest peak at the price of search trailing behind
  during the burst. It caught up at about 260,000 rows per second once a burst
  ended.

## Limits of this measurement

- **One machine, and a laptop in use.** Other processes were running. A run was
  thrown away and repeated when other processes used more than two cores during
  it; 44 runs were discarded that way. The runs that were kept still shared the
  machine with up to 1.8 cores of other work, so on a quiet machine the peaks
  are somewhat higher: about 93,000 for the Bun server and 126,000 for
  Rust `batch` in separate runs.
- **The load generator shares the machine** and competes with the servers for
  cores. This weighs more on the Rust server, which can use them.
- **Short runs.** Ten to fifteen seconds does not reach the retention pruning,
  which runs every 30 s, or long-term memory behaviour.
- **One payload.** Every log has a short message and five attributes. Larger
  logs move the cost further towards SQLite and the full-text index.
- **Only log ingestion.** Queries, the SSE stream, metrics and traces were not
  measured.

## Reproducing it

```bash
# The repository sits on NTFS; build on a Linux filesystem.
export CARGO_TARGET_DIR=~/.cache/abbacchio-api-rs-target

(cd packages/api-rs && cargo build --release)
python3 packages/api-rs/bench/bench.py --reps 5 --out bench-results.json
```

The script needs Linux, because it reads CPU and memory from `/proc`, and `bun`
on the `PATH`. It takes 25 to 40 minutes, depending on how many runs it has to
repeat. To drive a single server by hand:

```bash
cargo run --release --bin loadgen -- --url http://localhost:4000 --endpoint otlp
cargo run --release --bin loadgen -- --url http://localhost:4000 --endpoint otlp --rate 200
```

Start the server with `ENABLE_RATE_LIMIT=false`, or the default limit of 1,000
requests per minute stops the run.
