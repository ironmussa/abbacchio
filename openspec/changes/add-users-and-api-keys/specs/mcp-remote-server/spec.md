## Purpose

Lets the MCP server read a shared Abbacchio running on another machine, whatever storage engine it uses.

## ADDED Requirements

### Requirement: Reading from a remote server

With `ABBACCHIO_SOURCE=server` every MCP tool SHALL read from the server at `ABBACCHIO_URL`, sending `ABBACCHIO_API_KEY` when set. Without it, the MCP server SHALL choose its source as before.

#### Scenario: Remote server with SQLite

- **WHEN** the setting is on and the server stores in SQLite
- **THEN** searching logs returns the server's logs, ignoring case, with no database file on this machine

#### Scenario: Remote server with DuckDB

- **WHEN** the setting is on and the server stores in DuckDB
- **THEN** the same search returns the same matches

#### Scenario: Existing local setup

- **WHEN** `ABBACCHIO_URL` is set without `ABBACCHIO_SOURCE` and the storage is SQLite
- **THEN** the tools keep reading the local file

### Requirement: Access problems are explained

When the server refuses a request, the tool's error SHALL say what to fix and MUST NOT contain the key.

#### Scenario: Missing or revoked key

- **WHEN** the server answers 401
- **THEN** the error says to check `ABBACCHIO_API_KEY`

#### Scenario: SQL disabled

- **WHEN** the server has its SQL endpoint disabled
- **THEN** the error names `ENABLE_SQL_ENDPOINT`
