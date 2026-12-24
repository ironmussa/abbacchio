# Repeated work

- `same child`: one parent started the same operation 10 times or more. The
  classic N+1.
- `constant`: a route called in 60% or more of the minutes the app was active.
  It may be a poller or a person who works without pause. Only an even interval
  between calls, or the timer in the code, proves a poller.

**False positives**

- A batch job that must visit each item, when each visit is cheap and runs in
  parallel.
- A heartbeat, or a poller with no event that could replace it. Its interval
  can still be wrong.
- The client and the server both count the same call: report it once.

**Confirm**: multiply. Calls per hour × duration, and × size of the answer when
a metric has it. Then check whether the answer changes between calls: a poller
whose answer is always the same is pure cost.

**Usual causes**: a query inside a loop, a component that asks on every render
or mount, two components asking for the same thing, a timer that keeps running
in a hidden tab, clients polling because the server pushes no change.
