# Transports

`@abbacchio/transport` sends logs from Node.js to Abbacchio as OTLP. It has an entry point for each logging library.

```bash
npm install @abbacchio/transport
```

## Common Options

All transports share these options:

| Option               | Type    | Default                 | Description                                             |
| -------------------- | ------- | ----------------------- | ------------------------------------------------------- |
| `endpoint`           | string  | `http://localhost:4000` | Base URL of the server. Logs go to `{endpoint}/v1/logs` |
| `serviceName`        | string  | `default`               | The channel the logs appear under in the dashboard      |
| `resourceAttributes` | object  | `{}`                    | Sent with every record, for example `service.version`   |
| `headers`            | object  | `{}`                    | Additional HTTP headers, for example `X-API-KEY`        |
| `enabled`            | boolean | `true`                  | `false` drops the logs instead of sending them          |
| `batchSize`          | number  | `10`                    | Send a batch when this many logs accumulate             |
| `interval`           | number  | `1000`                  | Send a batch after this many ms                         |
| `maxBufferSize`      | number  | `10000`                 | Records held per buffer before the excess is dropped    |
| `maxPointsPerSecond` | number  | `2000`                  | Intake limit across all signals; `0` turns it off       |
| `readEnv`            | boolean | `true`                  | Read the `OTEL_*` variables below                       |

`url` is still accepted for older configurations: only its protocol and host are used.

### Environment variables

Whatever the options leave unset is read from the standard OpenTelemetry variables, so a transport can be configured with no options at all:

| Variable                      | Fills in             |
| ----------------------------- | -------------------- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `endpoint`           |
| `OTEL_SERVICE_NAME`           | `serviceName`        |
| `OTEL_RESOURCE_ATTRIBUTES`    | `resourceAttributes` |
| `OTEL_EXPORTER_OTLP_HEADERS`  | `headers`            |
| `OTEL_SDK_DISABLED=true`      | `enabled: false`     |

An explicit option always wins. Pass `readEnv: false` to ignore the environment.

### Sending a key

A server with accounts or an `API_KEY` needs a key in the `X-API-KEY` header. An admin creates one for each app under **Apps**: it can only send. On Node.js, no code changes are needed:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=https://logs.example.com
OTEL_EXPORTER_OTLP_HEADERS=X-API-KEY=<key of the app>
```

The browser and Python transports take it in their `headers` option. A key in a web page is public: anyone can copy it and send junk, though not read. Give each site its own so that it can be revoked alone, and add the site to the server's `CORS_ORIGIN`.

### Linking logs to traces

Logs written inside `withSpan` or `traceWithMemory`, also after an `await`, carry the trace of that operation. The Winston, Bunyan and console transports and `createPinoStream` do it by themselves; Pino with a worker transport needs `pino({ mixin: traceMixin }, transport)`. Add `traceHeaders()` to outgoing requests and pass the received `traceparent` to `withSpan` to keep one trace across processes. See the [example](../README.md#metrics-and-spans-from-code).

A span stops applying 30 seconds after its operation ends, so timers created in it do not carry its trace for ever.

The server also links logs from any other logger that sends `trace_id` / `span_id`, `traceId` / `spanId` or a W3C `traceparent`.

### Namespace

A `namespace` field on a log (or `name`, which Pino child loggers and Bunyan set) becomes its namespace in the dashboard.

## Pino

```typescript
import pino from 'pino';

const logger = pino({
  transport: {
    targets: [
      { target: 'pino-pretty' },
      {
        target: '@abbacchio/transport/pino',
        options: {
          endpoint: 'http://localhost:4000',
          serviceName: 'my-app',
        },
      },
    ],
  },
});

logger.info({ user: 'john' }, 'User logged in');
```

### Runtime control

`createPinoStream` gives a stream you can switch off or point at another channel while the app runs:

```typescript
import { createPinoStream } from '@abbacchio/transport';
import pino from 'pino';

const stream = createPinoStream({ serviceName: 'my-app' });
const logger = pino(stream);

stream.disable(); // stop sending
stream.enable(); // resume
stream.setServiceName('worker'); // change the channel

await stream.close(); // flush what is pending
```

## Winston

```typescript
import { winstonTransport } from '@abbacchio/transport/transports/winston';
import winston from 'winston';

const logger = winston.createLogger({
  transports: [
    new winston.transports.Console(),
    winstonTransport({
      endpoint: 'http://localhost:4000',
      serviceName: 'my-app',
      level: 'debug', // optional Winston level filter
    }),
  ],
});

logger.info('User logged in', { user: 'john' });
```

## Bunyan

```typescript
import { bunyanStream } from '@abbacchio/transport/transports/bunyan';
import bunyan from 'bunyan';

const logger = bunyan.createLogger({
  name: 'myapp',
  streams: [
    { stream: process.stdout },
    bunyanStream({
      endpoint: 'http://localhost:4000',
      serviceName: 'my-app',
      level: 'debug', // optional Bunyan level filter
    }),
  ],
});

logger.info({ user: 'john' }, 'User logged in');
```

## Console

```typescript
import { interceptConsole, restoreConsole } from '@abbacchio/transport/transports/console';

interceptConsole({
  endpoint: 'http://localhost:4000',
  serviceName: 'my-app',
  methods: ['log', 'warn', 'error'], // default: log, info, warn, error, debug
  passthrough: true, // default: still print to the console
});

console.log('This will be sent to Abbacchio!');
console.error('Errors too!');

// Stop intercepting when done
restoreConsole();
```

## Browser

`@abbacchio/browser-transport` is the same idea for the browser: a logger, console capture, web vitals and React hooks. See its [README](../packages/browser-transport/README.md).

## Python

`abbacchio-transport` on PyPI covers `logging`, structlog and loguru. See its [README](../python/README.md).

## HTTP (curl/fetch)

Without a transport, post JSON to `/api/logs`. The channel comes from the `X-Channel` header or `?channel=`.

### Using curl

```bash
curl -X POST http://localhost:4000/api/logs \
  -H "Content-Type: application/json" \
  -H "X-Channel: my-app" \
  -d '{"level":30,"msg":"Hello from curl"}'
```

Add `-H "X-API-KEY: <key>"` when the server needs one.

### Using fetch

```javascript
fetch('http://localhost:4000/api/logs', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Channel': 'frontend',
  },
  body: JSON.stringify({
    level: 30,
    msg: 'Hello from JavaScript',
    time: Date.now(),
    data: { foo: 'bar' },
  }),
});
```
