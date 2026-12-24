# Slow operations

Marks: `span-slower` and `metric-slower` (against the last 7 days), `over 1 s`
(5% or more of its runs take a second, whatever the history).

**False positives**

- Work that is long by nature: an agent run, a test suite, a build, an open
  stream. Ask whether a person waits for it.
- Another mix of inputs. Compare the attributes of slow and fast runs before
  you blame the code.
- The parent of a slow child. Report the deepest slow span.

**Confirm**

```sql
SELECT trace_id, duration_ms, attributes FROM traces
WHERE name = '<span>' ORDER BY duration_ms DESC LIMIT 5;

SELECT name, duration_ms, start_time_ms, parent_span_id FROM traces
WHERE trace_id = '<id>' ORDER BY start_time_ms;
```

A gap between children is work nobody measures. High p95 with a low median
points to waiting (a lock, a queue, a cold cache); a high median, to the
operation itself.

**Usual causes**: a query with no index, calls in sequence that could be
parallel, a network call with no cache, a queue in front of the work.
