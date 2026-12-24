# Guardar 30 veces más telemetría: SQLite, bloques zstd, DuckDB y Parquet

Notas y mediciones para un post. Fecha: 23 de diciembre de 2026.

**Pregunta:** ¿cómo guardar el máximo de logs, métricas y trazas en un equipo local, si la velocidad de consulta importa menos, pero sin perder el acceso a los datos?

**Respuesta corta:** la misma base pasó de 964 MB en SQLite a 31 MB en Parquet sin perder filas, y se sigue consultando con SQL. DuckDB puede encargarse también de los datos recientes, sin SQLite: es más lento escribiendo lotes pequeños y buscando registros concretos, pero a este ritmo son milisegundos.

## Datos y entorno

- Copia de una base real de Abbacchio, hecha con `VACUUM INTO` (sin páginas libres): 963.8 MB.
- 2,001,004 puntos de métricas, 314,159 logs y 543,866 spans.
- AMD Ryzen AI 9 365, Linux, Bun 1.5.0, SQLite 3.54.1, `@duckdb/node-api` 2.0.1-r.2.
- MB = 1,000,000 bytes.

## 1. Dónde se iba el espacio

Medido con `dbstat`, sumando a cada tabla sus índices y su búsqueda de texto:

| Tipo     |     Filas |    Total | Bytes/fila |
| -------- | --------: | -------: | ---------: |
| Métricas | 2,001,004 | 469.9 MB |        235 |
| Logs     |   314,159 | 278.9 MB |        888 |
| Spans    |   543,866 | 213.8 MB |        393 |

- **Las métricas eran la mitad del archivo**, no los logs.
- **El 44% eran índices y búsqueda de texto.** Solo el índice FTS5 de los logs pesaba 111 MB, casi como la propia tabla (126 MB).
- **Había índices de más.** `traces` tenía dos índices idénticos sobre `channel`, y `idx_traces_trace_id` repetía el prefijo de la clave primaria. Quitar un duplicado y ese índice ahorraría unos 34 MB, apenas el 3.6%.
- **El límite por filas decidía qué se perdía.** Con 500,000 filas por canal, los cuatro canales con más métricas guardaban entre 1 y 3 días. Los logs llegaban a los 7 días del TTL.
- **Los atributos se repiten muchísimo.** Un canal tenía 500,134 puntos y solo 125 conjuntos de atributos distintos.

## 2. Tamaño según el formato

| Formato                              |               Tamaño | Reducción | ¿Se consulta directamente? |
| ------------------------------------ | -------------------: | --------: | -------------------------- |
| SQLite actual                        |             963.8 MB |        1x | Sí                         |
| Archivo SQLite entero con `zstd -3`  |             146.6 MB |      6.6x | No                         |
| DuckDB nativo                        |              77.3 MB |       12x | Sí                         |
| Parquet, un archivo por día y tipo   |              34.1 MB |       28x | Sí, con DuckDB             |
| Parquet, un archivo por tipo         |              31.0 MB |       31x | Sí, con DuckDB             |
| Bloques propios por columna, zstd 19 | ~29 MB (extrapolado) |      ~33x | No, requiere código propio |

Bytes por fila:

| Tipo     | SQLite | Bloques propios | Parquet único | Parquet diario |
| -------- | -----: | --------------: | ------------: | -------------: |
| Métricas |    235 |             2.4 |           3.4 |            4.3 |
| Logs     |    888 |            27.9 |          27.4 |           28.0 |
| Spans    |    393 |            28.1 |          28.9 |           30.7 |

**Lo que ahorra espacio es guardar por columnas**, no solo comprimir: zstd sobre el archivo entero logra 6.6x, y con los valores parecidos juntos se llega a unas 30x.

### Bloques propios

Bloques de 5,000 o 20,000 filas por canal, una secuencia por columna: diferencias para números, diccionario para texto repetido, binario para IDs hexadecimales y JSON para el resto.

| Tipo     | 5,000 filas, zstd 3 | 5,000 filas, zstd 19 | 20,000 filas, zstd 19 |
| -------- | ------------------: | -------------------: | --------------------: |
| Métricas |                 2.9 |                  2.4 |                   2.0 |
| Logs     |                32.0 |                 27.9 |                  27.0 |
| Spans    |                29.7 |                 28.1 |                  27.9 |

Todas las columnas muestreadas se recuperaron idénticas. Subir el nivel de zstd o el tamaño del bloque ayuda poco.

**El límite son los IDs aleatorios.** En los logs, el `id` ocupaba unos 16 de los 28 bytes. En los spans, `trace_id` y `span_id` ocupaban unos 21 de 28. Un ID que crece con el tiempo debería comprimir mucho mejor (no medido).

**Por qué se descartó:** ahorra casi lo mismo que Parquet, pero solo lo podría leer Abbacchio.

### Parquet

```sql
COPY (SELECT * FROM metrics ORDER BY channel, name, time_unix_nano)
TO 'metrics.parquet'
(FORMAT parquet, COMPRESSION zstd, COMPRESSION_LEVEL 19,
 PARQUET_VERSION v2, ROW_GROUP_SIZE 100000);
```

Logs ordenados por `channel, time`; spans por `channel, start_time_ms`. `EXCEPT ALL` entre el origen y los archivos únicos encontró **0 filas perdidas**. Escribir y verificar tardó 3.2 s (métricas), 3.6 s (logs) y 6.0 s (spans).

## 3. Velocidad de consulta

Mediana de 5 ejecuciones, con los datos ya en caché. DuckDB leía Parquet con 4 hilos.

| Consulta                                      |   SQLite | DuckDB + Parquet | Gana           |
| --------------------------------------------- | -------: | ---------------: | -------------- |
| Conteo y promedio de cada métrica (2 M filas) | 1,032 ms |          10.3 ms | Parquet, ~100x |
| Promedio de una métrica                       |  33.0 ms |           2.6 ms | Parquet, ~13x  |
| Traza por ID                                  |  <0.1 ms |           7.6 ms | SQLite         |
| Últimos 100 logs de un canal                  |   0.1 ms |          12.4 ms | SQLite         |

Buscar texto y devolver los 50 logs más recientes (FTS5 en SQLite; `ILIKE` en Parquet, con 2 hilos y 256 MB):

| Palabra   | Coincidencias en FTS5 | SQLite FTS5 | Parquet sin índice |
| --------- | --------------------: | ----------: | -----------------: |
| `timeout` |                   203 |      0.1 ms |            64.6 ms |
| `error`   |                18,898 |      9.2 ms |            63.2 ms |
| `http`    |               116,611 |     45.6 ms |            58.3 ms |

- **SQLite gana al buscar algo concreto; Parquet, al resumir muchas filas.**
- **FTS5 se encarece con palabras comunes**, porque ordena todas las coincidencias. Parquet tarda casi siempre lo mismo.
- **No buscan exactamente igual.** FTS5 busca principios de palabra; `ILIKE` busca en cualquier parte. Con `timeout`, 203 frente a 216 resultados.

## 4. Escritura y procesos

**20,000 métricas en 200 escrituras de 100 filas:** SQLite tardó 24 ms (tabla sin índices, WAL, `synchronous=NORMAL`) y DuckDB 395 ms (un appender por escritura), unas 16 veces más. **En la práctica no importa aquí:** son unos 2 ms por escritura, y esta base recibe unas 15 filas por segundo.

**DuckDB bloquea su archivo.** Mientras un proceso lo tenía abierto para escribir, otro no pudo abrirlo ni en solo lectura (`Conflicting lock is held`). Quien quiera leer los datos desde fuera, como el servidor MCP de Abbacchio, debe pedírselos al servidor.

**Mezclar los dos motores complica las cosas.** Bun trae una copia de SQLite y la extensión de DuckDB trae otra. SQLite [documenta](https://www.sqlite.org/howtocorrupt.html) que abrir la misma base con dos copias en un proceso puede anular los bloqueos y corromper el archivo. No se intentó reproducir.

### DuckDB sin SQLite

Un día de datos (1.22 M métricas, 45,000 logs, 78,000 spans) en un archivo DuckDB, con el historial en Parquet. Límite de 256 MB y 2 hilos.

| Prueba                                     |         Resultado (mediana) |
| ------------------------------------------ | --------------------------: |
| Tamaño del día en DuckDB                   | 24.1 MB (~357 MB en SQLite) |
| Escribir 100 métricas                      |         1.8 ms (p99 4.9 ms) |
| Lo mismo, con consultas a la vez           |         1.8 ms (p99 6.3 ms) |
| Últimos 100 logs de un canal               |                      3.9 ms |
| Traza por ID                               |                      1.9 ms |
| Buscar texto en un día de logs, sin índice |                      8.4 ms |
| Resumen de todas las métricas del día      |                      7.8 ms |
| Últimos 100 logs, uniendo DuckDB y Parquet |                     13.9 ms |
| Traza por ID, uniendo DuckDB y Parquet     |                     11.0 ms |
| Archivar el día de métricas a Parquet      |                       3.0 s |

- **Archivar es atómico y sencillo:** registrar el archivo y borrar las filas cabe en una transacción de DuckDB. No se perdió ninguna fila.
- **El espacio se reutiliza, pero el archivo no encoge.** Siguió en 24.7 MB tras borrar las métricas, y también tras volver a cargarlas.
- **Sobrevive a un `kill -9`:** se confirmaron 138,500 filas y se recuperaron 138,600; el último lote se había guardado sin llegar a confirmarse. Esto no simula un corte de luz.
- **Pausas del servidor:** escribiendo cada 100 ms, el p99 fue de 2.7 ms, con una única pausa de 378 ms sin explicar. Leer 10,000 logs llegó a 45 ms. Archivar en segundo plano no pasó de 5 ms.
- **Memoria del proceso de prueba:** 203 MB.

## 5. Costo de DuckDB

| Concepto                                                                |  Medida |
| ----------------------------------------------------------------------- | ------: |
| Binario nativo (Linux x64)                                              |   93 MB |
| Extensión para leer SQLite, descargada aparte (solo si se mezclan)      | 53.7 MB |
| Memoria de un proceso Bun vacío                                         |   13 MB |
| Proceso con DuckDB (límite 256 MB, 2 hilos), un resumen                 |  102 MB |
| El mismo proceso tras 15 búsquedas de texto                             |  182 MB |
| Tiempo desde el inicio del proceso hasta terminar el resumen            |   80 ms |
| Lo mismo, cargando la extensión y contando SQLite + Parquet (4 M filas) |  273 ms |

## 6. Cuánto historial cabe

A partir del ritmo observado: ~1.22 M métricas, 45,000 logs y 78,000 spans al día.

|                | Por día | Por año | Con 20 GB |
| -------------- | ------: | ------: | --------: |
| SQLite actual  | ~357 MB | ~130 GB |  ~56 días |
| Parquet diario |   ~9 MB | ~3.2 GB |   ~6 años |

Son proyecciones. La mejora diaria (~40x) supera a la de la base completa (28x) porque llegan muchas más métricas, que son lo que mejor se comprime.

## Conclusiones

1. **Medir antes de optimizar.** El problema parecía de logs y eran las métricas.
2. **Cambiar la disposición de los datos pesa más que elegir el compresor.**
3. **Un formato propio no compensaba.** Ahorraba ~2 MB más en esta base, a cambio de perder el acceso con otras herramientas.
4. **La diferencia relativa puede engañar.** "16 veces más lento" eran 2 ms por escritura. Lo que importa es si se nota con la carga real.
5. **Menos piezas suele ganar.** DuckDB + Parquet evita sincronizar dos motores. SQLite sigue siendo la opción sin dependencias y la mejor para búsquedas puntuales.

## Límites de estas pruebas

- Una sola base, un equipo y unos 7 días de datos. Otros datos comprimirán distinto.
- Los bloques propios se midieron sobre muestras: 1/6 de las métricas, 1/3 de los logs y 1/4 de los spans, aproximadamente. No se ordenaron por nombre de métrica, y Parquet sí.
- Consultas con caché caliente y sobre un archivo por tipo, sin otras escrituras a la vez. No se midió un año de archivos diarios.
- La prueba de escritura usó una tabla simplificada, no el esquema completo de Abbacchio.
- La comprobación de filas se hizo en los Parquet únicos, no en los diarios.
