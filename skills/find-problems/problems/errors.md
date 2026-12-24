# Errors

Marks: `new-error` (never in the last 7 days), `more-errors` (at least twice
its busiest period), `span-failing` (its failure rate rose), `repeated` (5 or
more, whatever its history).

**False positives**

- `by build: no version 8/965, 936e8561 561/561`: one instance fails and the
  others do not. Find out what that instance is before you call it a bug.
- One failure logged by several layers (the error, the error boundary, the
  framework) is one problem. Group those of the same second and trace.
- In development, a half-saved file gives errors that last seconds
  (`X is not defined`, "Hooks conditionally") and never return. Check that it
  still happens with the current code: look at the time of the last one.
- An expected refusal (a 401 before login, a cancelled request) logged as an
  error is a logging problem.

**Confirm**

```sql
SELECT channel, time, trace_id, msg, data FROM logs
WHERE level >= 50 AND msg LIKE '%<stable part>%' ORDER BY time DESC LIMIT 5;
```

With a `trace_id`, read everything of that trace, in every channel. With none,
read the 5 seconds before in all channels.

A generic message ("API request failed") can hide several problems: group it by
the status and the path in `data`.

**Usual causes**: input nobody validated, a dependency that is down, a race at
startup, a retry loop with a permanent failure (a steady rate).
