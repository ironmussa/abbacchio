## Purpose

Gives programs (transports, the MCP server, CI) their own credentials, which can be limited, traced to an owner and revoked one by one.

## ADDED Requirements

### Requirement: People create their own keys

A signed-in person SHALL be able to create several keys, each with a name, one or both of read and write, and an expiry. The expiry SHALL default to 90 days, and "never" SHALL be available.

#### Scenario: Key for the MCP server

- **WHEN** a reader creates a key named "MCP laptop" with read
- **THEN** the key reads logs, cannot send them, and expires in 90 days

#### Scenario: More than the owner may do

- **WHEN** a reader without write permission asks for a key that can write
- **THEN** the request receives 403 and no key is created

### Requirement: Admins create keys for apps

Only admins SHALL be able to create an app's keys. They SHALL only send telemetry, and SHALL NOT expire unless an expiry is chosen.

#### Scenario: Key for staging

- **WHEN** an admin creates a key for the app "staging" without choosing an expiry
- **THEN** the key sends logs, metrics and traces, reads nothing, and does not expire

#### Scenario: Key for another person

- **WHEN** an admin tries to create a key owned by another person
- **THEN** the request receives 403

### Requirement: A key is shown once

The full key SHALL appear only in the answer that creates it, and the server SHALL store only a hash. Keys SHALL start with `abb_`.

#### Scenario: Looking for the key later

- **WHEN** anyone, including an admin, lists keys after creation
- **THEN** only the name, first characters, owner, permissions, creation, expiry and last use are returned

#### Scenario: Reading the stored data

- **WHEN** `auth.db` is inspected
- **THEN** no full key is in it

### Requirement: Keys authenticate requests

A key in the `X-API-KEY` header SHALL authenticate `/api` and `/v1` requests. A request SHALL be allowed only when both the key and its owner's current role allow it.

#### Scenario: Transport with a key

- **WHEN** an application sends telemetry with an app's key in its headers
- **THEN** it is stored

#### Scenario: Owner blocked

- **WHEN** the owner of a valid key is blocked
- **THEN** the next request with the key receives 401

#### Scenario: Expired key

- **WHEN** a key is used after its expiry
- **THEN** the request receives 401

### Requirement: Keys cannot create access

Listing, creating and revoking keys SHALL require a signed-in session.

#### Scenario: Leaked key

- **WHEN** someone uses a leaked key to create another key
- **THEN** the request receives 403

### Requirement: Keys can be revoked

People SHALL be able to list and revoke their own keys, and admins every key. Revoking one key SHALL NOT affect the owner's others.

#### Scenario: Revoking one of two

- **WHEN** a person with the keys "laptop" and "MCP" revokes "laptop"
- **THEN** the next request with "laptop" receives 401 and "MCP" keeps working

#### Scenario: Someone else's key

- **WHEN** a reader tries to revoke a key of another person
- **THEN** the request receives 404 and the key keeps working

### Requirement: Keys do not add a hidden limit

A valid key SHALL be subject only to the server's documented rate limit.

#### Scenario: Busy sender

- **WHEN** a key sends 900 requests within a minute with the default limits
- **THEN** all of them are accepted
