# Plan: motores de almacenamiento intercambiables

Estado: implementado (fases 1 a 4). Falta de la fase 0 probar macOS y Windows y explicar la pausa de 378 ms. Cómo usarlo: [configuration.md](configuration.md#duckdb--parquet). La interfaz vigente está en `packages/api/src/storage/store.ts`. Las mediciones están en [storage-experiments.md](storage-experiments.md).

## Objetivo

Elegir el almacenamiento con una variable, sin que las rutas, el dashboard ni el MCP sepan cuál se usa:

| `ABBACCHIO_STORAGE`    | Datos recientes | Historial                        | Para quién                            |
| ---------------------- | --------------- | -------------------------------- | ------------------------------------- |
| `sqlite` (por defecto) | SQLite          | SQLite, con los límites actuales | Sin dependencias, búsqueda con índice |
| `duckdb-parquet`       | DuckDB, ~24 h   | Parquet diario                   | Guardar meses o años                  |

**Los motores no se mezclan.** `duckdb-parquet` no usa SQLite. Un solo motor significa un solo dialecto SQL, archivado en una transacción, y ni extensión de 54 MB ni riesgo de abrir la base con dos copias de SQLite. A cambio, las lecturas puntuales pasan de menos de 1 ms a entre 2 y 14 ms, y no hay índice de texto.

## Situación actual

- Las rutas, `bench.ts` y el monitor usan `getDatabase()`, que devuelve la clase concreta `LogDatabase` (1,498 líneas en `database.ts`).
- Todas las lecturas son síncronas. DuckDB es asíncrono, así que **la interfaz tiene que serlo**.
- El MCP abre `logs.db` directamente y tiene sus propias consultas SQL.
- `CompareDataSource` ya es una interfaz pequeña de este tipo.

## Interfaz

```ts
interface TelemetryStore {
  readonly capabilities: { sqlDialect: 'sqlite' | 'duckdb'; fullTextIndex: boolean };

  // Escritura: solo encola, como hoy.
  insertLogs(entries: LogEntry[]): void;
  insertMetrics(points: MetricDataPoint[]): void;
  insertSpans(spans: TraceSpan[]): void;
  flush(): Promise<void>;

  // Lectura
  queryLogs(opts: QueryOpts): Promise<QueryResult>;
  logsAfter(id: string, filter: LogFilter): Promise<LogEntry[]>;
  logsBefore(id: string, filter: LogFilter): Promise<LogPage>;
  counts(channel?: string): Promise<LogCounts>;
  channels(): Promise<string[]>;
  queryTraces(opts: TraceQueryOpts): Promise<TraceQueryResult>;
  spanSamples(name: string, run: RunSelector): Promise<SampleSet<SpanSample>>;
  metricSamples(name: string, run: RunSelector): Promise<SampleSet<MetricSample>>;
  metricPointsSince(
    channel: string,
    prefix: string,
    sinceMs: number,
  ): Promise<SampleSet<MetricPoint>>;
  spanNames(run: RunSelector): Promise<string[]>;
  versions(channel?: string): Promise<VersionInfo[]>;
  executeSql(sql: string): Promise<SqlResult>;

  // Mantenimiento
  clear(channel?: string): Promise<void>;
  deleteChannel(channel: string): Promise<void>;
  close(): Promise<void>;
}
```

La interfaz habla de operaciones, no de SQL. Un motor nuevo implementa estos métodos y pasa las mismas pruebas.

```
packages/api/src/storage/
├── store.ts             interfaz y tipos
├── index.ts             elige el motor
├── sqlite/              el LogDatabase actual
└── duckdb-parquet/
    ├── store.ts         escritura y consultas
    ├── views.ts         vistas que unen DuckDB y Parquet
    └── archiver.ts      DuckDB → Parquet
```

## Diseño de `duckdb-parquet`

```
~/.abbacchio/
├── telemetry.duckdb                  ← últimas 24 h + registro de archivos
└── archive/
    ├── metrics/2026-12-22/part-1.parquet
    ├── logs/2026-12-22/part-1.parquet
    └── traces/2026-12-22/part-1.parquet
```

### Escritura

La cola actual se mantiene y se vacía cada 100 ms con un appender. Una conexión escribe y otra lee. Las filas llevan un `seq` creciente propio, que sustituye al `rowid` en la paginación.

### Consultas

Las vistas `logs`, `metrics` y `traces` unen la tabla reciente con los Parquet registrados. Las usan tanto la interfaz como el SQL libre, así que todo el historial se consulta igual. Para los casos frecuentes, como los últimos logs, se mira primero solo la tabla reciente.

### Archivado seguro

1. Escribir `part-N.parquet.tmp` con las filas de más de 24 h.
2. Releerlo y comparar filas y contenido con el origen.
3. Sincronizar a disco y renombrar.
4. En **una transacción**: registrar el archivo en `archive_files` y borrar esas filas.

`archive_files` guarda ruta, rangos de tiempo, último `seq`, filas y tamaño. Solo se leen los archivos registrados: un corte a mitad de camino deja como mucho un archivo huérfano, que nadie lee, sin perder ni duplicar filas.

### Casos que hay que resolver

| Caso                                      | Propuesta                                                                    |
| ----------------------------------------- | ---------------------------------------------------------------------------- |
| Datos que llegan tarde a un día archivado | Esperan en DuckDB; con 5000 filas, otro `part-N`                             |
| Un span reenviado después de archivarse   | **No resuelto:** quedan las dos versiones                                    |
| Borrar un canal                           | Se reescriben sus archivos y se registran en una sola transacción            |
| Los límites `SQLITE_MAX_*`                | No se aplican a este motor; manda el límite de disco                         |
| Falta DuckDB                              | Error claro al arrancar; nunca volver a `sqlite` en silencio                 |
| Traer los datos de `logs.db`              | `abbacchio storage import`, leyendo con `bun:sqlite`; el original no se toca |

### Retención

`ABBACCHIO_ARCHIVE_MAX_BYTES` (por ejemplo, 20 GB): al superarlo se borran los días más antiguos. El límite por tiempo sería opcional.

### Instalación

`@duckdb/node-api` como dependencia opcional, cargada solo con este motor y excluida del bundle.

## Compatibilidad

- **SQL:** en `duckdb-parquet` se usa el dialecto de DuckDB. `datetime(x, 'unixepoch')` y `logs_fts MATCH` necesitan otra forma. `capabilities.sqlDialect` permite que el dashboard y las skills muestren los ejemplos correctos.
- **Seguridad de `/api/sql`:** la lista de palabras prohibidas actual no basta. DuckDB puede leer archivos con `read_csv` o `read_parquet`, así que hay que limitar el acceso al directorio de datos y bloquear la configuración.
- **MCP:** con este motor debe consultar al servidor por HTTP, porque DuckDB bloquea el archivo. Sin el servidor activo no hay acceso a los datos recientes, y el MCP debe decirlo. Con `sqlite` sigue como hoy.
- **Búsqueda de texto:** sin índice, con `ILIKE`. En las pruebas tardó 8 ms sobre un día y unos 60 ms sobre una semana. Encuentra texto en cualquier parte, no solo al principio de palabra.
- **`api-rs`:** queda fuera; solo funciona con `sqlite`.

## Fases

Cada una es un PR que se puede integrar por separado.

| Fase                  | Trabajo                                                                                                                                         | Terminado cuando                                         |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| **0. Prueba técnica** | Linux, macOS y Windows; origen de la pausa de 378 ms y si conviene un Worker; corte durante el archivado; acceso a archivos bloqueado desde SQL | Se confirma o se cambia el diseño                        |
| **1. Adaptador**      | Interfaz asíncrona, `SqliteStore` y pruebas comunes para cualquier motor                                                                        | Mismo comportamiento y `abbacchio bench` sin regresiones |
| **2. DuckDB**         | Escritura y lectura de logs, métricas y spans, aún sin archivar                                                                                 | Pasa las pruebas comunes                                 |
| **3. Parquet**        | Archivador, `archive_files`, vistas unidas, límite de disco                                                                                     | Interrumpir cada paso no pierde ni duplica filas         |
| **4. Uso diario**     | Importar desde SQLite, MCP por HTTP, skills, dashboard y docs                                                                                   | Se puede activar siguiendo solo la documentación         |

La fase 1 sirve aunque nunca se añada DuckDB.

## Decisiones pendientes

1. **¿Cuánto tiempo queda en DuckDB antes de archivar?** Se proponen 24 h (~24 MB al ritmo medido).
2. **¿Qué límite de disco por defecto?** Se propone 20 GB, unos 6 años al ritmo medido.
3. **¿Debe `duckdb-parquet` ser algún día el valor por defecto?** Por ahora no: añade 93 MB a la instalación.
