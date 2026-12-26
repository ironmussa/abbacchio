## Purpose

Decides who may use a shared Abbacchio server: how people sign in, how long access lasts, and what each role may do on every route.

## ADDED Requirements

### Requirement: Users mode is opt-in

The server SHALL require accounts only when `ABBACCHIO_AUTH=users` is set. Otherwise authentication SHALL behave as before this change.

#### Scenario: Local use without configuration

- **WHEN** the server starts in development without `ABBACCHIO_AUTH`
- **THEN** the dashboard and every API route work without an account and no `auth.db` file is created

#### Scenario: Existing API key setup

- **WHEN** only `API_KEY` is set
- **THEN** requests with that key are accepted and requests without it receive 401, as before

#### Scenario: Throwaway servers

- **WHEN** `abbacchio sandbox` or `abbacchio bench` runs with `ABBACCHIO_AUTH=users` inherited from the shell
- **THEN** it starts without users mode

### Requirement: Accounts do not depend on the storage engine

Users mode SHALL behave the same with the `sqlite` and `duckdb-parquet` engines. Accounts and keys SHALL be kept apart from telemetry, and `/api/sql` MUST NOT be able to read them with either engine.

#### Scenario: Changing the engine

- **WHEN** a server in users mode restarts with the other value of `ABBACCHIO_STORAGE` and the same accounts file
- **THEN** the same people and keys keep working

#### Scenario: Reading accounts through SQL

- **WHEN** a reader sends SQL that tries to open the accounts file, with either engine
- **THEN** the query fails and returns no account data

### Requirement: Unsafe configuration is refused

In users mode the server SHALL refuse to start, naming the setting at fault, when the auth secret is missing or shorter than 32 characters, when the public URL is missing in production, or when `ALLOW_ANON=true` is also set.

#### Scenario: Missing secret

- **WHEN** the server starts in users mode without `ABBACCHIO_AUTH_SECRET`
- **THEN** it exits with an error that names `ABBACCHIO_AUTH_SECRET`

#### Scenario: Contradictory settings

- **WHEN** the server starts in users mode with `ALLOW_ANON=true`
- **THEN** it exits with an error that explains the conflict

### Requirement: Sign in with email and password

People SHALL sign in with email and password and receive a session in a cookie that page scripts cannot read and that is sent only over HTTPS when the public URL uses HTTPS. The answer to a failed sign-in MUST NOT reveal whether the account exists.

#### Scenario: Correct credentials

- **WHEN** an active person submits the right email and password
- **THEN** the dashboard opens, including its live stream of logs

#### Scenario: Wrong credentials

- **WHEN** the email is unknown or the password is wrong
- **THEN** both cases receive the same 401 answer

#### Scenario: No public sign-up

- **WHEN** someone without an account calls any sign-up route
- **THEN** the request is refused and no account is created

### Requirement: Sign-in attempts are limited

The server SHALL answer 429 after 10 sign-in attempts from one client address within one minute. The address MUST NOT be taken from a request header unless `TRUST_PROXY=true`, and then only from `CLIENT_IP_HEADER` when it is set.

#### Scenario: Password guessing

- **WHEN** one address makes an eleventh attempt within a minute
- **THEN** it receives 429, and another address can still sign in

### Requirement: Temporary passwords must be changed

A person whose password was set by an admin SHALL be able to do nothing but change it or sign out.

#### Scenario: First sign-in

- **WHEN** a person signs in with a temporary password and requests logs
- **THEN** the request receives 403 with a code that identifies the pending password change, and the dashboard shows the change form

#### Scenario: Password changed

- **WHEN** the person sets a new password of at least 12 characters
- **THEN** their access starts and their other sessions are closed

### Requirement: Roles decide access to each route

Every `/api` and `/v1` route SHALL require one permission: sending telemetry requires write, reading it (including SQL) requires read, and deleting it requires delete. A route without a declared permission SHALL be refused in users mode.

|        | read | write                     | delete         | manage users   |
| ------ | ---- | ------------------------- | -------------- | -------------- |
| admin  | yes  | yes                       | yes, signed in | yes, signed in |
| reader | yes  | if enabled for the person | no             | no             |
| app    | no   | yes                       | no             | no             |

#### Scenario: Reader tries to delete

- **WHEN** a reader sends `DELETE /api/logs` or `DELETE /api/channels`
- **THEN** it receives 403 and nothing is deleted

#### Scenario: App tries to read

- **WHEN** an app's key is used on `GET /api/logs`, `GET /api/stream` or `POST /api/sql`
- **THEN** each receives 403

#### Scenario: Reader without write

- **WHEN** a reader without write permission posts to `/v1/logs`
- **THEN** it receives 403 and nothing is stored

#### Scenario: No credentials

- **WHEN** a request to any `/api` or `/v1` route other than signing in has no valid session or key
- **THEN** it receives 401

### Requirement: Losing access takes effect at once

Blocking a person or app, revoking a key, or changing a role SHALL apply to the next request. An open live stream SHALL close within 30 seconds.

#### Scenario: Blocked while watching

- **WHEN** an admin blocks a person who has the dashboard open
- **THEN** their next request receives 401 and their live stream closes within 30 seconds

#### Scenario: Role reduced

- **WHEN** write permission is removed from a reader
- **THEN** the next telemetry sent with any of their keys receives 403

### Requirement: Other websites cannot act for a signed-in person

A state-changing request authenticated by the session cookie SHALL be refused when its origin is not the server's own.

#### Scenario: Request from another site

- **WHEN** a page on another origin makes a signed-in admin's browser send a delete request
- **THEN** it receives 403 and nothing is deleted

### Requirement: The server key keeps working

In users mode, a request with the configured `API_KEY` SHALL be able to read, write and delete telemetry, but not manage users or keys. Setting `API_KEY` SHALL be optional.

#### Scenario: Existing senders after the switch

- **WHEN** users mode is turned on and an app still sends the old `API_KEY`
- **THEN** its telemetry is accepted

### Requirement: The dashboard shows only what the person can do

The dashboard SHALL send signed-out people to the sign-in page and return them to the view they asked for. It SHALL hide actions the person is not allowed to do.

#### Scenario: Session ends

- **WHEN** a request fails because the session ended
- **THEN** the sign-in page appears and, after signing in, the same channel and filters are shown

#### Scenario: Reader's dashboard

- **WHEN** a reader opens the dashboard
- **THEN** there are no actions to clear logs, delete channels or manage users
