# Noisy logs

One message is 5% or more of all logs, and at least 500. It hides the rest,
fills the storage and shortens the history that is kept.

**False positives**: a line per request in a server that is being debugged.

**Confirm**: read ten of them in a row. If the tenth says nothing the first did
not, it is noise.

**Usual causes**: a log in a loop, a render or a handler of a frequent event;
a development tool whose console is captured (hot reload messages); a poller
that logs "nothing new".

**Fix**: a counter instead of a line, one line per batch, `debug` level, or not
capturing that source. Never lower the level of a real error to hide it.
