---
name: find-problems
description: Look for problems of every type in the telemetry stored in Abbacchio without being told what is wrong - errors, frozen screens and slow clicks, slow operations, N+1 and polling, memory leaks, noisy logs and missing telemetry. Read-only. Use when asked "is anything wrong", "find problems", "why does it feel slow", "it freezes", "check for memory leaks", "is something polling", "review the health of the app", or "why did nobody notice this".
---

# Find problems

Says what is wrong in an app that sends telemetry to Abbacchio, type by type.
It only reads. To fix what it finds, continue with `improve-from-telemetry`.

## 1. Run every check

```bash
bun detect.ts                 # last 24 h: what is always wrong shows here
bun detect.ts 60              # last hour: after a change, or "it is slow now"
bun detect.ts --only slow-screen,memory
bun detect.ts --channel my-app   # one channel; other apps may share the server
bun detect.ts --json          # every finding: the text shows the first six
```

`detect.ts` sits next to this file. Set `ABBACCHIO_URL` when the server is not
on `http://localhost:4000`.

Run them all even when the user names one symptom: "it feels slow" can be a
frozen screen, a slow request or a poller, and the output tells them apart.

## 2. Read the three answers

- `FOUND`: read the guide of that type before you say anything about it. It
  has the false positives and how to confirm.
- `CLEAR`: the data exists and shows nothing over the limits.
- `NO DATA`: **not a pass.** The app does not send what the check needs. Report
  it as unknown, and say which signal is missing.

| Type              | The question it answers                            | Guide                         |
| ----------------- | -------------------------------------------------- | ----------------------------- |
| `errors`          | What fails, new, worse or all the time?            | `problems/errors.md`          |
| `slow-screen`     | When does the interface freeze, and doing what?    | `problems/slow-screen.md`     |
| `slow-operations` | What takes long, or longer than before?            | `problems/slow-operations.md` |
| `repeated-work`   | What is done many times where once would do?       | `problems/repeated-work.md`   |
| `memory`          | Does memory keep growing?                          | `problems/memory.md`          |
| `noisy-logs`      | What buries the useful logs?                       | `problems/noisy-logs.md`      |
| `blind-spots`     | What could go wrong without the telemetry showing? | `problems/blind-spots.md`     |

## 3. Confirm before reporting

What the script prints is a lead. For each one you report:

1. Follow its guide to rule out the false positives.
2. **Check who sent it.** Tests, worktrees and old builds often report to the
   same channel. Group the evidence by `service.version` (an attribute of spans
   and metrics, a key of a log's `data`) and by instance or port. A failure
   that only happens in a temporary instance is not the user's problem.
3. Find the code: search for a fixed part of the message, or for the name of
   the span or the metric.
4. Separate what the data shows from what you infer. "Near" is not "caused by".

When the last day and the last hour disagree, say both: a problem only in the
day may be fixed already, and one only in the hour just began.

## 4. Report

Order by what a person using the app suffers, not by the size of the number: a
screen that freezes on every click comes before a slow background job. A
problem that was always there counts as much as a new one.

For each problem: what happens and how often, the evidence, the likely cause
with how sure you are, and the next step. Then list the types that are clear
and the ones with no data. Do not edit code: ask which ones to fix.
