# Browser monitor

`abbacchio monitor chrome` watches a running browser from outside the page and
stores what it reads in Abbacchio as metrics. Nothing is installed in the
application: the monitor is a separate process, and it keeps sampling while the
application reloads, hangs or crashes.

Use it when a tab's memory or CPU misbehaves and the page's own counters look
normal. A page can measure only its JavaScript heap. The memory a browser holds
for rendering, workers and WebAssembly belongs to the tab's process, and only
the operating system reports it.

## With the server

A server started in development (`bun run dev`, or any start with `NODE_ENV`
unset or `development`) runs the monitor itself. There is nothing else to
start: the samples appear in the `chrome-monitor` channel while the server is
up, and the startup banner says so.

| Variable                  | Meaning                                                                             | Default                          |
| ------------------------- | ----------------------------------------------------------------------------------- | -------------------------------- |
| `MONITOR_CHROME`          | `true` / `false` force the monitor on or off                                        | on in development, off otherwise |
| `MONITOR_CHROME_INTERVAL` | Seconds between samples                                                             | `30`                             |
| `MONITOR_CHROME_PROCESS`  | Browser executable without extension                                                | `chrome`                         |
| `MONITOR_CHROME_CDP_PORT` | The browser's debugging port, for per-tab counters                                  | none                             |
| `MONITOR_CHROME_PROFILE`  | `true` reads long frames and takes a CPU profile of them (needs the debugging port) | off                              |
| `MONITOR_CHROME_CHANNEL`  | Channel of the samples                                                              | `chrome-monitor`                 |

The monitor stays off in production, under `abbacchio sandbox` and under
`abbacchio bench`: there the machine's browser is not what is being studied.
Set `MONITOR_CHROME=true` to sample it anyway.

A source that fails is written to the server's log once, and again only when
the problem changes.

## As its own process

To sample into a server that does not run the monitor (a remote one, or one in
production), or with different options, run it yourself. With an Abbacchio
server running:

```bash
abbacchio monitor chrome
```

It samples every 30 seconds until you stop it (Ctrl+C), and prints one line per
sample:

```
2026-12-06T07:12:18.335Z  processes=24 tabs=0 points=48
```

| Option             | Meaning                                                               | Default                                     |
| ------------------ | --------------------------------------------------------------------- | ------------------------------------------- |
| `--url <url>`      | The Abbacchio server to write to                                      | `$ABBACCHIO_URL` or `http://localhost:4000` |
| `--channel <name>` | Channel of the samples                                                | `chrome-monitor`                            |
| `--interval <s>`   | Seconds between samples                                               | `30`                                        |
| `--process <name>` | Browser executable without extension (`chrome`, `msedge`, `chromium`) | `chrome`                                    |
| `--cdp-port <n>`   | The browser's debugging port, for per-tab counters                    | none                                        |
| `--no-animations`  | Do not count running animations                                       | counted                                     |
| `--profile`        | Read long frames and take a CPU profile of them. Needs `--cdp-port`   | off                                         |
| `-q`, `--quiet`    | Print only the samples that had a problem                             |                                             |

Set `ABBACCHIO_API_KEY` when the server requires a key.

A source that fails (the browser is closed, the server is restarting) is
reported on that sample's line and tried again on the next one. The monitor
does not stop.

## What it samples

### Process memory (always)

Read from the operating system, for every process of the browser:

| Metric                             | Meaning                               |
| ---------------------------------- | ------------------------------------- |
| `chrome.process.private_bytes`     | Memory committed to the process alone |
| `chrome.process.working_set_bytes` | Memory the process holds in RAM       |

Attributes: `pid`, and `kind` (`browser`, `renderer`, `gpu`, `utility`, `other`).
A tab's memory is in its `renderer` process; its canvases and layers are in the
`gpu` process.

On Windows the values come from `Win32_Process`. On Linux and macOS both
metrics carry the resident set size from `ps`.

### Tab counters (with `--cdp-port`)

Read over the Chrome DevTools Protocol, for every open tab:

| Metric                                 | Meaning                                                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `chrome.page.js_heap_used_bytes`       | Live JavaScript heap                                                                                                                |
| `chrome.page.js_heap_total_bytes`      | Heap allocated by the runtime                                                                                                       |
| `chrome.page.dom_nodes`                | DOM nodes, attached or not                                                                                                          |
| `chrome.page.event_listeners`          | Registered event listeners                                                                                                          |
| `chrome.page.running_animations`       | Animations in the `running` state                                                                                                   |
| `chrome.page.animations_out_of_view`   | The running animations whose element is outside the window                                                                          |
| `chrome.page.animations_by_name`       | Running animations per name, for the 6 most frequent names. Extra attributes: `animation`, and `where` (`in-view` or `out-of-view`) |
| `chrome.page.main_thread_busy_ratio`   | Share of the time the main thread spent working (0.3 = 30%)                                                                         |
| `chrome.page.script_ratio`             | Share spent running JavaScript                                                                                                      |
| `chrome.page.layout_ratio`             | Share spent in layout                                                                                                               |
| `chrome.page.style_recalc_ratio`       | Share spent recalculating styles                                                                                                    |
| `chrome.page.layouts_per_second`       | Layouts per second                                                                                                                  |
| `chrome.page.style_recalcs_per_second` | Style recalculations per second                                                                                                     |

Attributes: `target` (the tab's id) and `page` (the tab's address without its
query string or fragment).

The ratios and rates need two samples of a tab, so a tab's first sample carries
only the counts.

The browser must be started with a debugging port:

```bash
chrome --remote-debugging-port=9222 --user-data-dir=/path/to/a/profile
```

Chrome ignores the port on its default profile, so `--user-data-dir` is
required. Anything on the machine that can reach the port controls that
browser. Use a profile kept for development, not the one with your accounts.

Without `--cdp-port` the monitor cannot tell which tab a process belongs to. Find
the tab in the browser's own task manager by its process id.

Counting animations evaluates one expression in each tab
(`document.getAnimations()`). It names an animation by its keyframes, or by the
property of a transition, and looks at where the elements of at most 300
animations are. `--no-animations` turns that off; without `--profile`,
everything else is read without running code in the page.

### Long frames and their CPU profile (with `--profile`)

A busy ratio says how much a tab worked in a sample. It does not say that the
tab stopped answering for a second, or which code did it. With `--profile` the
monitor reads both:

| Metric                             | Meaning                                                                                      |
| ---------------------------------- | -------------------------------------------------------------------------------------------- |
| `chrome.page.longest_frame_ms`     | The longest frame since the last sample that blocked the main thread                         |
| `chrome.page.long_frames`          | How many frames blocked it since the last sample                                             |
| `chrome.profile.block_ms`          | The longest stretch without a pause in the CPU profile read for that frame                   |
| `chrome.profile.block_function_ms` | Time of one function in that stretch. Extra attributes: `role`, `function`, `source`, `line` |

A function with the role `work` is where the time went (its own time, without
what it called). One with the role `caller` is a function of the page's own
source that was on the stack, counted for the whole time it was there: it says
which code of yours asked for the work when the time itself is in a library or
in the browser. `(program)` is the browser's own work (style, layout, paint)
and `(garbage collector)` is a collection.

How it works, and what follows from it:

- The page reports its long frames to an observer the monitor installs
  (`long-animation-frame`). **A hidden or covered window reports none**, so a
  tab in the background reads 0.
- The CPU profiler stays on in every tab and is read only after a frame of
  200 ms or more. The profile covers the time since the last read, so the
  stretch it finds can be longer than the frame, and it can be another stretch
  when the sample had several.
- **Starting the profiler freezes the tab**: about half a second on a large
  page in development, several seconds the first time. That happens when the
  monitor first sees a tab, after each profile it reads, and every 10 minutes
  in a tab that never blocks. The monitor leaves those frames out of its count.
- A tab's first long frame (a page load, usually) can come before its profiler
  runs. It is stored without functions.
- Function names are the ones the browser runs: a production build shows
  minified names.

## Ask what is wrong

```bash
abbacchio monitor check
```

```
1 finding(s) in 5280 samples of the last 30 minutes:
  [memory-spike] renderer pid 15184 moved between 1,558 MB and 2,722 MB in the window.
```

| Option               | Meaning                                             | Default |
| -------------------- | --------------------------------------------------- | ------- |
| `--window <min>`     | Minutes of samples to read                          | `30`    |
| `--json`             | Print the findings as JSON, with their detail lines |         |
| `--url`, `--channel` | As for `monitor chrome`                             |         |

Exit codes: `0` nothing found, `1` findings, `2` the server did not answer,
`3` no samples in the window. The last one means no monitor is writing, which
is not the same as nothing being wrong.

For the same reason, when nothing is found the command says what the samples
did not cover: no tab was sampled (the monitor has no debugging port), or no
long frame was read (it runs without `--profile`).

A finding can carry detail lines, printed under it:

```
  [main-thread-blocked] A frame of https://localhost:5173/ blocked its main thread for 900 ms in the reading of 2026-12-07T03:25:33.000Z.
      work: renderRow (/src/Row.tsx:12) 540 ms
      under: load (/src/lib/avatar-cache.ts:40) 880 ms
```

### The rules

| Rule                  | Reported when                                                                           | Default limit  |
| --------------------- | --------------------------------------------------------------------------------------- | -------------- |
| `memory-high`         | The last sample of a renderer or GPU process is above the limit                         | 2,048 MB       |
| `memory-spike`        | A process's memory moved by more than the limit inside the window                       | 800 MB         |
| `memory-floor-rising` | The lowest value of the last third of the window is above the lowest of the first third | 200 MB and 20% |
| `main-thread-busy`    | The median of a tab's main-thread share is above the limit                              | 0.25           |
| `main-thread-blocked` | A frame blocked a tab's main thread for longer than the limit (needs `--profile`)       | 500 ms         |

`memory-floor-rising` and `main-thread-busy` need at least 6 samples of a
series. `memory-floor-rising` compares low points because a rise between two
samples is often garbage that has not been collected yet; a low point that
climbs is growth.

`main-thread-busy` uses the median so that one burst of work is not reported.
A tab that is busy while nobody uses it is the usual finding: an animation, a
timer or a render loop that never stops. When animations were counted, the
finding says how many run and how many of them are out of view, and lists them
by name. An animation out of view still makes the browser draw frames. When
JavaScript is under a third of the busy time, the finding says so: the rest is
the browser drawing, which points at the animations and not at the page's code.

`main-thread-blocked` reports the longest frame of the window with the
functions of its profile. When that frame has no profile, the lines describe
the longest frame that has one, and say which.

## Heap snapshot

The samples say how much memory a tab uses. A heap snapshot says what fills it.

```bash
abbacchio monitor heap --cdp-port 9222 --page localhost:5173
```

```
Heap of https://localhost:5173/grid

   713.9 MB  in 9,703,375 nodes
   207.6 MB  of it is the text of loaded scripts
    77.7 MB  in 57 array buffers (largest 77.6 MB)
   215.3 MB  in 769 strings over 20 KB (script text included)
        133  detached DOM nodes

By type
   435.9 MB   2992041  native
   ...
```

The command asks the tab for the snapshot, reads it, prints the summary and
stores the summary's numbers. The snapshot file is deleted afterwards.

| Option               | Meaning                                                            | Default |
| -------------------- | ------------------------------------------------------------------ | ------- |
| `--cdp-port <n>`     | The browser's `--remote-debugging-port`                            |         |
| `--page <text>`      | Part of the tab's address. Required when more than one tab is open |         |
| `--file <path>`      | Summarize a `.heapsnapshot` file instead of taking one             |         |
| `--keep <path>`      | Keep the snapshot file at this path                                | deleted |
| `--no-store`         | Print the summary without storing its numbers                      |         |
| `--json`             | Print the summary as JSON                                          |         |
| `--url`, `--channel` | As for `monitor chrome`                                            |         |

Give either `--cdp-port` or `--file`. Exit codes: `0` done, `2` the snapshot
could not be taken or read.

- **The tab freezes** while Chrome builds the snapshot: seconds for a small
  page, minutes for a heap near 1 GB. The command waits up to 10 minutes.
- **The file is about as large as the heap** and holds the page's data (every
  string in memory). That is why it is deleted unless you pass `--keep`.
- **A browser without a debugging port** (your everyday Chrome) cannot be asked.
  Save the snapshot there by hand (DevTools > Memory > Heap snapshot > Save) and
  pass it with `--file`. The command never deletes a file given with `--file`.

### What the summary says

| Line                              | Meaning                                                                                                                                                |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Total                             | Bytes of every node in the snapshot                                                                                                                    |
| Text of loaded scripts            | Script source kept in memory. A development server sends each module with an inline source map, so this is large there and small in a production build |
| Array buffers                     | Binary buffers, with the largest one                                                                                                                   |
| Strings over 20 KB                | Large texts the page holds. A loaded script is one of them, so subtract the line above to get the page's own data                                      |
| Detached DOM nodes                | Elements removed from the document that JavaScript still references                                                                                    |
| By type                           | V8's node types (`native`, `object`, `string`, `code`, ...)                                                                                            |
| Strings stored outside the heap   | By what they hold: `script source`, `source map`, `json`, `markup`, `data url`, `other text`                                                           |
| Largest groups                    | The 25 largest groups by constructor or internal name                                                                                                  |
| Large strings held more than once | The same large text in several copies, with its first 100 characters                                                                                   |

### What is stored

Numbers only, in the monitor's channel, with the tab's address as `page` (for
`--file`, the file's name). The text of strings is printed and never stored.

| Metric                              | Attributes     |
| ----------------------------------- | -------------- |
| `chrome.heap.total_bytes`           | `page`         |
| `chrome.heap.nodes`                 | `page`         |
| `chrome.heap.detached_nodes`        | `page`         |
| `chrome.heap.array_buffer_bytes`    | `page`         |
| `chrome.heap.large_string_bytes`    | `page`         |
| `chrome.heap.type_bytes`            | `page`, `type` |
| `chrome.heap.external_string_bytes` | `page`, `kind` |

Compare two captures of the same page:

```sql
SELECT datetime(time_unix_nano / 1000000000, 'unixepoch') AS at,
       json_extract(attributes, '$.type') AS type,
       ROUND(value / 1048576.0, 1) AS mb
FROM metrics
WHERE channel = 'chrome-monitor'
  AND name = 'chrome.heap.type_bytes'
  AND json_extract(attributes, '$.page') = 'https://localhost:5173/grid'
ORDER BY time_unix_nano, mb DESC;
```

## From the API and MCP

`GET /api/monitor/findings` returns the same findings. See the [API reference](api.md).

The MCP server has a `monitor_findings` tool, so an agent can ask whether the
browser is misbehaving. See [Claude Code](claude-code.md).

## Study the samples later

The samples are ordinary metrics in the `chrome-monitor` channel. With the SQL
endpoint enabled:

```sql
-- The largest processes of the last hour
SELECT json_extract(attributes, '$.kind') AS kind,
       json_extract(attributes, '$.pid') AS pid,
       ROUND(MIN(value) / 1048576) AS low_mb,
       ROUND(MAX(value) / 1048576) AS high_mb
FROM metrics
WHERE channel = 'chrome-monitor'
  AND name = 'chrome.process.private_bytes'
  AND time_unix_nano >= (strftime('%s', 'now') - 3600) * 1000000000
GROUP BY kind, pid
ORDER BY high_mb DESC
LIMIT 10;
```

```sql
-- One process over time
SELECT datetime(time_unix_nano / 1000000000, 'unixepoch') AS at,
       ROUND(value / 1048576) AS mb
FROM metrics
WHERE channel = 'chrome-monitor'
  AND name = 'chrome.process.private_bytes'
  AND json_extract(attributes, '$.pid') = 15184
ORDER BY time_unix_nano;
```

Samples follow the server's retention settings like any other metric. At the
default interval a browser with 25 processes writes about 6,000 data points an
hour.
