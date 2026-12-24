# Frozen screen

Each finding groups the moments when the interface did not answer for 200 ms or
more, by the action near them:

- **`around <name>: 83% of the times it happened`**: that share of the times the
  action ran, the screen froze. High means the action nearly always hurts.
- **`drawing surface=conversation`**: what was being rendered during the freeze.
- **`a usual earlier period had N pauses`**: compare it with all the groups
  together. If it is similar, the problem is old. Old is not harmless: nobody
  else will report it.
- **No action that stands out**: the app does not record what the user did.
  That is the first thing to add.

With `/api/changes` or the MCP tool `what_changed`, the same finding has kind
`blocked` and carries `action`, `rendering`, `traits`, `p95` and `totalMs`.

**False positives**

- A development build is several times slower than the compiled one, above all
  with React. Say which one was measured, and measure the compiled one before
  promising a gain.
- `by build`: a benchmark, a test run or a slowed-down CPU reports to the same
  channel and can hold most of the pauses. Leave out the builds nobody uses and
  see whether the finding stands.
- One pause of many seconds is usually a suspended computer or a hidden tab.
- `stamps its metrics when it sends them`: up to version 0.3.1 the transports
  gave every metric the time of its batch, so "around" means the same few
  seconds and the time of a single pause is not exact. Look for a second sign
  that does not depend on time, such as the element the person clicked.
- `invoker` and `src` name where the task _started_ (a fetch callback, a
  timer), not what cost the time.

**Confirm**: read the attributes of the pauses. The best evidence is a pause
that names its own event: `invoker` = `DIV.onclick` and the `target` clicked.

```sql
SELECT time_unix_nano / 1000000 AS t, value, attributes FROM metrics
WHERE name = '<pause metric>' AND value >= 200 ORDER BY t DESC LIMIT 20;
```

Then record a performance profile of that one action. Telemetry says _when_ and
_around what_; the profile says which function. Do not name a function or a
second render as the cause without it.

**Usual causes**: mounting everything at once instead of what is visible, a
second synchronous render from a layout effect, a whole list rebuilt because
its data changed identity, parsing a large answer on the main thread, layout
read and written in a loop.

**Verify**: the same action, before and after, with `compare_runs` on the pause
metric. Fewer pauses _and_ a lower p95: a frame metric only records the slow
ones, so fixing the mild ones raises the median.
