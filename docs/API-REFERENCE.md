# TestCraft API Reference

## Base URL

```
http://localhost:3000/api/v1
```

## Authentication

Send an API key or a JWT access token:
```
X-API-Key: <api-key>
Authorization: Bearer <jwt-access-token>
```

API keys start with `tc_` (set with `API_KEY_PREFIX`; keys made with another prefix stop working when it changes). Create them with `POST /auth/api-keys`. Get a JWT from `POST /auth/login`.

WebSocket upgrade requests to `/ws` and `/api/v1/executions/{executionId}/stream` can pass the JWT or API key as `?token=<value>` instead, because browsers cannot set headers on a WebSocket. Other requests ignore `?token=`.

Open streams (`/ws` and `/api/v1/executions/{executionId}/stream`) re-check their credential every 30 s. When the API key is revoked, the JWT is logged out or the user is deactivated, the stream closes with code 4401. JWT expiry does not close an open stream.

These paths need no authentication: `/api/v1/health` and every path under it, `/api/v1/auth/login`, `/api/v1/auth/register`, `/api/v1/auth/refresh`, `/metrics`, `/api/v1/docs` and `/api/v1/docs/openapi.json`.

With `AUTH_SKIP_IN_DEV=true` and `NODE_ENV` other than `production`, every request runs as a development admin user with all five scopes. Only local callers can use this mode:
- The API listens on `127.0.0.1` by default. `HOST` sets another address; a non-loopback address logs a warning at start.
- The `Host` header must be `localhost`, `127.0.0.1` or `::1`, or a name listed in `AUTH_SKIP_ALLOWED_HOSTS` (comma-separated). Otherwise the request gets `403 {"error": "Forbidden", "message": "AUTH_SKIP_IN_DEV accepts only requests to localhost (Host: <host>); set AUTH_SKIP_ALLOWED_HOSTS to allow another name"}`.
- A browser `Origin` must be in `CORS_ORIGIN` or have a loopback host name (any port). Otherwise: `403` `Origin <origin> is not allowed while AUTH_SKIP_IN_DEV is on`.
- Requests without `Origin` (CLI, MCP, curl) are accepted. WebSocket upgrades get the same checks.

The development user id is `00000000-0000-0000-0000-000000000000`. `GET /auth/api-keys` returns an empty list. `POST /auth/api-keys` returns `400 {"statusCode": 400, "error": "Bad Request", "message": "API keys need a real user; dev mode has none"}`.

Outside production the `CORS_ORIGIN` default is `http://localhost:4200,http://127.0.0.1:4200`. `CORS_ORIGIN=*` sends `Access-Control-Allow-Origin: *` without credentials.

A missing or invalid credential returns `401 {"error": "Unauthorized", "message": "..."}`. A missing role or scope returns `403 {"error": "Forbidden", "message": "..."}`.

The scopes are `read`, `write`, `delete`, `admin` and `host`. The `admin` scope satisfies every scope. The first row that matches a request applies:

| Request | Needs |
|---------|-------|
| `/auth/users`, and `/audit` with every path under it except `/audit/my-activity` | role `admin` and the `admin` scope |
| `GET /audit/my-activity` | `read` |
| `/auth/me`, `/auth/logout`, `/auth/api-keys` | a login only; with an API key, `GET /auth/api-keys` needs `read` and `POST /auth/api-keys` needs `admin` |
| `GET`, `HEAD`, `OPTIONS` | `read` |
| `POST /plans/validate`, `POST /reports/executions/{id}/reports` | `read` |
| Other `POST`, `PUT`, `PATCH` | `write` |
| `DELETE` | `delete` |

`POST /plans/execute` with an enabled `shell-command`, `docker-run`, `docker-stop`, `k8s-pod`, `script-sampler`, `jsr223-*`, `postgresql-request`, `yugabyte-request`, `database-request` or `jdbc-request` node, and `POST /test/node` for one of these types, also need `host`. DB samplers run with the API server's network access, so they need `host`. Queries to the TestCraft database itself need `admin`.

| Role | Scopes |
|------|--------|
| `admin` | `read`, `write`, `delete`, `admin`, `host` |
| `user` | `read`, `write`, `delete`; also `host` when `AUTH_USER_HOST_ACCESS=true` |
| `viewer` | `read` |

A JWT gets the scopes of the user's current role. An API key works with those of its scopes that the owner's current role still grants.

---

## Test Plans

Plan ids are UUIDs. `version` is a number that starts at 1 and increases with each content update.

Several endpoints take a plan as one of these body fields:

| Field | Type | Description |
|-------|------|-------------|
| `plan` | object | Plan as JSON (the `testcraft.plan` object) |
| `hoconContent` | string | Plan as HOCON text |
| `planId` | string | Id of a stored plan (validate and execute only) |

If none is given, the response is `400 {"error": "Give one of: plan (JSON object), hoconContent (text) or planId"}`. HOCON that does not parse returns `400 {"error": "Failed to parse HOCON", "details": "..."}`. A plan that fails validation returns `400 {"error": "Validation failed", "errors": [...], "warnings": [...]}`. An unknown or malformed `planId` returns 404. A server failure, such as a database error, returns 500 with the same `error` and `details` fields.

`tags` on create, `nameOverride` and `tags` on import, and `name`, `description` and `tags` on update are written into the stored HOCON text, so exports, runs and clones carry them.

### Create Test Plan

```http
POST /plans
Content-Type: application/json

{
  "plan": { "name": "API Tests", "nodes": [ ... ] },
  "tags": ["api"]
}
```

`hoconContent` can replace `plan`.

**Response:** `201 Created`
```json
{
  "id": "3f6c1a2e-8b4d-4c1e-9a7f-2d5e6b7c8a90",
  "name": "API Tests",
  "version": 1,
  "tags": ["api"],
  "nodeCount": 15,
  "createdAt": "2024-01-15T10:30:00Z",
  "updatedAt": "2024-01-15T10:30:00Z"
}
```

### Import Test Plan

Import a HOCON test plan to the server.

```http
POST /plans/import
Content-Type: application/json

{
  "hoconContent": "testcraft { plan { ... } }",
  "nameOverride": "Custom Name",
  "tags": ["api", "integration"]
}
```

**Response:** `201 Created`
```json
{
  "id": "3f6c1a2e-8b4d-4c1e-9a7f-2d5e6b7c8a90",
  "name": "Test Plan Name",
  "version": 1,
  "tags": ["api", "integration"],
  "nodeCount": 15,
  "createdAt": "2024-01-15T10:30:00Z"
}
```

`"save": false` parses and validates only. It returns `200 {"name", "nodeCount", "warnings", "plan"}`, with `nameOverride` and `tags` applied to `plan`, and stores nothing.

### Import JMeter Plan

Convert a JMeter `.jmx` file to a TestCraft plan.

```http
POST /plans/import-jmx
Content-Type: application/json

{
  "jmxContent": "<?xml version=\"1.0\"?><jmeterTestPlan>...</jmeterTestPlan>",
  "name": "Imported Plan",
  "save": true,
  "tags": ["jmeter"],
  "files": { "users.csv": "id,name\n1,alice" }
}
```

`jmxContent` is required. `save` defaults to `true`. `files` maps file names used by CSV Data Set elements to their content.

`stats` holds `elements`, `imported`, `skipped` and `byType`. `elements` equals `imported + skipped`. The elements below an element that is not imported count as skipped.

**Response:** `201 Created` when saved, `200 OK` when `save` is `false` (no `id`).
```json
{
  "id": "3f6c1a2e-8b4d-4c1e-9a7f-2d5e6b7c8a90",
  "name": "Imported Plan",
  "plan": { ... },
  "hoconContent": "testcraft { plan { ... } }",
  "warnings": [],
  "stats": { ... }
}
```

A missing `jmxContent` or a file that cannot be converted returns 400.

### Export Test Plan

Export a test plan to HOCON format.

```http
GET /plans/{id}/export
GET /plans/{id}/export?format=hocon
```

**Response:**
```json
{
  "id": "3f6c1a2e-8b4d-4c1e-9a7f-2d5e6b7c8a90",
  "name": "Test Plan Name",
  "version": 1,
  "hoconContent": "testcraft { plan { ... } }"
}
```

With `format=hocon` the response is the HOCON text as `text/plain` with a `.conf` attachment header. An unknown or malformed id returns 404.

### List Test Plans

```http
GET /plans?page=1&limit=20&search=api&tags=integration,api
```

**Query Parameters:**
| Parameter | Type | Description |
|-----------|------|-------------|
| `page` | number | Page number (default: 1) |
| `limit` | number | Items per page (default: 20, max: 200) |
| `search` | string | Case-insensitive search in name/description |
| `tags` | string | Comma-separated tags, or repeat the parameter |

Results are sorted by `updatedAt`, newest first.

**Response:**
```json
{
  "items": [
    {
      "id": "3f6c1a2e-8b4d-4c1e-9a7f-2d5e6b7c8a90",
      "name": "API Tests",
      "description": "Comprehensive API test suite",
      "version": 1,
      "tags": ["api", "integration"],
      "createdAt": "2024-01-15T10:30:00Z",
      "updatedAt": "2024-01-15T10:30:00Z"
    }
  ],
  "total": 42,
  "page": 1,
  "limit": 20,
  "totalPages": 3
}
```

### Get Test Plan

```http
GET /plans/{id}
```

**Response:**
```json
{
  "id": "3f6c1a2e-8b4d-4c1e-9a7f-2d5e6b7c8a90",
  "name": "API Tests",
  "description": "Comprehensive API test suite",
  "version": 1,
  "tags": ["api", "integration"],
  "variables": { ... },
  "settings": { ... },
  "nodes": [ ... ],
  "nodeCount": 15,
  "createdAt": "2024-01-15T10:30:00Z",
  "updatedAt": "2024-01-15T10:30:00Z"
}
```

The response has every top-level plan key (for example `author`, `environments`, `connections`). The fields above win on a name clash.

An unknown or malformed id returns 404. A stored plan that no longer parses returns 500.

### Update Test Plan

```http
PUT /plans/{id}
Content-Type: application/json

{
  "hoconContent": "testcraft { plan { ... } }",
  "name": "Updated Name",
  "description": "Updated description",
  "tags": ["new-tag"]
}
```

All fields are optional. `plan` can replace `hoconContent`. New content stores a new version. `name`, `description` and `tags` alone rewrite the HOCON text of the current version and keep its number. `"description": ""` clears the description. Concurrent updates are applied one after the other: each content update gets its own version, and a name, description or tags update keeps the current version.

`expectedVersion` (optional) is the version the client loaded. When the stored version differs, the call returns `409 {"statusCode": 409, "error": "Conflict", "message": "The plan changed since you loaded it (now version N)", "currentVersion": N}` and changes nothing. A value that is not a positive integer returns 400.

**Response:**
```json
{
  "id": "3f6c1a2e-8b4d-4c1e-9a7f-2d5e6b7c8a90",
  "name": "Updated Name",
  "version": 2,
  "tags": ["new-tag"],
  "updatedAt": "2024-01-15T11:00:00Z"
}
```

An unknown or malformed id returns 404.

### Plan Version History

```http
GET /plans/{id}/history
```

**Response:** one entry per stored version, newest first.
```json
{
  "planId": "3f6c1a2e-8b4d-4c1e-9a7f-2d5e6b7c8a90",
  "versions": [
    {
      "version": 2,
      "updatedAt": "2024-01-15T11:00:00Z",
      "updatedBy": "api-user",
      "hoconContent": "testcraft { plan { ... } }"
    }
  ]
}
```

`updatedBy` is the email of the caller who created that version (`api-user` when the request has no user). A name, description or tags update does not change it.

An unknown or malformed id returns 404. Version history needs the database. With the file storage fallback `versions` is empty.

### List Tags

```http
GET /plans/tags
```

**Response:**
```json
{ "tags": ["api", "integration"] }
```

### Delete Test Plan

```http
DELETE /plans/{id}
```

**Response:** `204 No Content`. An unknown or malformed id returns 404.

### Validate Test Plan

Validate a test plan without saving.

```http
POST /plans/validate
Content-Type: application/json

{
  "hoconContent": "testcraft { plan { ... } }",
  "environment": "staging",
  "variables": {
    "API_KEY": "test-key"
  }
}
```

`plan` or `planId` can replace `hoconContent`. `environment` defaults to `default`.

**Response:**
```json
{
  "valid": true,
  "errors": [],
  "warnings": [],
  "executionPlan": {
    "name": "Test Plan",
    "description": "...",
    "environment": "staging",
    "nodeCount": 15,
    "nodes": [
      { "id": "node-1", "type": "http-request", "name": "GET Users" }
    ],
    "variables": {
      "defined": ["baseUrl", "timeout"],
      "provided": ["API_KEY"],
      "missing": []
    },
    "warnings": []
  }
}
```

When the plan cannot be read, the response uses the status of the input error (400 or 404) with `{"valid": false, "errors": [...], "warnings": [...]}`.

Warnings also cover:
- `http-request` with no `url` or `serverName` and no enabled `http-request-defaults` in its scope
- `shell-command` without `command`, or with an unknown config key (known keys: `command`, `arguments`, `environmentVariables`, `workingDirectory`, `timeout`, `checkReturnCode`, `expectedReturnCode`)
- `docker-run` without `imageName`
- `graphql-request` without `endpoint`
- `tcp-sampler` without `server`
- a thread group below the top level
- `jdbc-request` whose `connectionRef` names no enabled `jdbc-connection-config`, when the request has no `url` or `host` and the plan has no `context-setup`
- a repeated node id: `Duplicate node id "X": the repeat runs as "X~2" (then ~3, ...) with its own state; give each node its own id`
- the run limits, for literal thread and loop values: `Thread group "x" will run about N steps; a run stops at 10000` and `The plan asks for N threads; the limit is 200; the run will fail`
- a boolean field with a value that is not a boolean: `<where>: <key> = <value> is not a boolean; the run uses <default>. Use true or false.` A string `enabled` value: `Node "x": enabled = "false" is a string; the node stays enabled. Use enabled = false.`
- an unknown response-assertion `testField` or `testType`, or throughput-controller `style`
- an invalid JSONPath: `JSON extractor "x": invalid JSONPath "..." (<problem>); the step will fail` (also for `JSON assertion`)
- a node that needs the `host` scope when the caller lacks it: `Node "<name>" (<type>) needs the "host" scope; running this plan with the current credential will be refused (403)`

Disabled nodes, and nodes under a disabled parent, get none of the "the step will fail" warnings. The alias types `yugabyte-request` and `database-request` are accepted.

`variables.missing` leaves out variables that enabled nodes define: CSV data set columns, user-defined variables, the `variableName` of counters, random variables and extractors (also json-extractor `extra`), `refName`, and the `_1`, `_matchNr`, `_ALL` and `_g1` forms of these names.

### Execute Test Plan

Start a plan run. The run continues in the background.

```http
POST /plans/execute
Content-Type: application/json

{
  "hoconContent": "testcraft { plan { ... } }",
  "environment": "staging",
  "variables": {
    "API_KEY": "test-key"
  }
}
```

`plan` or `planId` can replace `hoconContent`. `variables` override plan variables and are also the properties that `__P()` reads. `environment` is a label stored with the run. It does not apply an `environments` block from the plan.

A plan with an enabled `shell-command`, `docker-run`, `docker-stop`, `k8s-pod`, `script-sampler`, `jsr223-*`, `postgresql-request`, `yugabyte-request`, `database-request` or `jdbc-request` node needs the `host` scope. Without it, the call returns `403 {"error": "Forbidden", "message": "Node \"<name>\" (<type>) needs the \"host\" scope"}`.

When `PLAN_MAX_CONCURRENT_RUNS` (default 20) runs are running, the call returns `429` with `Retry-After: 5` and `{"error": "Too Many Requests", "message": "20 plan runs are already running (PLAN_MAX_CONCURRENT_RUNS); wait for one to end"}`.

Execute runs the validator and repeats its warnings as `Plan check: ...` run warnings, without the missing-version warning. Validation errors do not block the run.

When sampler errors show that the API host ran out of a resource (EMFILE, ENFILE, EADDRNOTAVAIL or ENOBUFS, with no response), each such step error starts with `TestCraft host resource limit (CODE), not a response from the system under test: `. The run result is `error`, with the warning `Host resource limit reached on the TestCraft server (CODE); N steps could not send their request`.

**Response:** `202 Accepted`
```json
{
  "executionId": "exec-1705314600000-a1b2c3",
  "status": "running",
  "planName": "Test Plan",
  "nodeCount": 15,
  "environment": "staging",
  "streamUrl": "/api/v1/executions/exec-1705314600000-a1b2c3/stream"
}
```

### List Plan Runs

```http
GET /plans/executions
```

Lists plan runs started since the server started, newest first.

**Response:**
```json
{
  "items": [
    {
      "executionId": "exec-1705314600000-a1b2c3",
      "planId": "3f6c1a2e-8b4d-4c1e-9a7f-2d5e6b7c8a90",
      "planVersion": 3,
      "planName": "Test Plan",
      "status": "completed",
      "result": "success",
      "startTime": "2024-01-15T10:30:00Z",
      "endTime": "2024-01-15T10:35:00Z",
      "totalTests": 15,
      "passed": 15,
      "failed": 0,
      "skipped": 0
    }
  ]
}
```

### Get Run Status

```http
GET /executions/{executionId}
```

Returns a code execution record (see [Code Execution](#code-execution)) when the id belongs to one. Otherwise it returns the plan run status:

```json
{
  "executionId": "exec-1705314600000-a1b2c3",
  "planId": "3f6c1a2e-8b4d-4c1e-9a7f-2d5e6b7c8a90",
  "planVersion": 3,
  "planName": "Test Plan",
  "environment": "staging",
  "status": "completed",
  "result": "success",
  "warnings": [],
  "totalTests": 15,
  "passed": 15,
  "failed": 0,
  "skipped": 0,
  "duration": 5000,
  "startTime": "2024-01-15T10:30:00Z",
  "endTime": "2024-01-15T10:30:05Z",
  "results": [
    {
      "nodeId": "node-1",
      "nodeName": "GET Users",
      "nodeType": "http-request",
      "status": "passed",
      "duration": 150,
      "responseTime": 150,
      "assertions": [],
      "output": { ... }
    }
  ]
}
```

`error` (top level and per result) is present only when set. `warnings` holds up to 20 distinct warning and error log messages. An unknown id returns 404.

`status` is the run lifecycle: `running`, `completed` (the run reached its end, also when steps failed or "stop on error" stopped it), `failed` (the run stopped with an error) or `cancelled`. `result` is the verdict: `success` (no step failed and at least one passed), `failed`, `cancelled` or `error`. It is absent while the run is running. Use `result` to decide pass or fail.

`reason` says why a finished run's `result` is not `success`: `The run was cancelled`, the run error, `N of M steps failed`, `No step passed: every step was skipped or disabled` or `No step ran`. It is absent for a success and while the run is running. `planVersion` is the stored plan version that ran, set only for a run started with `planId`. `GET /plans/executions` returns the same `planVersion`, `result` and `reason` fields.

`totalTests` counts samples: recorded steps that are not a transaction-controller parent (`generateParentSample = false`), not skipped, and not the synthetic `run` step. `passed`, `failed` and `errors` count samples only. `skipped` is separate and not in `totalTests`. `transactions` (the number of transaction parents) is present when there are any.

### Cancel Run

```http
POST /executions/{executionId}/cancel
```

**Response:** `202 Accepted`
```json
{ "executionId": "exec-1705314600000-a1b2c3", "status": "cancelling" }
```

The body is optional. Cancel stops the HTTP, GraphQL, WebSocket and SQL work in progress. The first cancel stops the main phase; the teardown still runs. A cancel during the teardown returns `202 {"executionId": "...", "status": "teardown", "message": "Teardown is running; send {\"force\": true} to stop it"}` and does not stop it. `{"force": true}` also stops a running teardown. `force` must be `true` or `false` (else 400).

An unknown id returns 404. A finished run returns `409 {"error": "Execution already finished (<status>)"}`.

### Get Run Report

```http
GET /executions/{executionId}/report?format=junit
```

`format` is `json` (default), `junit`, `html`, `markdown` or `csv`. The response is the report body with a matching `Content-Type`. An unknown format returns `400 {"statusCode": 400, "error": "Bad Request", "message": "Unknown format \"<x>\"; use one of json, junit, html, markdown, csv"}`, an unknown id returns 404, and a run that is still running returns 409.

Run warnings (for example a loop cap or loops 0) are in the JSON `logs`, the HTML log section, JUnit `system-out`, and a Markdown "Warnings" section. The CSV export has step rows only.

### Clone Test Plan

```http
POST /plans/{id}/clone
Content-Type: application/json

{
  "name": "Cloned Plan Name"
}
```

The body is optional. Without `name` the clone is named `<original name> (copy)`. The new name, and the original's stored tags and description, are written into the clone's HOCON.

**Response:** `201 Created`
```json
{
  "id": "7a1d9c3b-2e4f-4b6a-8c0d-1e2f3a4b5c6d",
  "name": "Cloned Plan Name",
  "clonedFrom": "3f6c1a2e-8b4d-4c1e-9a7f-2d5e6b7c8a90"
}
```

An unknown or malformed id returns 404.

---

## Context Management

Contexts live in server memory. Every route except create returns `404 {"error": "Context not found", "executionId": "..."}` when the context does not exist.

### Create Execution Context

```http
POST /executions/{executionId}/context
```

**Response:** `201 Created`. An existing context returns 409.
```json
{
  "executionId": "exec-abc123",
  "created": true
}
```

### Get Execution Context

```http
GET /executions/{executionId}/context
```

**Response:**
```json
{
  "variables": [
    { "name": "userId", "value": "123", "scope": "plan", "type": "string" },
    { "name": "authToken", "value": "********", "scope": "global", "type": "string" }
  ],
  "connections": [
    { "id": "conn-abc", "type": "postgresql", "host": "localhost", "port": 5432, "database": "testdb" }
  ],
  "logs": [ ... ]
}
```

### Set Variable

```http
POST /executions/{executionId}/context/variables
Content-Type: application/json

{
  "name": "userId",
  "value": "12345",
  "scope": "plan",
  "sensitive": false,
  "type": "string"
}
```

`scope` is `global`, `plan` (default), `node` or `thread`.

**Response:**
```json
{
  "success": true,
  "name": "userId",
  "scope": "plan"
}
```

### Get Variable

```http
GET /executions/{executionId}/context/variables/{name}?scope=plan
```

**Response:**
```json
{
  "name": "userId",
  "value": "12345"
}
```

A missing variable returns 404.

### Get All Variables

```http
GET /executions/{executionId}/context/variables?scope=plan&masked=true
```

**Response:**
```json
{
  "scope": "plan",
  "variables": {
    "userId": "12345",
    "authToken": "********"
  }
}
```

`masked` defaults to `true`. Without `scope` the response has one object per scope: `{"global": {...}, "plan": {...}, "node": {...}, "thread": {...}}`.

### Register Database Connection

```http
POST /executions/{executionId}/context/connections
Content-Type: application/json

{
  "type": "postgresql",
  "host": "localhost",
  "port": 5432,
  "database": "testdb",
  "username": "user",
  "password": "secret123",
  "options": {
    "pool_size": 5
  }
}
```

`type` is `postgresql`, `mysql`, `mongodb`, `redis` or `yugabyte`.

**Response:** `201 Created`. `connectionId` is a UUID.
```json
{
  "connectionId": "conn-abc123",
  "type": "postgresql",
  "host": "localhost",
  "port": 5432,
  "database": "testdb"
}
```

### Get Connection

```http
GET /executions/{executionId}/context/connections/{connectionId}
```

**Response:**
```json
{
  "id": "conn-abc123",
  "type": "postgresql",
  "host": "localhost",
  "port": 5432,
  "database": "testdb",
  "username": "user",
  "createdAt": "2024-01-15T10:30:00Z"
}
```

### Get Connection String

```http
GET /executions/{executionId}/context/connections/{connectionId}/string
```

**Response:**
```json
{
  "connectionString": "postgresql://user:****@localhost:5432/testdb"
}
```

### Generate Code Injection

Generate code with context variables for a specific language.

```http
POST /executions/{executionId}/context/code-injection
Content-Type: application/json

{
  "language": "python",
  "variables": ["userId", "authToken"],
  "connectionIds": ["conn-abc123"]
}
```

**Response:**
```json
{
  "language": "python",
  "code": "# === TestCraft Context Injection ===\nimport os\n\n# Context Variables\nuserId = \"12345\"\nauthToken = \"secret-token\"\n\n# Database Connections\nconn_abc123_config = {\n    \"host\": \"localhost\",\n    \"port\": 5432,\n    ...\n}\n# === End Context Injection ==="
}
```

### Create Snapshot

```http
POST /executions/{executionId}/context/snapshots
```

**Response:** `201 Created`
```json
{
  "snapshotId": "snap-123abc"
}
```

### Restore Snapshot

```http
POST /executions/{executionId}/context/snapshots/{snapshotId}/restore
```

**Response:**
```json
{
  "restored": true,
  "snapshotId": "snap-123abc"
}
```

An unknown snapshot id returns 404.

### Get Logs

```http
GET /executions/{executionId}/context/logs?level=info&nodeId=node-1&limit=100
```

`limit` keeps the last N entries.

**Response:**
```json
{
  "count": 50,
  "logs": [
    {
      "timestamp": "2024-01-15T10:30:00Z",
      "level": "info",
      "nodeId": "node-1",
      "nodeName": "GET Users",
      "message": "Request completed in 150ms",
      "data": { "statusCode": 200 }
    }
  ]
}
```

### Delete Context

```http
DELETE /executions/{executionId}/context
```

**Response:**
```json
{
  "deleted": true,
  "executionId": "exec-abc123"
}
```

---

## Reporting

Reporting routes live under `/reports`. Records are kept in server memory. Each plan run is recorded here when it finishes. Routes that read a record return `404 {"error": "Execution not found", "executionId": "..."}` for an unknown id.

There are two kinds of records. A plan-run record is read-only: start, step and complete calls for its id return `409 {"error": "Conflict", "message": "Execution <id> is a plan run; its results are read-only"}`. An external record is one created through the start or step routes. Its id cannot start with `exec-`, which is kept for plan runs (`400`). The server keeps the newest 200 external records and removes the oldest first. External records never remove plan-run records.

### List Recorded Executions

```http
GET /reports/executions?page=1&pageSize=20&planId=...&status=failed&dateFrom=2024-01-01&dateTo=2024-01-31&search=api
```

`status=all` disables the status filter. `search` matches the plan name or the execution id. Results are sorted by start time, newest first.

`page` is 1 to 1000000 (default 1). `pageSize` is 1 to 200 (default 20). `status` is `success`, `failed`, `aborted`, `error`, `empty`, `running` or `all`. `dateFrom` and `dateTo` are ISO dates (`YYYY-MM-DD`) or date-times. A date-only `dateTo` includes that whole UTC day. An invalid value, or `dateFrom` after `dateTo`, returns `400` with `"message": "<field>: <reason>"`. `counts` gives the runs per status of the filtered set across all pages.

**Response:**
```json
{
  "executions": [
    {
      "id": "exec-1705314600000-a1b2c3",
      "planId": "3f6c1a2e-8b4d-4c1e-9a7f-2d5e6b7c8a90",
      "planName": "API Tests",
      "environment": "staging",
      "status": "failed",
      "startTime": "2024-01-15T10:30:00Z",
      "endTime": "2024-01-15T10:35:00Z",
      "duration": 300000,
      "totalTests": 14,
      "passed": 13,
      "failed": 1,
      "skipped": 1,
      "errors": 0
    }
  ],
  "total": 1,
  "page": 1,
  "pageSize": 20,
  "totalPages": 1,
  "counts": { "success": 0, "failed": 1, "aborted": 0, "error": 0, "empty": 0, "running": 0 }
}
```

### Generate Report

```http
GET /reports/executions/{executionId}/report?format=junit
```

**Query Parameters:**
| Parameter | Type | Description |
|-----------|------|-------------|
| `format` | string | `junit`, `html`, `json` (default), `markdown`, `csv` |

The route also accepts `includeLogs`, `includeMetrics` and `maskSensitive`, but ignores them.

**Response:** Report content with the matching Content-Type and a `Content-Disposition: attachment; filename="report-<executionId>.<ext>"` header. An unknown format returns `400 {"statusCode": 400, "error": "Bad Request", "message": "Unknown format \"<x>\"; use one of json, junit, html, markdown, csv"}`.

### Generate Multiple Reports

```http
POST /reports/executions/{executionId}/reports
Content-Type: application/json

{
  "formats": ["junit", "html", "json"]
}
```

**Response:**
```json
{
  "executionId": "exec-abc123",
  "formats": ["junit", "html", "json"],
  "reports": {
    "junit": "<?xml version=\"1.0\"?>...",
    "html": "<!DOCTYPE html>...",
    "json": "{ \"id\": \"exec-abc123\", ... }"
  }
}
```

`formats` must be a non-empty array (else 400). An unknown format returns 400 with the same message as Generate Report.

### Get Summary

Quick execution overview without full report.

```http
GET /reports/executions/{executionId}/summary
```

`status` is the run's report status (`success`, `failed`, `error` or `aborted`), the same as in the list and the reports. For an execution recorded without a status, it is computed from the steps: `error`, `failed`, `empty` (no steps) or `success`.

**Response:**
```json
{
  "executionId": "exec-abc123",
  "planName": "API Tests",
  "environment": "staging",
  "startTime": "2024-01-15T10:30:00Z",
  "endTime": "2024-01-15T10:35:00Z",
  "duration": 300000,
  "totalTests": 14,
  "passed": 13,
  "failed": 1,
  "skipped": 1,
  "errors": 0,
  "status": "failed"
}
```

`totalTests`, `passed`, `failed`, `errors` and `skipped` follow the counting rule in [Get Run Status](#get-run-status). The report summary has `transactions: {total, failed, meanResponseTime, p90ResponseTime}` when the run has transaction parents. JUnit and CSV keep the synthetic `run` row. JUnit leaves out transaction parents; its `tests` count is samples plus skipped steps plus the `run` testcase.

### Start Execution Recording

```http
POST /reports/executions/{executionId}/start
Content-Type: application/json

{
  "planName": "API Tests",
  "environment": "staging",
  "variables": { "key": "value" },
  "planId": "plan-123abc",
  "planVersion": "1.0",
  "gitCommit": "abc123",
  "gitBranch": "main",
  "buildNumber": "42"
}
```

**Response:** `201 Created`. An existing id returns 409. An id that starts with `exec-` returns 400. The route stores `planName`, `planId`, `planVersion`, `gitCommit`, `gitBranch`, `buildNumber`, `environment` and `variables`. The list, the summary and the reports return them. A field with a wrong type returns 400.
```json
{
  "executionId": "exec-abc123",
  "started": true,
  "startTime": "2024-01-15T10:30:00Z"
}
```

### Record Step Result

```http
POST /reports/executions/{executionId}/steps
Content-Type: application/json

{
  "id": "step-1",
  "name": "GET Users",
  "type": "http-request",
  "status": "passed",
  "startTime": "2024-01-15T10:30:00Z",
  "endTime": "2024-01-15T10:30:01Z",
  "duration": 150,
  "assertions": [
    { "name": "Status 200", "type": "status", "passed": true }
  ],
  "metrics": {
    "responseTime": 150,
    "bytesReceived": 1024
  },
  "logs": [
    { "timestamp": "2024-01-15T10:30:00Z", "level": "info", "message": "Request sent" }
  ]
}
```

An unknown id creates a new record with plan name `Unknown`.

Required fields: `id` (1 to 200 characters), `name` (1 to 500 characters) and `status` (`passed`, `failed`, `skipped` or `error`). `type` defaults to `external`, `startTime` to now, `assertions` and `logs` to `[]`, and a log entry's `level` to `info`. `metrics` takes `responseTime`, `throughput`, `bytesReceived`, `bytesSent` and `custom`; its start time is the step's `startTime`. `output` is a string and `error` is `{"message": "...", "type": "..."}`. Other fields are dropped.

Errors:
- `400` with the field path in `message` (for example `status: Invalid enum value...`) when the body does not match.
- `413` when `output` is longer than 65 536 characters.
- `409` when the record already has 10 000 steps.
- `409` for a plan-run record and `400` for a new id that starts with `exec-` (see [Reporting](#reporting)).

**Response:** `201 Created`
```json
{
  "recorded": true,
  "stepId": "step-1",
  "totalSteps": 5
}
```

### Complete Execution

```http
POST /reports/executions/{executionId}/complete
```

An unknown id returns 404. A plan-run record returns 409.

**Response:**
```json
{
  "executionId": "exec-abc123",
  "completed": true,
  "endTime": "2024-01-15T10:35:00Z",
  "summary": {
    "totalTests": 15,
    "passed": 13,
    "failed": 1,
    "skipped": 1,
    "status": "failed",
    "duration": 300000
  }
}
```

### Get All Steps

```http
GET /reports/executions/{executionId}/steps?status=failed
```

**Response:**
```json
{
  "executionId": "exec-abc123",
  "count": 1,
  "steps": [
    {
      "id": "step-3",
      "name": "Create Order",
      "type": "http-request",
      "status": "failed",
      ...
    }
  ]
}
```

---

### Delete Execution Data

```http
DELETE /reports/executions/{executionId}
```

**Response:** `204 No Content`. An unknown id returns 404. A plan run that is still running returns `409 {"error": "Conflict", "message": "Execution <id> is still running; cancel it first"}`. Deleting a finished plan run also removes it from `GET /plans/executions`.

---

## AI Services

The API has two AI routes. The provider is set with `AI_PROVIDER` (`anthropic`, the default, or `openai` for any OpenAI-compatible server), `AI_API_KEY`, `AI_BASE_URL` and `AI_MODEL`. AI routes have their own rate limit (`AI_RATE_LIMIT_MAX` requests per `AI_RATE_LIMIT_WINDOW_MS`, per user or IP).

### AI Status

```http
GET /ai/status
```

**Response:**
```json
{ "configured": true, "provider": "anthropic", "model": "claude-opus-5-5" }
```

When no provider is configured the response is `{"configured": false}`.

### Chat

```http
POST /ai/chat
Content-Type: application/json

{
  "messages": [
    { "role": "user", "content": "Write an assertion for a 201 response" }
  ],
  "system": "You are a test engineer.",
  "maxTokens": 1024
}
```

`messages` needs at least 1 entry. `role` is `user` or `assistant`. `system` and `maxTokens` (max 64000) are optional.

**Response:**
```json
{ "content": "...", "model": "claude-opus-5-5", "provider": "anthropic" }
```

An invalid body returns `400 {"error": "Invalid request", "details": [...]}`. No configured provider returns 503. A failed provider call returns 502.

---

## Code Execution

These routes run source code in a language runner (Kubernetes pod).

### Execute Code

```http
POST /executions
Content-Type: application/json

{
  "language": "python",
  "code": "print('hello')",
  "timeout": 30,
  "inputs": { "name": "value" },
  "useWarmPool": true,
  "dependencies": { ... }
}
```

`language` is `java`, `python`, `csharp`, `javascript`, `typescript`, `go`, `rust`, `ruby`, `php` or `kotlin`. `code` is 1 to 1000000 characters. `timeout` is in seconds, from 1 to `MAX_TIMEOUT` (default 300). `useWarmPool` defaults to `true`.

The request waits for the result. `POST /executions/sync` takes the same body and returns the same result.

**Response:**
```json
{
  "executionId": "...",
  "status": "success",
  "language": "python",
  "output": "hello\n",
  "exitCode": 0,
  "duration": 412,
  "podName": "runner-python-..."
}
```

`status` is `success`, `error` or `timeout`. An invalid or missing body returns `400 {"error": "Validation error", "details": [...]}`. Any other failure returns `500 {"error": "Internal server error", "message": "..."}`, and the stored record is marked failed.

### List Code Executions

```http
GET /executions
```

**Response:** `{"executions": [...]}` with the last 100 code executions.

### Run Language Self-Test

```http
POST /executions/test/{language}
```

Runs a built-in test program. **Response:** the execution result plus `"testResult": "passed"` or `"failed"`. An unsupported language returns 400.

---

## Node Testing

### Test One Node

```http
POST /test/node
Content-Type: application/json

{
  "nodeType": "http-request",
  "config": { ... },
  "inputs": { ... }
}
```

**Response:**
```json
{
  "nodeType": "http-request",
  "status": "success",
  "output": { ... },
  "duration": 120,
  "extractedValues": { ... },
  "logs": [ ... ]
}
```

A missing `nodeType` returns 400. A `shell-command`, `docker-run`, `docker-stop`, `k8s-pod`, `script-sampler`, `jsr223-*`, `postgresql-request`, `yugabyte-request`, `database-request` or `jdbc-request` node without the `host` scope returns 403. A node that throws returns 500.

### List Node Types

```http
GET /test/node-types
```

**Response:** `{"categories": [...], "nodeTypes": [{"type": "http-request", "category": "...", "planOnly": false}]}`. `planOnly: true` marks types that run only inside a plan, such as thread groups and controllers.

---

## Containers

| Method | Path | Description |
|--------|------|-------------|
| GET | `/containers/languages` | `{"languages": [...]}` with pool availability per language |
| GET | `/containers/pools` | `{"pools": {...}}` runner pool status |
| GET | `/containers/pools/{language}` | Pool status for one language. Unsupported language: 400 |
| POST | `/containers/pools/{language}/scale` | Body `{"replicas": 0-10}`. Placeholder: returns a message and does not scale |

---

## Auth

| Method | Path | Description |
|--------|------|-------------|
| POST | `/auth/login` | Body `{"email", "password"}` (password min 8). Returns `{user, ...tokens}`. Bad credentials: 401 |
| POST | `/auth/register` | Body `{"email", "name" (2-100), "password" (8-128)}`. 201. Duplicate email: 409. Returns 403 when `AUTH_ALLOW_REGISTRATION=false` (the default when `NODE_ENV=production`) |
| POST | `/auth/refresh` | Not implemented: always returns 501 |
| POST | `/auth/logout` | `{"success": true}`. Ends a JWT session. With an API key: 400; revoke a key with `DELETE /auth/api-keys/{id}` |
| GET | `/auth/me` | `{id, email, name, role, scopes, authMethod}` |
| GET | `/auth/api-keys` | `{"apiKeys": [...]}`. With an API key, needs `read` |
| POST | `/auth/api-keys` | Body `{"name", "scopes" (read, write, delete, admin, host; default ["read","write"] limited to the caller's scopes), "expiresInDays" (1-365)}`. 201 `{id, name, key, scopes, expiresAt, warning}`. The key is shown once. With an API key, needs `admin`; otherwise use a login session (403 `Create API keys with a login session (JWT) or an admin key`). Unknown scope: 400. An empty `scopes` list: 400. A scope the caller does not hold: 403 `Cannot grant scope X`. The admin scope may grant any scope |
| DELETE | `/auth/api-keys/{id}` | `{"success": true}`. An API key without `admin` can revoke only itself (403 `An API key can revoke only itself`). Unknown id: 404 |
| GET | `/auth/users` | Admin only. `{"users": [...]}` |

---

## Audit

| Method | Path | Description |
|--------|------|-------------|
| GET | `/audit` | Admin only. Query `userId`, `resource`, `action`, `startDate`, `endDate`, `limit` (1-1000), `offset` |
| GET | `/audit/resource/{resource}/{resourceId}?limit=` | Admin only. `{"logs": [...]}` |
| GET | `/audit/user/{userId}?days=` | Admin only |
| GET | `/audit/my-activity?days=` | Activity of the calling user |
| POST | `/audit/cleanup` | Admin only. Body `{"retentionDays"}`. Returns `{deleted, retentionDays}` |

---

## API Docs and Metrics

- `GET /docs/openapi.json`: OpenAPI document. It lists every route. Request and response schemas are written for the health, auth and AI routes only; the others are marked `x-generated: true`.
- `GET /docs`: API docs page.
- `GET /metrics` (outside `/api/v1`, path set by `METRICS_PATH`): Prometheus metrics.

---

## Health Check

### Basic Health

```http
GET /health
```

**Response:**
```json
{
  "status": "ok",
  "timestamp": "2024-01-15T10:30:00Z",
  "version": "1.0.0"
}
```

### Detailed Health

```http
GET /health/detailed
```

**Response:**
```json
{
  "status": "ok",
  "timestamp": "2024-01-15T10:30:00Z",
  "version": "1.0.0",
  "uptime": 3600,
  "checks": {
    "database": { "status": "ok", "latency": 5 },
    "kubernetes": { "status": "ok" },
    "runner_python": { "status": "error", "message": "No ready pods (0/2)" }
  }
}
```

`status` is `unhealthy` when the database check fails, `degraded` when another check fails, and `ok` otherwise.

### Readiness and Liveness

- `GET /health/ready`: `{"status": "ready"}`, or `503 {"status": "not_ready", "errors": [...]}`.
- `GET /health/live`: `{"status": "alive"}`.

---

## WebSocket Streams

### Execution Stream

Connect to receive real-time updates for a plan run started with `POST /plans/execute`.

```
WS /executions/{executionId}/stream
```

With authentication on, pass the credential as `?token=<JWT or API key>` or as a header. The stream closes with code 4401 when that credential stops being valid (see [Authentication](#authentication)).

On connect the server first sends the events recorded so far, then each new event. For a finished run the replay holds only the `execution:started`, `log`, `execution:error` and `execution:completed` events; the node events are dropped when the run ends. Use `GET /executions/{executionId}` for the steps of a finished run. An unknown id gets one `execution:error` frame with `"error": "Execution not found"`, then the socket closes.

The server pings every 30 s and terminates a peer that did not answer the previous ping. A consumer more than 8 MiB behind is closed with code 1013. The per-run stream closes with code 1000 after `execution:completed`. The same limits apply to `/ws`.

**Events:**

```json
// Execution started
{ "type": "execution:started", "executionId": "exec-...", "planName": "Test Plan", "planVersion": 3 }

// Node started. nodeId is the step id; sourceNodeId is the plan node id.
{
  "type": "node:started",
  "nodeId": "step-1",
  "sourceNodeId": "node-1",
  "nodeName": "GET Users",
  "nodeType": "http-request",
  "thread": "Users 1-1",
  "iteration": 1
}

// Node completed
{
  "type": "node:completed",
  "nodeId": "step-1",
  "sourceNodeId": "node-1",
  "nodeName": "GET Users",
  "nodeType": "http-request",
  "thread": "Users 1-1",
  "iteration": 1,
  "status": "passed",
  "duration": 150,
  "responseTime": 150,
  "assertions": [
    { "name": "Status 200", "passed": true, "message": "..." }
  ],
  "output": { ... },
  "extractedVariables": { ... },
  "request": { ... },
  "response": { ... }
}

// Log line. level is info, warn or debug.
{ "type": "log", "level": "warn", "message": "...", "sourceNodeId": "node-1", "thread": "Users 1-1" }

// Execution error (sent before execution:completed)
{ "type": "execution:error", "executionId": "exec-...", "error": "Connection refused" }

// Execution completed. status is success, failed, cancelled or error.
{
  "type": "execution:completed",
  "executionId": "exec-...",
  "status": "failed",
  "reason": "1 of 15 steps failed",
  "planVersion": 3,
  "totalTests": 15,
  "passed": 14,
  "failed": 1,
  "skipped": 0,
  "duration": 5000
}
```

`node:completed` `status` is `passed`, `failed` or `skipped`. `error` (a string) appears on `node:completed` and `execution:completed` only when set. On `execution:completed`, `reason` is the same as in [Get Run Status](#get-run-status) and is absent for a success. `planVersion` is present only for a run started with `planId`. The values of `thread`, `nodeId` and `output` above are illustrative.

### General Socket

```
WS /ws
```

The server sends `{"type": "connected", "timestamp": <ms>}` on connect. Client messages:

| Message | Effect |
|---------|--------|
| `{"type": "subscribe:execution", "executionId": "..."}` | Replays and streams the plan run events above, each with `executionId` added |
| `{"type": "unsubscribe:execution", "executionId": "..."}` | Stops that stream |
| `{"type": "subscribe:validation", "nodeId": "..."}` | Accepted. The server sends no validation frames |
| `{"type": "unsubscribe:validation", "nodeId": "..."}` | Accepted |
| `{"type": "ping"}` | Server replies `{"type": "pong"}` |

With authentication on, pass the credential as `?token=<JWT or API key>` or as a header.

---

## Error Responses

Route handlers return a flat error object. Extra fields depend on the route:

```json
{
  "error": "Error message",
  "details": { ... }
}
```

The rate limiter returns `429 {"error": "Too Many Requests", "message": "...", "retryAfter": <seconds>}` with a `Retry-After` header.

Errors caught by the central error handler (Zod and schema validation, unknown routes, uncaught exceptions) use the same flat shape plus `statusCode`, `code` and, for validation errors, `details`. A 5xx returns `"message": "An unexpected error occurred (request <id>)"`; the real error is in the server log under that request id. `code` is `VALIDATION_ERROR` (400), `NOT_FOUND` (404) or `INTERNAL_ERROR` (500). Other 4xx errors from Fastify keep their status and use the Fastify error code, or `BAD_REQUEST` when there is none. Examples: invalid JSON body (400, `BAD_REQUEST`), `FST_ERR_CTP_EMPTY_JSON_BODY` (400), `FST_ERR_CTP_INVALID_MEDIA_TYPE` (415) and `FST_ERR_CTP_BODY_TOO_LARGE` (413):

```json
{
  "statusCode": 400,
  "error": "Bad Request",
  "message": "Validation failed",
  "code": "VALIDATION_ERROR",
  "details": [ ... ]
}
```

### HTTP Status Codes

| Code | Description |
|------|-------------|
| 200 | Success |
| 201 | Created |
| 202 | Accepted (plan run started or cancel requested) |
| 204 | No Content |
| 400 | Bad Request or validation error |
| 401 | Unauthorized |
| 403 | Forbidden |
| 404 | Not Found |
| 409 | Conflict |
| 413 | Payload Too Large (request body, or a recorded step `output`) |
| 429 | Rate limit exceeded, or the plan run limit (`PLAN_MAX_CONCURRENT_RUNS`) |
| 500 | Internal Server Error |
| 501 | Not Implemented (`POST /auth/refresh`) |
| 502 | AI provider call failed |
| 503 | AI not configured, or service not ready |
