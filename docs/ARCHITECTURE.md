# TestCraft Architecture

## Overview

TestCraft is a visual editor and runner for JMeter-style test plans stored as HOCON. The API server runs plans in its own process and streams each step over a WebSocket. Clients are the Angular web UI, the `testcraft` CLI and an MCP server. A separate code-execution feature runs code snippets in 10 languages in Kubernetes runner pods.

## Core Principles

1. **JMeter semantics**: Thread groups, controllers, scoping, variables and `${__P(name,default)}` follow JMeter
2. **Declarative Tests**: HOCON-based test plans for human-readable configuration
3. **Optional AI**: A chat proxy to Anthropic or an OpenAI-compatible server fills node fields from a description; without a provider the AI controls are hidden
4. **Clean runs**: Cancel, timeout and failure still run teardown groups and stop the `tc-*` containers a plan started
5. **CI/CD**: The CLI `--ci` flag sets the exit code; Jenkins templates are in `jenkins/`

## System Architecture

```
┌─────────────────────────────────────────────────────────────────────────┐
│                           TestCraft Platform                            │
├─────────────────────────────────────────────────────────────────────────┤
│                                                                         │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────┐                      │
│  │   Web UI    │  │  CLI Tool   │  │ MCP Server  │                      │
│  │ (Angular 21)│  │ (testcraft) │  │   (stdio)   │                      │
│  └──────┬──────┘  └──────┬──────┘  └──────┬──────┘                      │
│         └────────────────┼────────────────┘                             │
│                          │ HTTP /api/v1 + WebSocket                     │
│  ┌───────────────────────┴────────────────────────────┐                 │
│  │            API Server (Fastify, port 3000)         │                 │
│  │  ┌─────────┐  ┌─────────┐  ┌─────────┐  ┌────────┐ │                 │
│  │  │  HOCON  │  │  Plan   │  │Reporting│  │   AI   │ │                 │
│  │  │ Parser  │  │ Runner  │  │ Engine  │  │ Proxy  │ │                 │
│  │  └─────────┘  └────┬────┘  └─────────┘  └────────┘ │                 │
│  │               ┌────┴────┐  ┌─────────┐  ┌────────┐ │                 │
│  │               │  Node   │  │ Context │  │  Code  │ │                 │
│  │               │Executor │  │ Manager │  │  Exec  │ │                 │
│  │               └────┬────┘  └─────────┘  └───┬────┘ │                 │
│  └────────────────────┼────────────────────────┼──────┘                 │
│                       │ docker CLI             │ Kubernetes API         │
│  ┌────────────────────┴─────┐  ┌───────────────┴────────────────────┐   │
│  │ tc-* containers          │  │ Runner pods (testcraft-runners):   │   │
│  │ (docker-run/docker-stop) │  │ java, python, go, ... (10 langs)   │   │
│  └──────────────────────────┘  └────────────────────────────────────┘   │
│                                                                         │
├─────────────────────────────────────────────────────────────────────────┤
│                          Data Layer                                     │
│  ┌──────────────────────────────────────────┐                           │
│  │ YugabyteDB (YSQL, port 5433): plans,     │                           │
│  │ plan versions, users, audit, rate limits │                           │
│  └──────────────────────────────────────────┘                           │
└─────────────────────────────────────────────────────────────────────────┘
```

## Directory Structure

```
test-craft-ai/
├── apps/
│   ├── api/                    # Backend API server (Fastify)
│   │   └── src/
│   │       ├── common/         # logger.ts, rate limiter, security headers
│   │       ├── config/         # Environment configuration
│   │       ├── modules/
│   │       │   ├── ai/         # AI chat proxy (status, chat)
│   │       │   ├── audit/      # Audit log
│   │       │   ├── auth/       # JWT and API key auth
│   │       │   ├── containers/ # Kubernetes runner pods
│   │       │   ├── context/    # Execution context API
│   │       │   ├── database/   # YugabyteDB client and migrations
│   │       │   ├── docs/       # OpenAPI spec
│   │       │   ├── execution/  # Code execution API (runner pods)
│   │       │   ├── health/     # Health check endpoints
│   │       │   ├── hocon/      # HOCON parser, storage, plan runner
│   │       │   ├── jmeter/     # JMX importer
│   │       │   ├── metrics/    # Prometheus metrics
│   │       │   ├── reporting/  # Report generation
│   │       │   ├── testing/    # Node executor (/test/node)
│   │       │   └── websocket/  # /ws endpoint
│   │       └── main.ts
│   ├── cli/                    # CLI tool (testcraft)
│   │   └── src/
│   │       ├── commands/       # run, validate, export, import, import-jmx, list
│   │       └── index.ts
│   ├── mcp/                    # MCP server (stdio)
│   └── web/                    # Angular web UI
├── docker/
│   ├── Dockerfile.api
│   ├── Dockerfile.ui
│   └── runners/               # Language runner images (10 languages)
│       ├── java/
│       ├── python/
│       ├── csharp/
│       └── ...
├── k8s/                       # Kubernetes manifests
│   ├── base/
│   ├── monitoring/            # Grafana dashboard JSON
│   ├── runners/
│   └── *.yaml                 # api, ui, yugabyte, ingress, secrets, ...
├── packages/
│   └── shared-types/          # Shared TypeScript types
│       └── src/
│           ├── nodes.ts       # Node type definitions
│           └── hocon-schema.ts
├── tests/
│   ├── framework/             # Node test framework (/test/node)
│   ├── samples/               # Code samples for 10 languages
│   ├── smoke-tests.hocon
│   ├── integration-tests.hocon
│   └── ...
├── examples/                  # feature-check, jmeter, sqlancer
├── scripts/                   # Dev and K8s helper scripts
├── jenkins/                   # Jenkins integration
└── docs/                      # Documentation
```

The `generation/` and `validation/` module directories exist but are empty.

## Component Details

### 1. HOCON Parser (`apps/api/src/modules/hocon/`)

Handles parsing and serialization of HOCON test plans.

**Key Files:**
- `parser.ts` - HOCON parsing and validation
- `storage.ts` - Test plan persistence
- `plan-runner.ts` - Runs a plan in the API process and emits step events
- `jmeter-functions.ts` - JMeter `${__function()}` support
- `hocon-syntax.ts` - HOCON syntax helpers
- `routes.ts` - REST API endpoints

**Features:**
- Parse HOCON syntax with variable substitution
- Validate test plan structure
- Store/retrieve plans with versioning (YugabyteDB tables `test_plans_hocon` and `test_plan_versions`)
- Export to HOCON format
- Keep plan runs in memory: the last 200 (`MAX_KEPT_RUNS` in `reporting/routes.ts`) and at most 100 000 steps over all finished runs (`MAX_KEPT_STEPS` in `plan-runner.ts`). The oldest finished runs are dropped first, from the run lookup and the reports store; a running run is never dropped. A finished run's stream replays only start, log, error and completed events. Runs are not written to the database. Step outputs of 512 characters or more in a finished run are kept deflated and inflated on read.

### 2. Context Manager (`apps/api/src/modules/context/`)

Manages execution state, variables, and database connections. Only the context API and the reporting module use it. The plan runner does not.

**Key Files:**
- `context-manager.ts` - Core context management
- `context-service.ts` - Base class for background metric services (only its types are imported; no service is started)
- `routes.ts` - REST API endpoints

**Features:**
- Variable scoping (global, plan, node, thread)
- AES-256-GCM encryption for sensitive data (`CONTEXT_ENCRYPTION_KEY`)
- Database connection management
- Code injection for multiple languages

### 3. Reporting Engine (`apps/api/src/modules/reporting/`)

Generates test reports in multiple formats.

**Key Files:**
- `types.ts` - Report type definitions
- `junit-reporter.ts` - JUnit XML generation
- `html-reporter.ts` - Interactive HTML reports
- `report-generator.ts` - Main orchestrator
- `routes.ts` - REST API endpoints

**Supported Formats:**
- JUnit XML (CI/CD compatible)
- HTML (interactive with charts)
- JSON (programmatic access)
- Markdown (documentation)
- CSV (spreadsheet export)

### 4. AI Proxy (`apps/api/src/modules/ai/`)

A chat proxy that the web UI uses to fill node fields.

**Key Files:**
- `routes.ts` - `GET /api/v1/ai/status` and `POST /api/v1/ai/chat`

**Features:**
- Providers: Anthropic (default) or any OpenAI-compatible server (`AI_PROVIDER`, `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL`)
- Returns 503 when no provider is configured and 502 when the provider call fails
- Separate rate limit (`AI_RATE_LIMIT_MAX`, `AI_RATE_LIMIT_WINDOW_MS`)

### 5. Execution Orchestrator (`apps/api/src/modules/containers/`)

Kubernetes-based code execution, used by `/api/v1/executions` and `/api/v1/containers`. Plan runs do not use it.

**Key Files:**
- `k8s-client.ts` - Kubernetes API wrapper
- `orchestrator.ts` - Pod management
- `routes.ts` - REST API endpoints

**Features:**
- Warm pool pods for fast execution
- 10 languages: java, python, csharp, javascript, typescript, go, rust, ruby, php, kotlin
- Resource limits and quotas
- Execution isolation

### 6. Logging (`apps/api/src/common/logger.ts`)

Structured logging with pino.

**Features:**
- Log levels (trace, debug, info, warn, error, fatal)
- Automatic sensitive data masking
- JSON output in production, pretty output otherwise

## API Endpoints

### Test Plans
```
POST   /api/v1/plans                     # Create plan
POST   /api/v1/plans/import              # Import HOCON plan
POST   /api/v1/plans/import-jmx          # Import JMeter .jmx plan
GET    /api/v1/plans/:id/export          # Export to HOCON
GET    /api/v1/plans                     # List plans
GET    /api/v1/plans/tags                # List tags
GET    /api/v1/plans/:id                 # Get plan details
PUT    /api/v1/plans/:id                 # Update plan
DELETE /api/v1/plans/:id                 # Delete plan
POST   /api/v1/plans/:id/clone           # Clone plan
GET    /api/v1/plans/:id/history         # Version history
POST   /api/v1/plans/validate            # Validate HOCON
```

### Plan Runs
```
POST   /api/v1/plans/execute                       # Start a run (202, returns executionId and streamUrl)
GET    /api/v1/plans/executions                    # List recent runs (in memory)
POST   /api/v1/executions/:id/cancel               # Cancel a run
GET    /api/v1/executions/:id/stream               # WebSocket event stream
GET    /api/v1/executions/:id/report?format=...    # json, junit, html, markdown or csv
```

### Context Management
```
POST   /api/v1/executions/:id/context              # Create context
GET    /api/v1/executions/:id/context              # Get context
POST   /api/v1/executions/:id/context/variables    # Set variable
GET    /api/v1/executions/:id/context/variables    # Get variables
POST   /api/v1/executions/:id/context/connections  # Register DB connection
POST   /api/v1/executions/:id/context/code-injection # Generate code
GET    /api/v1/executions/:id/context/logs         # Get logs
```

### Reporting

These routes keep an in-memory store. Each plan run is recorded there when it finishes, and plan-run records are read-only. Records posted through these routes have their own limits: 200 records and 10 000 steps each.

```
GET    /api/v1/reports/executions                  # List recorded executions
GET    /api/v1/reports/executions/:id/report       # Generate report
POST   /api/v1/reports/executions/:id/reports      # Generate multiple formats
GET    /api/v1/reports/executions/:id/summary      # Quick summary
POST   /api/v1/reports/executions/:id/steps        # Record step result
GET    /api/v1/reports/executions/:id/steps        # List step results
POST   /api/v1/reports/executions/:id/start        # Start recording
POST   /api/v1/reports/executions/:id/complete     # Complete recording
DELETE /api/v1/reports/executions/:id              # Delete recording
```

### AI
```
GET    /api/v1/ai/status                 # Provider configured or not
POST   /api/v1/ai/chat                   # Chat proxy
```

### Node Testing
```
GET    /api/v1/test/node-types           # The 59 runnable node types
POST   /api/v1/test/node                 # Run one executable node
```

### Code Execution (Kubernetes runners)
```
POST   /api/v1/executions                # Execute code (async)
POST   /api/v1/executions/sync           # Execute code and wait
GET    /api/v1/executions/:executionId   # Execution status
GET    /api/v1/executions                # List executions
POST   /api/v1/executions/test/:language # Run the sample for a language
GET    /api/v1/containers/languages      # Supported languages
GET    /api/v1/containers/pools          # Warm pool status
```

## Node Types

59 node types run. The lists live in `apps/api/src/modules/testing/executor.ts`:

- `EXECUTABLE_NODE_TYPES` (32) run on their own through `POST /api/v1/test/node`.
- `PLAN_ONLY_NODE_TYPES` (27) run only inside a plan.

`packages/shared-types/src/nodes.ts` names 101 node types. 42 of them do not run (AI nodes, Kafka, gRPC, MongoDB, Redis, listeners and others). For an unknown type, plan validation returns a warning and the run fails on that step.

### Categories:
1. **Thread groups** - setup, main, teardown
2. **Samplers** - HTTP, GraphQL, JDBC, PostgreSQL, shell command, script, TCP, WebSocket, context setup
3. **Containers** - docker-run, docker-stop, k8s-pod
4. **Controllers** - simple, loop, if, while, foreach, switch, transaction, once-only, random, random-order, interleave, runtime, throughput, parallel
5. **Timers** - constant, uniform random, gaussian random, poisson random, constant throughput
6. **Assertions** - response, JSON, JSON schema, duration, size, XPath, XML, MD5 hex, JSR223
7. **Extractors** - JSON, regex, boundary, CSS, XPath
8. **Pre/Post Processors** - JSR223 pre-processor, JSR223 post-processor
9. **Config** - HTTP request defaults, header manager, cookie manager, authorization manager, CSV data set, counter, random variable, user-defined variables, JDBC connection config

## Security Features

1. **Authentication**: JWT and API keys (prefix `tc_`); `AUTH_SKIP_IN_DEV=true` skips auth outside production and then listens on 127.0.0.1 by default and accepts only requests to localhost; scopes `read`, `write`, `delete`, `admin` and `host` are checked per route
2. **Encryption**: AES-256-GCM for context data
3. **Masking**: Automatic log sanitization
4. **Isolation**: Kubernetes pod isolation for code execution only. `shell-command` and `docker-run` nodes run on the API host.
5. **RBAC**: Kubernetes service accounts
6. **Rate limiting and audit log**: stored in the `rate_limits` and `audit_logs` tables

## CI/CD Integration

### Jenkins
- Jenkinsfile template
- Shared library (`testcraft.groovy`)
- Multibranch pipeline support

### GitHub Actions
No workflow template exists in the repository. Use `testcraft run --ci` in any CI system.

## Database Schema

YugabyteDB (YSQL). `apps/api/src/modules/database/migrations.ts` holds 15 migrations, tracked in `schema_migrations`.

Tables in use:
- `test_plans_hocon`, `test_plan_versions` - plans and versions
- `users`, `api_keys`, `revoked_tokens`, `user_sessions` - auth
- `audit_logs`, `rate_limits`

Created but not used by the code: `rag_documents` (pgvector `vector(1536)`), `test_plans`, `tree_nodes`, `test_executions`, `node_executions`, `ai_generations`, `app_metrics`. Run history is held in memory, not in the database.
