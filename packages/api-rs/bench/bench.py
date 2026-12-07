#!/usr/bin/env python3
"""Benchmark the Bun and Rust servers: throughput, latency, CPU and memory.

    python3 packages/api-rs/bench/bench.py [--reps 3] [--out results.json]

Needs the release binaries (`cargo build --release` in packages/api-rs, with
CARGO_TARGET_DIR pointing at a Linux filesystem) and Linux (/proc).
Each run gets a fresh server process and a fresh database. The servers take
turns within a scenario, so whatever else the machine is doing falls on all of
them alike. A run during which other processes used more than MAX_OTHER_CORES
is thrown away and repeated: on a busy machine those runs measure the machine.
"""

import argparse
import json
import os
import re
import shutil
import statistics
import subprocess
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
TARGET = Path(os.environ.get("CARGO_TARGET_DIR", REPO / "packages/api-rs/target")) / "release"
TICKS = os.sysconf("SC_CLK_TCK")
PORT = 4190

# The same settings for every server; the environment wins over packages/api/.env.
SETTINGS = {
    "PORT": str(PORT),
    "NODE_ENV": "development",
    "ENABLE_RATE_LIMIT": "false",
    "MAX_LOGS_PER_CHANNEL": "5000",
    "SQLITE_MAX_LOGS": "100000",
    "SQLITE_TTL_MS": "0",
    "SQLITE_EPHEMERAL": "false",
    "API_KEY": "",
}

SERVERS = {
    "bun": (["bun", "src/server.ts"], {}),
    "rust-batch": ([str(TARGET / "abbacchio-ingest")], {"FTS_MODE": "batch"}),
    "rust-deferred": ([str(TARGET / "abbacchio-ingest")], {"FTS_MODE": "deferred"}),
}

# Cores other processes may use during a run before it is repeated, and how often to retry.
MAX_OTHER_CORES = 2.0
MAX_ATTEMPTS = 10

# name, endpoint, requests per second (None = flat out), seconds
SCENARIOS = [
    ("fixed-20k", "otlp", 200, 15),
    ("fixed-50k", "otlp", 500, 15),
    ("max-otlp", "otlp", None, 10),
    ("max-plain", "plain", None, 10),
]


def cpu_seconds(pid):
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return (int(fields[11]) + int(fields[12])) / TICKS  # utime + stime


def machine_busy_seconds():
    """CPU time of every process on the machine: everything in /proc/stat but idle and iowait."""
    fields = [int(value) for value in Path("/proc/stat").read_text().splitlines()[0].split()[1:]]
    return (sum(fields[:8]) - fields[3] - fields[4]) / TICKS


def memory_mb(pid):
    status = Path(f"/proc/{pid}/status").read_text()
    read = lambda key: int(re.search(rf"{key}:\s+(\d+) kB", status).group(1)) / 1024
    return {"rss": read("VmRSS"), "anon": read("RssAnon"), "peak_rss": read("VmHWM")}


class Sampler(threading.Thread):
    """Tracks the highest memory readings of a process."""

    def __init__(self, pid):
        super().__init__(daemon=True)
        self.pid, self.peak_anon, self.peak_rss, self.running = pid, 0.0, 0.0, True

    def run(self):
        while self.running:
            try:
                memory = memory_mb(self.pid)
            except (FileNotFoundError, AttributeError):
                return
            self.peak_anon = max(self.peak_anon, memory["anon"])
            self.peak_rss = max(self.peak_rss, memory["rss"])
            time.sleep(0.2)


def get(path):
    with urllib.request.urlopen(f"http://localhost:{PORT}{path}", timeout=120) as response:
        return json.load(response)


def start(server, workdir):
    command, extra = SERVERS[server]
    env = {**os.environ, **SETTINGS, **extra, "SQLITE_PATH": str(Path(workdir) / "bench.db")}
    process = subprocess.Popen(
        command, cwd=REPO / "packages/api", env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )

    for _ in range(100):
        try:
            get("/health")
            return process
        except OSError:
            time.sleep(0.1)

    process.kill()
    raise RuntimeError(f"{server} did not start")


def stop(process):
    process.terminate()
    try:
        process.wait(timeout=15)
    except subprocess.TimeoutExpired:
        process.kill()


def settle(pid):
    """Wait until the process stops working (deferred indexing, flushes); return seconds waited."""
    started = time.monotonic()
    last = cpu_seconds(pid)

    while time.monotonic() - started < 60:
        time.sleep(0.5)
        now = cpu_seconds(pid)
        if now - last < 0.01:
            break
        last = now

    return time.monotonic() - started


def quiesce():
    """Let the disk finish with the previous scenario, whose writes otherwise slow the next one down."""
    os.sync()
    time.sleep(4)


def run_idle(server):
    with tempfile.TemporaryDirectory(prefix="abbacchio-bench-") as workdir:
        process = start(server, workdir)
        try:
            time.sleep(3)
            before = cpu_seconds(process.pid)
            time.sleep(10)
            memory = memory_mb(process.pid)
            return {
                "cpu_percent": (cpu_seconds(process.pid) - before) / 10 * 100,
                "rss_mb": memory["rss"],
                "anon_mb": memory["anon"],
            }
        finally:
            stop(process)


def run_load(server, endpoint, rate, seconds):
    quiesce()

    with tempfile.TemporaryDirectory(prefix="abbacchio-bench-") as workdir:
        process = start(server, workdir)
        try:
            time.sleep(1)
            sampler = Sampler(process.pid)
            sampler.start()
            cpu_before = cpu_seconds(process.pid)
            machine_before = machine_busy_seconds()
            started = time.monotonic()

            command = [str(TARGET / "loadgen"), "--url", f"http://localhost:{PORT}", "--endpoint", endpoint]
            command += ["--duration", str(seconds), "--connections", "32", "--batch", "100"]
            if rate:
                command += ["--rate", str(rate)]
            usage_before = os.times()
            output = subprocess.run(command, capture_output=True, text=True, check=True).stdout
            usage = os.times()
            loadgen_cpu = usage.children_user + usage.children_system - usage_before.children_user - usage_before.children_system

            cpu_load = cpu_seconds(process.pid) - cpu_before
            load_wall = time.monotonic() - started
            machine_load = machine_busy_seconds() - machine_before
            stored = get("/api/logs/counts")["total"]  # waits for the write queue
            drained_wall = time.monotonic() - started
            settle(process.pid)
            cpu_total = cpu_seconds(process.pid) - cpu_before
            sampler.running = False
            memory = memory_mb(process.pid)

            number = lambda pattern: float(re.search(pattern, output).group(1))
            return {
                "stored": stored,
                "failed": int(number(r"requests failed:\s+(\d+)")),
                "logs_per_second": stored / drained_wall,
                "p50_ms": number(r"p50=([\d.]+)"),
                "p99_ms": number(r"p99=([\d.]+)"),
                "cpu_cores_during_load": cpu_load / load_wall,
                # What everything except the server and the load generator used meanwhile.
                "other_cores_during_load": max(0.0, machine_load - cpu_load - loadgen_cpu) / load_wall,
                "cpu_seconds_total": cpu_total,
                "cpu_seconds_per_million_logs": cpu_total / stored * 1e6,
                "peak_rss_mb": max(sampler.peak_rss, memory["peak_rss"]),
                "peak_anon_mb": sampler.peak_anon,
                "db_mb": sum(f.stat().st_size for f in Path(workdir).glob("bench.db*")) / 1e6,
            }
        finally:
            stop(process)


def run_undisturbed(server, name, endpoint, rate, seconds):
    """Run until one run is not disturbed; return it and how many were thrown away."""
    discarded = 0

    while True:
        run = run_load(server, endpoint, rate, seconds)
        quiet = run["other_cores_during_load"] <= MAX_OTHER_CORES
        print(server, name, "ok" if quiet else "DISCARDED", {k: round(v, 1) for k, v in run.items()}, flush=True)

        if quiet or discarded + 1 >= MAX_ATTEMPTS:
            return {**run, "discarded_before": discarded}

        discarded += 1
        time.sleep(10)


def median(runs):
    return {key: statistics.median(run[key] for run in runs) for key in runs[0]}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--reps", type=int, default=5)
    parser.add_argument("--out", default="bench-results.json")
    args = parser.parse_args()

    if not shutil.which("bun") or not (TARGET / "loadgen").exists():
        raise SystemExit(f"need bun on PATH and release binaries in {TARGET}")

    results = {server: {} for server in SERVERS}

    for server in SERVERS:
        results[server]["idle"] = run_idle(server)
        print(server, "idle", results[server]["idle"], flush=True)

    for name, endpoint, rate, seconds in SCENARIOS:
        runs = {server: [] for server in SERVERS}

        for _ in range(args.reps):
            for server in SERVERS:
                runs[server].append(run_undisturbed(server, name, endpoint, rate, seconds))

        for server in SERVERS:
            results[server][name] = {**median(runs[server]), "runs": runs[server]}

    Path(args.out).write_text(json.dumps(results, indent=2))
    print("wrote", args.out)


if __name__ == "__main__":
    main()
