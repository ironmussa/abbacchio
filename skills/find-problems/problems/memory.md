# Memory

Reports a process whose **low point** climbs through the window (first third,
middle, last), by 30% and 50 MB or more. The low point is what remains after
garbage collection; a high peak alone is not a leak.

**False positives**

- A cache that is filling and has a limit. Look at a longer window: it goes flat.
- More work: more tabs, more open threads. Compare with a metric of load.
- Several processes in one series, when the points do not name theirs. The
  check answers `NO DATA` in that case.

**Confirm**: repeat one action 20 times, return to the start, and see whether
the low point returns too.

For a browser, `abbacchio monitor chrome` samples each process, the MCP tool
`monitor_findings` judges them, and `abbacchio monitor heap` says which objects
hold the memory. In Node or Bun take two heap snapshots and compare them.

**Usual causes**: listeners and timers never removed, a map that grows by id
and never deletes, closures that keep a removed DOM node, unbounded buffers.
