# @abbacchio/transport

Node.js log transports for [Abbacchio](https://github.com/ironmussa/abbacchio), a real-time viewer for logs, metrics and traces. They send OTLP, so the same code can later point at any OpenTelemetry backend.

Supports **Pino**, **Winston**, **Bunyan**, and **Console**.

## Installation

```bash
npm install @abbacchio/transport
```

Start a server to send to with `bunx @abbacchio/api sandbox`.

## Usage

### Pino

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

### Winston

```typescript
import { winstonTransport } from '@abbacchio/transport/transports/winston';
import winston from 'winston';

const logger = winston.createLogger({
  transports: [
    new winston.transports.Console(),
    winstonTransport({
      endpoint: 'http://localhost:4000',
      serviceName: 'my-app',
    }),
  ],
});

logger.info('User logged in', { user: 'john' });
```

### Bunyan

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
    }),
  ],
});

logger.info({ user: 'john' }, 'User logged in');
```

### Console

```typescript
import { interceptConsole, restoreConsole } from '@abbacchio/transport/transports/console';

interceptConsole({ serviceName: 'my-app' });

console.log('This will be sent to Abbacchio!');

restoreConsole();
```

### Runtime control (Pino)

`createPinoStream` gives a stream you can switch off or point at another channel while the app runs:

```typescript
import { createPinoStream } from '@abbacchio/transport';
import pino from 'pino';

const stream = createPinoStream({
  serviceName: 'my-app',
  enabled: process.env.ABBACCHIO_ENABLED === 'true',
});

const logger = pino(stream);

stream.disable(); // stop sending logs
stream.enable(); // resume sending logs
stream.setServiceName('worker'); // change the channel

await stream.close(); // flush what is pending
```

## Options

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

Whatever the options leave unset is read from the standard OpenTelemetry variables: `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES` and `OTEL_EXPORTER_OTLP_HEADERS`. `OTEL_SDK_DISABLED=true` turns the transport off. An explicit option always wins, and `readEnv: false` ignores the environment.

### Namespace

A `namespace` field on a log (or `name`, which Pino child loggers and Bunyan set) becomes its namespace in the dashboard:

```typescript
logger.info('hello'); // no namespace
logger.child({ name: 'db' }).info('query'); // namespace = "db"
```

### Enabled toggle

With `enabled: false` logs are dropped, not buffered. The Pino stream, the Winston transport and the Bunyan stream expose `enable()`, `disable()` and `isEnabled()` for runtime control.

## Traces and metrics

The package also exports `createClient` (`addMetric`, `addHistogram`, `addSpan`, `flush`, `close`) and `traceWithMemory` for metrics and spans. See [Metrics and spans from code](https://github.com/ironmussa/abbacchio#metrics-and-spans-from-code) in the project README.

## License

MIT
