## Purpose

Lets a team run Abbacchio, with its dashboard, on a container platform such as Railway without losing data on each deployment.

## ADDED Requirements

### Requirement: The image runs the complete product

The repository SHALL provide a container image definition that serves the API and the dashboard on the port given by `PORT`.

#### Scenario: Starting the container

- **WHEN** the image runs with a complete users mode configuration
- **THEN** `/health` answers 200 and `/` shows the sign-in page

#### Scenario: Starting without access control

- **WHEN** the image runs without users mode, `API_KEY` or `ALLOW_ANON=true`
- **THEN** it exits with an error instead of serving data openly

### Requirement: Both storage engines work

The image SHALL run with `ABBACCHIO_STORAGE` set to `sqlite` (the default) or `duckdb-parquet` without installing anything else.

#### Scenario: DuckDB and Parquet

- **WHEN** the image runs with `ABBACCHIO_STORAGE=duckdb-parquet`
- **THEN** telemetry is stored under `/data` in DuckDB and Parquet, and people and keys work as with SQLite

### Requirement: Data lives on the volume

The image SHALL keep telemetry and accounts under `/data` by default.

#### Scenario: Redeployment

- **WHEN** the container is replaced by a new one with the same `/data` volume, with either storage engine
- **THEN** the logs, people and keys are still there

#### Scenario: Orderly stop

- **WHEN** the container receives SIGTERM
- **THEN** telemetry already accepted is written before it exits
