## Purpose

Lets admins decide which people and apps can use a shared Abbacchio server, from the first admin account to recovering lost access.

## ADDED Requirements

### Requirement: First admin comes from the configuration

In users mode, when there is no active admin, the server SHALL create one from `ABBACCHIO_ADMIN_EMAIL` and `ABBACCHIO_ADMIN_PASSWORD`, with a temporary password. If they are missing it SHALL refuse to start and name them. Once there is an active admin, both SHALL be ignored.

#### Scenario: First start

- **WHEN** the server starts in users mode with an empty `auth.db` and both variables
- **THEN** that person can sign in as admin and must choose a new password

#### Scenario: Later starts

- **WHEN** the server restarts with the same variables after the admin changed the password
- **THEN** the new password still works and the one in the variable does not

### Requirement: Recovering admin access

Starting with `ABBACCHIO_ADMIN_RESET=true` SHALL make the configured email an unblocked admin with the configured temporary password and close their sessions. The server SHALL warn at startup while the setting is on.

#### Scenario: Lost password

- **WHEN** the only admin forgot the password and the server restarts with the reset setting and a new password
- **THEN** that password works and the other accounts are unchanged

### Requirement: Admins manage people

Admins SHALL be able to create a person with name, email, role and write permission, change those last two, set a new temporary password, block and unblock, and delete. Only a signed-in admin SHALL be able to do it: API keys, including `API_KEY`, SHALL be refused.

#### Scenario: Creating a person

- **WHEN** an admin creates a person
- **THEN** the dashboard shows a generated temporary password once, and the person can sign in with it

#### Scenario: Repeated email

- **WHEN** an admin uses an email that already has an account
- **THEN** the request receives 409 and the existing account does not change

#### Scenario: Key used to manage users

- **WHEN** a request to a user management route carries an admin's API key instead of a session
- **THEN** it receives 403

#### Scenario: Deleting a person

- **WHEN** an admin deletes a person
- **THEN** their sessions and keys stop working and the telemetry they sent is kept

### Requirement: Admins manage apps

Admins SHALL be able to create an app with only a name. An app SHALL NOT be able to sign in.

#### Scenario: Creating an app

- **WHEN** an admin creates the app "staging"
- **THEN** it appears under Apps, separate from people, and an admin can create keys for it

#### Scenario: Signing in as an app

- **WHEN** someone tries to sign in as an app
- **THEN** it fails like any wrong credentials

### Requirement: There is always an admin

The server SHALL refuse to block, delete or demote the last active admin.

#### Scenario: Last admin

- **WHEN** the only active admin tries to become a reader
- **THEN** the request receives 409 and the role does not change
