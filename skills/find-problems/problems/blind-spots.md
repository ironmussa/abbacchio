# Blind spots

What the other checks cannot see:

- **Errors with no trace**: nobody can tell what led to them.
- **Logs but no spans**: nothing says how long the work takes.
- **Metrics with no unit**: a duration cannot be told from a level, so no check
  judges them.
- Every type that answered `NO DATA`.

**Confirm**: run `inventory.ts` of the `instrument-with-abbacchio` skill in the
app. It lists what each package sends and where the output never arrives.

**Fix**: that same skill. Start with what hides the most: a trace per request
that crosses every process, then a metric of blocked frames in the browser
(`long-animation-frame`), then a metric or a span for each user action, so the
pauses can be tied to what the user did.
