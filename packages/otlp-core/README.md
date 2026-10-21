# @abbacchio/otlp-core

Shared internals of the [Abbacchio](https://github.com/mood-agency/abbacchio) transports. You do not need to install it yourself: [`@abbacchio/transport`](https://www.npmjs.com/package/@abbacchio/transport) and [`@abbacchio/browser-transport`](https://www.npmjs.com/package/@abbacchio/browser-transport) depend on it.

It contains:

- **OTLP payload builders** for logs, metrics and traces (`buildLogsPayload`, `buildMetricsPayload`, `buildSpansPayload`), including the pino level → OTLP severity mapping.
- **`FlowControl`**: the backpressure every client buffer shares. It throttles intake per second, caps each buffer, pauses after a 429 (honoring `Retry-After`, otherwise backing off exponentially), and warns at most every 5 seconds about dropped records.
- **`postOtlp`**: sends a payload as OTLP/HTTP JSON with the `X-Source` and `X-Instance-Id` identity headers. Encoding and network errors are swallowed, so telemetry never breaks the host app.

Each transport supplies its own attribute encoder, because Node and the browser encode nested values differently.

## License

MIT
