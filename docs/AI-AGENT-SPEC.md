# TestCraft AI — Complete Specification for AI Agents

> This document provides AI coding agents with everything needed to understand, modify, and extend the TestCraft AI platform. It is the authoritative reference for system architecture, data models, API contracts, conventions, and implementation details.

---

## Table of Contents

1. [System Overview](#1-system-overview)
2. [Repository Structure](#2-repository-structure)
3. [Build System & Toolchain](#3-build-system--toolchain)
4. [Shared Types — The Type System](#4-shared-types--the-type-system)
5. [API Server (Fastify)](#5-api-server-fastify)
6. [Web Frontend (Angular)](#6-web-frontend-angular)
7. [CLI Tool (Commander.js)](#7-cli-tool-commanderjs)
8. [Docker Runner Containers](#8-docker-runner-containers)
9. [Kubernetes Orchestration](#9-kubernetes-orchestration)
10. [Database (YugabyteDB)](#10-database-yugabytedb)
11. [HOCON Test Plan Format](#11-hocon-test-plan-format)
12. [AI & RAG Integration](#12-ai--rag-integration)
13. [WebSocket Protocol](#13-websocket-protocol)
14. [Execution Pipeline — End to End](#14-execution-pipeline--end-to-end)
15. [Testing Strategy](#15-testing-strategy)
16. [Security Model](#16-security-model)
17. [Configuration Reference](#17-configuration-reference)
18. [Code Conventions & Patterns](#18-code-conventions--patterns)
19. [Common Tasks for Agents](#19-common-tasks-for-agents)

---

## 1. System Overview

TestCraft AI is a visual editor and runner for test plans inspired by Apache JMeter. Users define test plans as trees of typed nodes (HTTP requests, database queries, assertions, controllers, etc.) in HOCON, in the web UI, or by importing a JMeter `.jmx` file. The API's plan runner (`modules/hocon/plan-runner.ts`) executes plans inside the API process. Separate code execution endpoints run source code in language-specific runner pods on Kubernetes. The only AI feature is a chat endpoint (`POST /api/v1/ai/chat`).

### Core Workflow

```
User creates test plan (HOCON, UI or JMX import)
  → API parses and validates the plan
  → POST /api/v1/plans/execute starts an in-memory plan run
  → Plan runner walks the tree with JMeter semantics (thread groups, controllers)
  → Each sampler runs inside the API process (fetch, pg, child_process, node:vm,
    docker CLI, or the Kubernetes API for k8s-pod nodes)
  → Extractors write variables; assertions mark pass/fail
  → Events stream over WebSocket (/api/v1/executions/:id/stream)
  → Report generator produces JUnit/HTML/JSON/Markdown/CSV output
```

### Supported Languages

Java, Python, C#, JavaScript, TypeScript, Go, Rust, Ruby, PHP, Kotlin — each has a dedicated Docker runner image.

---

## 2. Repository Structure

```
test-craft-ai/                      # npm workspace root
├── apps/
│   ├── api/                        # @testcraft/api — Fastify REST server
│   │   ├── src/
│   │   │   ├── main.ts             # Server bootstrap
│   │   │   ├── config/index.ts     # All env-var-driven configuration
│   │   │   ├── common/             # Cross-cutting: logger, error-handler, rate-limiter,
│   │   │   │                       #   security-headers, safe-regex, condition, constants
│   │   │   └── modules/            # Feature modules (see §5)
│   │   │       ├── auth/           # JWT + API key auth
│   │   │       ├── execution/      # Code execution endpoints
│   │   │       ├── containers/     # K8s orchestrator + routes
│   │   │       ├── ai/             # AI chat proxy (routes.ts only)
│   │   │       ├── hocon/          # HOCON parser, storage, plan runner, routes
│   │   │       ├── jmeter/         # JMX importer
│   │   │       ├── context/        # Execution context + variable scoping
│   │   │       ├── reporting/      # Multi-format report generation
│   │   │       ├── testing/        # Node implementations (executor.ts) + node test routes
│   │   │       ├── websocket/      # Real-time event streaming
│   │   │       ├── database/       # YugabyteDB client + migrations
│   │   │       ├── health/         # Health check
│   │   │       ├── audit/          # Audit logging
│   │   │       ├── metrics/        # Prometheus-style metrics
│   │   │       └── docs/           # OpenAPI spec generation
│   │   ├── vitest.config.ts        # Test config (globals: true, env: node)
│   │   └── Dockerfile
│   │
│   ├── web/                        # @testcraft/web — Angular 21 frontend
│   │   ├── src/app/
│   │   │   ├── app.ts / app.routes.ts / app.config.ts
│   │   │   ├── core/services/      # API, AI, state, settings, theme services
│   │   │   ├── features/
│   │   │   │   ├── editor/         # Test plan editor (tree panel, node config, execution panel)
│   │   │   │   └── reports/        # Execution results viewer
│   │   │   └── shared/             # Components, models, pipes, config
│   │   ├── angular.json
│   │   └── package.json
│   │
│   ├── cli/                        # @testcraft/cli — CLI tool ("testcraft" binary)
│   │   └── src/
│   │       ├── index.ts            # Commander.js setup
│   │       └── commands/           # run, validate, export, import, import-jmx, list
│   │
│   └── mcp/                        # MCP server exposing plans, runs and node tests as tools
│
├── packages/
│   └── shared-types/               # @testcraft/shared-types — type definitions
│       └── src/
│           ├── nodes.ts            # NodeType, NODE_CATEGORIES, node config interfaces
│           ├── index.ts            # Re-exports nodes.ts + hocon-schema.ts, and defines
│           │                       #   SupportedLanguage, TestPlan, TreeNode, Execution*, Variable, LANGUAGE_INFO
│           └── hocon-schema.ts     # HOCON schema validation types
│
├── docker/
│   ├── runners/                    # 10 language runner containers
│   │   ├── java/ python/ csharp/ javascript/ typescript/
│   │   └── go/ rust/ ruby/ php/ kotlin/
│   ├── Dockerfile.api              # API server image
│   └── Dockerfile.ui               # Frontend nginx image
│
├── k8s/                            # Kubernetes manifests
│   ├── base/                       # Namespace, RBAC, ConfigMap, pod template
│   ├── runners/                    # Runner warm-pool Deployments
│   ├── api.yaml                    # API Deployment + HPA + PDB
│   ├── yugabyte.yaml               # Database StatefulSet
│   ├── ui.yaml, ingress.yaml, network-policies.yaml, secrets.yaml, kind-config.yaml
│   ├── monitoring/                 # Grafana dashboard
│   └── kustomization.yaml          # Kustomize overlay
│
├── examples/                       # feature-check, jmeter, sqlancer example plans
├── jenkins/  scripts/  skills/
├── tests/
│   ├── framework/                  # Custom test framework (185 tests)
│   │   ├── index.ts                # Suite registry (smoke, full, samplers, etc.)
│   │   ├── test-runner.ts          # Parallel runner with retry + coverage
│   │   └── test-cases/             # 15 test-case files
│   └── samples/                    # Sample code files for each language
│
├── docker-compose.yaml             # Local dev: YugabyteDB + runner containers
├── turbo.json                      # Turborepo task definitions
├── tsconfig.json                   # Root TypeScript config
├── Makefile                        # 40+ convenience targets
├── start.py                        # Dev orchestration script
└── SPEC.md                         # Original project specification
```

---

## 3. Build System & Toolchain

### Workspace Layout

npm workspaces with Turborepo. Four apps (`api`, `web`, `cli`, `mcp`) and one shared package (`shared-types`).

### Key Commands

| Task | Command | Notes |
|------|---------|-------|
| Install all deps | `npm install` | From root |
| Build everything | `npm run build` | Turborepo respects `^build` dep order |
| Build one package | `npm run build:api` / `build:web` / `build:types` | Turbo filter |
| Start API (dev) | `npm run start:api` | `tsx watch` on port 3000 |
| Start frontend (dev) | `npm run start:web` | `ng serve` on port 4200 |
| Type check | `npm run typecheck` | All packages |
| Lint | `npm run lint` | ESLint via turbo |
| API unit tests | `npm run test:api` | Vitest |
| Single API test | `cd apps/api && npx vitest run src/__tests__/<file>.test.ts` | |
| Node integration tests | `npm run test:nodes` | Custom framework, all suites |
| Smoke tests | `npm run test:smoke` | Quick subset |
| Full test suite | `npm run test:full` | 185 tests |
| Suite-specific | `npm run test:samplers` / `test:controllers` / `test:assertions` / `test:http` | |
| DB migrations | `cd apps/api && npm run migrate` | |
| Docker infra up | `docker compose up -d yugabyte` | Port 5433 |
| Build runner images | `make docker-build` | All 10 languages |
| Clean everything | `npm run clean` | Removes all node_modules and .turbo |

### TypeScript Configuration

- Root: `target: ES2022`, `module: ESNext`, `moduleResolution: bundler`, `strict: true`
- API: `module: NodeNext`, `moduleResolution: NodeNext`, declaration maps enabled
- Path alias: `@testcraft/shared-types` → `packages/shared-types/src/index.ts`

### Turborepo Pipeline

- `build` → depends on `^build`, cached
- `test` → depends on `build`, NOT cached
- `dev` / `start` → depends on `^build`, persistent
- `lint` / `typecheck` → cached

---

## 4. Shared Types — The Type System

**Location:** `packages/shared-types/src/`

`nodes.ts` holds `NodeType`, `NODE_CATEGORIES` and the node config interfaces. `index.ts` re-exports `nodes.ts` and `hocon-schema.ts` with `export *` and also defines `SupportedLanguage`, `SUPPORTED_LANGUAGES`, `LANGUAGE_INFO`, `TestPlan`, `TreeNode`, `ExecutionRequest`, `ExecutionResult`, `Variable`, `Environment` and related types.

The union lists more types than the runner executes. The executor and plan runner accept the types in `EXECUTABLE_NODE_TYPES` and `PLAN_ONLY_NODE_TYPES` in `apps/api/src/modules/testing/executor.ts`.

### NodeType Union (101 types across 11 categories)

```typescript
export type NodeType =
  // Core (4): root, thread-group, setup-thread-group, teardown-thread-group
  // Samplers (19): http-request, jdbc-request, jms-publisher, jms-subscriber,
  //   tcp-sampler, smtp-sampler, ftp-request, ldap-request, graphql-request,
  //   grpc-request, websocket-request, kafka-producer, kafka-consumer,
  //   mongodb-request, redis-request, shell-command, script-sampler,
  //   postgresql-request, context-setup
  // Containers (3): docker-run, docker-stop, k8s-pod
  // Controllers (16): simple-controller, loop-controller, while-controller, foreach-controller,
  //   if-controller, switch-controller, transaction-controller,
  //   throughput-controller, runtime-controller, interleave-controller,
  //   random-controller, random-order-controller, once-only-controller,
  //   module-controller, include-controller, parallel-controller
  // Timers (7): constant-timer, uniform-random-timer, gaussian-random-timer,
  //   poisson-random-timer, constant-throughput-timer, precise-throughput-timer,
  //   synchronizing-timer
  // Pre-Processors (5): user-parameters, html-link-parser,
  //   http-url-rewriting-modifier, beanshell-preprocessor, jsr223-preprocessor
  // Post-Processors (8): regex-extractor, json-extractor, xpath-extractor,
  //   css-extractor, boundary-extractor, result-status-handler,
  //   beanshell-postprocessor, jsr223-postprocessor
  // Assertions (12): response-assertion, json-assertion, json-schema-assertion,
  //   xpath-assertion, duration-assertion, size-assertion, md5hex-assertion,
  //   compare-assertion, html-assertion, xml-assertion, beanshell-assertion,
  //   jsr223-assertion
  // Config Elements (13): csv-data-set, http-request-defaults,
  //   http-header-manager, http-cookie-manager, http-cache-manager,
  //   http-authorization-manager, jdbc-connection-config, keystore-config,
  //   login-config, counter, random-variable, user-defined-variables,
  //   dns-cache-manager
  // Listeners (5): view-results-tree, summary-report, aggregate-report,
  //   backend-listener, simple-data-writer
  // AI Nodes (9): ai-test-generator, ai-data-generator, ai-response-validator,
  //   ai-load-predictor, ai-anomaly-detector, ai-scenario-builder,
  //   ai-assertion, ai-extractor, ai-script
```

### NODE_CATEGORIES Constant

```typescript
export const NODE_CATEGORIES = {
  core: [...],       // 4 types
  samplers: [...],   // 19 types
  containers: [...], // 3 types
  controllers: [...], // 16 types
  timers: [...],     // 7 types
  preprocessors: [...], // 5 types
  postprocessors: [...], // 8 types
  assertions: [...], // 12 types
  config: [...],     // 13 types
  listeners: [...],  // 5 types
  ai: [...]          // 9 types
} as const;
```

### Core Data Interfaces

```typescript
// Base config shared by all nodes (nodes.ts)
export interface BaseNodeConfig {
  description: string;
  timeout: number;
  retryCount: number;
  retryDelay: number;
  continueOnError: boolean;
  enabled: boolean;
  comments?: string;
}

// NodeConfig is a union of per-type interfaces extending BaseNodeConfig (nodes.ts).
// Samplers: HttpRequestConfig (method, protocol, serverName, port, path, headers,
//   parameters, bodyData, ...), JdbcRequestConfig, GraphQLRequestConfig, GrpcRequestConfig,
//   WebSocketRequestConfig, KafkaProducerConfig, KafkaConsumerConfig, MongoDBRequestConfig,
//   RedisRequestConfig, ShellCommandConfig
// Thread group and controllers: ThreadGroupConfig, LoopControllerConfig, WhileControllerConfig,
//   ForEachControllerConfig, IfControllerConfig, SwitchControllerConfig,
//   TransactionControllerConfig, ThroughputControllerConfig, ParallelControllerConfig
// Timers: ConstantTimerConfig, UniformRandomTimerConfig, GaussianRandomTimerConfig,
//   PoissonRandomTimerConfig, ConstantThroughputTimerConfig, SynchronizingTimerConfig
// Extractors: RegexExtractorConfig, JsonExtractorConfig, XPathExtractorConfig,
//   CssExtractorConfig, BoundaryExtractorConfig
// Assertions: ResponseAssertionConfig, JsonAssertionConfig, JsonSchemaAssertionConfig,
//   DurationAssertionConfig, SizeAssertionConfig
// Config elements: CsvDataSetConfig, HttpRequestDefaultsConfig, HttpHeaderManagerConfig,
//   HttpCookieManagerConfig, JdbcConnectionConfig, CounterConfig, RandomVariableConfig,
//   UserDefinedVariablesConfig
// AI: AITestGeneratorConfig, AIDataGeneratorConfig, AIResponseValidatorConfig,
//   AILoadPredictorConfig, AIAnomalyDetectorConfig, AIScenarioBuilderConfig,
//   AIAssertionConfig, AIExtractorConfig, AIScriptConfig
// Listeners: BackendListenerConfig

// The interfaces below are defined in index.ts.

// Tree structure
export interface TreeNode {
  id: string;
  testPlanId: string;
  parentId: string | null;
  type: NodeType;
  name: string;
  order: number;
  enabled: boolean;
  config: NodeConfig;
  generatedCode: GeneratedCode | null;
  validationStatus: ValidationStatus; // 'pending' | 'validating' | 'valid' | 'invalid' | 'warning'
  children: string[];
}

// Test plan
export interface TestPlan {
  id: string;
  name: string;
  description: string;
  rootNodeId: string;
  variables: Variable[];
  environments: Environment[];
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  status: TestPlanStatus; // 'draft' | 'ready' | 'running' | 'completed' | 'failed'
}

// Code execution
export interface ExecutionRequest {
  executionId?: string;
  language: SupportedLanguage;
  code: string;
  timeout?: number;
  inputs?: Record<string, unknown>;
  dependencies?: string[];
}

export interface ExecutionResult {
  executionId: string;
  status: 'success' | 'error' | 'timeout';
  language: SupportedLanguage;
  output?: string;
  error?: string;
  exitCode: number;
  duration: number;
  podName?: string;
  metrics?: ExecutionMetrics;
}

export type SupportedLanguage =
  | 'java' | 'python' | 'csharp' | 'javascript' | 'typescript'
  | 'go' | 'rust' | 'ruby' | 'php' | 'kotlin';

// Variable system
export interface Variable {
  id: string;
  name: string;
  type: VariableType; // 'string' | 'number' | 'boolean' | 'json' | 'connection' | 'credentials' | 'list' | 'map'
  scope: 'plan' | 'environment' | 'runtime';
  value: unknown;
  sensitive: boolean;
  description: string;
}

export interface Environment {
  id: string;
  name: string;
  description: string;
  variables: Record<string, unknown>;
  isDefault: boolean;
}
```

These shared interfaces describe the web editor model. The HOCON plan format and the API plan routes use plain JSON objects (see §11).

### LANGUAGE_INFO Map (index.ts)

```typescript
export interface LanguageInfo {
  language: SupportedLanguage;
  displayName: string;
  extension: string;
  fileTemplate: string;
}

export const LANGUAGE_INFO: Record<SupportedLanguage, LanguageInfo> = {
  java:       { language: 'java',       displayName: 'Java',       extension: '.java', fileTemplate: 'Main.java' },
  python:     { language: 'python',     displayName: 'Python',     extension: '.py',   fileTemplate: 'main.py' },
  csharp:     { language: 'csharp',     displayName: 'C#',         extension: '.cs',   fileTemplate: 'Program.cs' },
  javascript: { language: 'javascript', displayName: 'JavaScript', extension: '.js',   fileTemplate: 'main.js' },
  typescript: { language: 'typescript', displayName: 'TypeScript', extension: '.ts',   fileTemplate: 'main.ts' },
  go:         { language: 'go',         displayName: 'Go',         extension: '.go',   fileTemplate: 'main.go' },
  rust:       { language: 'rust',       displayName: 'Rust',       extension: '.rs',   fileTemplate: 'main.rs' },
  ruby:       { language: 'ruby',       displayName: 'Ruby',       extension: '.rb',   fileTemplate: 'main.rb' },
  php:        { language: 'php',        displayName: 'PHP',        extension: '.php',  fileTemplate: 'main.php' },
  kotlin:     { language: 'kotlin',     displayName: 'Kotlin',     extension: '.kt',   fileTemplate: 'Main.kt' },
};
```

The API has its own copy of `SUPPORTED_LANGUAGES` and `LANGUAGE_INFO` in `apps/api/src/modules/containers/types.ts`.

---

## 5. API Server (Fastify)

### Entry Point: `apps/api/src/main.ts`

Bootstrap sequence:
1. Create Fastify instance (with optional TLS)
2. Register plugins (in order): security headers → CORS → WebSocket → error handler → metrics → rate limiter → auth
3. Register routes (under `/api/v1/`, except `/ws` and the metrics path)
4. Initialize database + run migrations
5. Set up graceful shutdown (SIGINT, SIGTERM, SIGQUIT, 30s timeout). Shutdown first stops running plan runs (`stopAllPlanRuns(25000)`).
6. Listen on `${HOST}:${PORT}`. `HOST` defaults to `127.0.0.1` when `AUTH_SKIP_IN_DEV=true` (outside production), else `0.0.0.0`. When auth is skipped and `HOST` is not a loopback address, the API logs a warning

### Module Architecture

Every API module lives in `apps/api/src/modules/<name>/` and exports a route registration function:

```typescript
// Pattern for every module:
export async function fooRoutes(app: FastifyInstance): Promise<void> {
  app.get('/endpoint', async (request, reply) => { ... });
  app.post('/endpoint', async (request, reply) => { ... });
}

// Registered in main.ts:
await app.register(fooRoutes, { prefix: '/api/v1/foo' });
```

### Route Map

| Prefix | Module | Auth | Description |
|--------|--------|------|-------------|
| `/api/v1/health` | health | Public | Liveness + readiness probes |
| `/api/v1/auth` | auth | login/register/refresh public | Login, register, refresh (501), logout, API keys |
| `/api/v1/executions` | execution | Required | Execute code, get status, list executions |
| `/api/v1/containers` | containers | Required | Pool status, language list, scale placeholder |
| `/api/v1/reports` | reporting | Required | Generate reports, record steps, list executions |
| `/api/v1` (plans/*, executions/:id/cancel, stream, report) | hocon | Required | Plan CRUD, HOCON/JMX import, export, history, validate, execute, plan runs |
| `/api/v1` (context) | context | Required | Execution context, variables, connections, snapshots |
| `/api/v1/ai` | ai | Required + stricter rate limit | AI status and chat |
| `/api/v1` (test/*) | testing | Required | Single node test and node type list |
| `/api/v1/audit` | audit | Admin only (except my-activity) | Audit log retrieval |
| `/api/v1/docs` | docs | Public | OpenAPI/Swagger documentation |
| `/ws` | websocket | Required: header or `?token=` | Plan run event subscriptions |
| `/metrics` | metrics | Public | Prometheus metrics |

### Module Details

#### auth (JWT + API Key)

- **auth.plugin.ts**: Fastify plugin that decorates requests with `user`, `scopes`, `authMethod`. Skips auth for public routes. In dev mode with `AUTH_SKIP_IN_DEV=true`, injects a dev user, but only for requests whose Host is a loopback name (or in `AUTH_SKIP_ALLOWED_HOSTS`) and whose Origin, when sent, is in `CORS_ORIGIN` or loopback; other requests get 403.
- **auth.service.ts**: Custom HS256 JWT implementation, password hashing via `crypto.scrypt`, API key generation/verification, role-based scopes (`admin`, `user`, `viewer`).
- **Routes**: POST `/login`, POST `/register`, POST `/refresh` (not implemented: returns 501), POST `/logout`, GET `/me`, GET/POST/DELETE `/api-keys`, GET `/users` (admin).

#### execution

- POST `/` — Execute code and wait for the result. Uses warm pool or creates new K8s pod.
- POST `/sync` — Same as POST `/`.
- GET `/:executionId` — Code execution record, or the plan run status for a plan run id.
- GET `/` — List recent executions.
- POST `/test/:language` — Quick language smoke test.

#### containers

- **orchestrator.ts**: Core execution logic.
  - `executeWithWarmPool()` — Finds an available warm pod for the language, copies code, runs.
  - `executeWithNewPod()` — Creates a fresh pod when no warm pods available.
  - Handles dependency installation per language before execution.
  - Phases logged include WARM_POOL_LOOKUP → WARM_POOL_HIT/MISS → DEPENDENCIES_INSTALL_START → CODE_COPY_START → EXECUTION_START → EXECUTION_COMPLETE → RESULT_PARSED → CLEANUP_START (cold start adds COLD_START_BEGIN, POD_CREATION_START, POD_READY).
- **k8s-client.ts**: Kubernetes API wrapper.
- **Routes**: GET `/languages`, GET `/pools`, GET `/pools/:language`, POST `/pools/:language/scale` (placeholder: returns a message, does not scale).

#### ai

- **routes.ts** is the only file. It proxies chat requests to one provider: `anthropic` (via `@anthropic-ai/sdk`) or `openai` (any OpenAI-compatible `/chat/completions` server).
- **Routes**: GET `/status`, POST `/chat`.
- Not implemented: code generation, data generation, response validation, anomaly detection, RAG and the LM Studio proxy. The `modules/generation/` and `modules/validation/` directories are empty.

#### hocon

- **hocon-syntax.ts**: HOCON text reader (comments, multi-line strings, `${?NAME}` optional substitutions). `${?NAME}` reads only the `env` option of `parseHoconText`; no caller passes one, so plans never see `process.env`.
- **parser.ts**: `parseHocon()` reads syntax only (no includes, substitutions or environment overrides). `HoconParser` also has `applyEnvironment()`, which the routes do not call.
- **jmeter-functions.ts**: JMeter functions (`__P`, `__UUID`, `__time`, `__Random`, ...) and `${var}` substitution.
- **plan-runner.ts**: In-memory plan runs with JMeter semantics. Emits the events listed in §13 and records finished runs in the reporting store.
- **storage.ts**: Dual-backend storage (database or filesystem fallback). Version history only with the database.
- **Routes**: POST `/plans`, POST `/plans/import`, POST `/plans/import-jmx`, GET `/plans/:id/export`, GET/PUT/DELETE `/plans/:id`, GET `/plans`, GET `/plans/executions`, POST `/plans/validate`, POST `/plans/execute`, POST `/plans/:id/clone`, GET `/plans/:id/history`, GET `/plans/tags`, POST `/executions/:id/cancel`, GET `/executions/:id/stream` (WebSocket), GET `/executions/:id/report`.
- **modules/jmeter/jmx-importer.ts**: Converts `.jmx` XML to a TestCraft plan.

#### context

- **context-manager.ts**: Variable scoping (global → plan → node → thread). Encrypts sensitive values with AES-256-GCM. Generates code injection snippets per language (e.g., Python: `var_name = "value"`). Context snapshot/restore.
- **context-service.ts**: Background metric collectors — Prometheus scraper, system resource monitor, HTTP endpoint monitor, database monitor, custom metrics.
- **Routes** (all under `/executions/:id/context`): POST/GET/DELETE on the base path (the context itself), POST/GET `/variables`, GET `/variables/:name`, POST `/connections`, GET `/connections/:cid`, GET `/connections/:cid/string`, POST `/code-injection`, POST `/snapshots`, POST `/snapshots/:sid/restore`, GET `/logs`.

#### reporting

- **report-generator.ts**: Generates reports in 5 formats: JSON, HTML, JUnit XML, Markdown, CSV. Calculates percentiles (p50/p90/p95/p99), throughput, error rates. Masks sensitive data.
- **types.ts**: `ExecutionReport`, `StepResult`, `ExecutionSummary`, `AssertionResult`, `TestMetrics`, `ReportFormat`.
- **Routes**: GET `/executions`, GET `/executions/:id/report?format=`, POST `/executions/:id/reports`, GET `/executions/:id/summary`, POST/GET `/executions/:id/steps`, POST `/executions/:id/start`, POST `/executions/:id/complete`, DELETE `/executions/:id`. Records live in memory.

#### testing

- **executor.ts** (about 2000 lines) holds the node implementations used by both the node test route and the plan runner: HTTP and GraphQL (via `fetch`), JDBC/PostgreSQL (via `pg`), shell commands (via `child_process`), JavaScript scripts (via `node:vm`), TCP, WebSocket, Docker containers (docker CLI), `k8s-pod` (Kubernetes API), timers, assertions, extractors. Implements `substituteVariables()` for `${var}` replacement in config values.
- **routes.ts**: POST `/test/node`, GET `/test/node-types`.

#### websocket

- Endpoint: `GET /ws` (WebSocket upgrade)
- Auth: the global auth `onRequest` hook (`auth/auth.plugin.ts`) accepts a JWT or API key in `?token=` on WebSocket upgrade requests to `/ws` and `/api/v1/executions/:id/stream`, and a header credential on every request.
- Client subscription model: clients subscribe to execution IDs or validation node IDs
- Message types: `subscribe:execution`, `unsubscribe:execution`, `subscribe:validation`, `unsubscribe:validation`, `ping`/`pong`
- `subscribe:execution` replays and streams plan run events. `broadcastExecutionEvent`, `broadcastValidationEvent` and `broadcastToAll` are exported but nothing calls them, so validation subscriptions receive no frames.

### Common Utilities (`apps/api/src/common/`)

| File | Purpose |
|------|---------|
| `logger.ts` | Pino logger configured from `config.logging`. Also exports `maskSensitiveData` and `createChildLogger`. Import as: `import { logger } from '../../common/logger.js'` |
| `error-handler.ts` | `AppError` class with factory methods (`badRequest`, `unauthorized`, `forbidden`, `notFound`, `conflict`, `internal`). Fastify plugin for centralized error handling. Zod validation error formatting. |
| `rate-limiter.ts` | Fixed-window rate limiter stored in the YugabyteDB `rate_limits` table. The default export is the global plugin; `createRateLimitMiddleware()` builds per-route limits. |
| `security-headers.ts` | Fastify plugin that sets CSP, HSTS (production only), X-Content-Type-Options, X-Frame-Options (`SAMEORIGIN` by default), etc. |
| `safe-regex.ts` | ReDoS-safe regex construction/testing. `safeRegex()`, `safeRegexTest()`, `safeRegexExec()`. |
| `condition.ts` | `evaluateCondition()`: expression evaluator for controller conditions and the `__jexl2`/`__jexl3`/`__groovy`/`__javaScript` functions. |
| `constants.ts` | All magic numbers: `EXECUTION_CONSTANTS`, `AI_CONSTANTS`, `BUFFER_CONSTANTS`, `HTTP_CONSTANTS`, `K8S_CONSTANTS`, `VALIDATION_CONSTANTS`, `SUPPORTED_LANGUAGES`. |

### Request Validation

The auth, execution, audit and ai routes use Zod schemas. The hocon, context, reporting, testing and containers routes check their bodies by hand. Example:

```typescript
import { z } from 'zod';
const ExecuteSchema = z.object({
  language: z.enum(['java', 'python', ...]),
  code: z.string().min(1),
  timeout: z.number().optional(),
});
app.post('/', async (request) => {
  const body = ExecuteSchema.parse(request.body);
  // ...
});
```

---

## 6. Web Frontend (Angular)

### Stack

- **Angular 21** with standalone components
- **PrimeNG 21** component library + PrimeIcons
- **Angular Signals** for reactive state management
- **RxJS** for async operations

### Architecture

```
app.ts                          # Root component (standalone)
app.routes.ts                   # Routing: '', 'editor', 'editor/:planId' → EditorPage;
                                #   'reports' → ReportsPage; 'reports/:executionId' → ResultsViewerPage
app.config.ts                   # App configuration, providers

core/services/
  api/
    api.config.ts, api-types.ts # Base URL and response types
    base-api.service.ts         # Base HTTP service (configurable base URL)
    plans-api.service.ts        # Test plan CRUD API calls
    execution-api.service.ts    # Execution API calls
  ai/
    ai-api.service.ts           # AI chat API calls
    auto-fill.service.ts        # AI-powered form field auto-completion
    field-metadata.service.ts   # Node field metadata for AI
    correction-memory.service.ts # Remembers AI corrections
  state/
    test-plan.store.ts          # TestPlanStore — signal-based store for current plan + nodes
    plan-json.ts                # Converts between the store's tree and the API plan JSON
    execution.store.ts          # ExecutionStore — runs plans, opens the run's WebSocket stream
    execution-events.ts         # Plan run event types
    tree-selection.store.ts     # TreeSelectionStore — selected/expanded node tracking
    reports.store.ts            # ReportsStore — execution history + report data
  settings/
    settings.service.ts         # User preferences (language, theme, API URL)
  theme/
    theme.service.ts, themes.ts # 10 named themes (editorial-gold is the first; 9 dark, 1 light)
  node-registry.service.ts      # Registry of all node types with metadata, fields + allowed children

features/
  editor/
    pages/editor-page.ts        # Main editor layout (3-panel: tree, config, execution)
    components/
      app-shell/                # Top-level shell with toolbar
      tree-panel/               # Tree view with drag-and-drop, context menu
      node-config/              # Node configuration form (dynamic per node type)
      top-toolbar/              # Toolbar actions (save, run, validate, undo)
      execution-panel/          # Live execution output
      auto-fill-dialog/         # AI auto-fill dialog
  reports/
    pages/reports-page.ts       # Reports list
    pages/results-viewer-page.ts # Detailed execution results
    components/                 # Summary cards, steps tree, assertion results, filters

shared/
  components/
    code-editor.ts              # Code editor component (textarea-based)
    node-type-icon.ts           # Icon component per node type
    theme-picker.ts             # Theme selector
  models/
    node.model.ts               # Frontend node model
    test-plan.model.ts          # Frontend test plan model
  config/
    ai-prompts.ts               # System prompts for AI features
  pipes/
    node-type-label.pipe.ts     # Transforms node type slug to display label
```

### State Management Pattern

All stores use Angular signals. Writable signals are private; the store exposes read-only views:

```typescript
@Injectable({ providedIn: 'root' })
export class TestPlanStore {
  // State
  private readonly _plan = signal<TestPlan | null>(null);
  private readonly _nodes = signal<Map<string, TreeNode>>(new Map());
  private readonly _isDirty = signal(false);
  private readonly _isLoading = signal(false);
  // also _isSaving, _error, _plans, _version

  readonly plan = this._plan.asReadonly();
  readonly nodes = computed(() => Array.from(this._nodes().values()));
  readonly rootNode = computed(() => { ... });

  // Actions
  loadPlans(): Promise<void>
  loadPlan(planId: string): Promise<boolean>
  createPlan(name: string, description?: string): Promise<string>
  savePlan(): Promise<boolean>
  toPlanJson(): PlanJson
  updateNode(nodeId: string, updates: Partial<TreeNode>): void
  addNode(parentId: string, type: NodeType, name?: string): string
  deleteNode(nodeId: string): void
  moveNode(nodeId: string, newParentId: string, newIndex: number): void
  duplicateNode(nodeId: string): string
  // also updatePlan, getNode, toggleNodeEnabled, toggleNodeExpanded, expandAll, collapseAll
}
```

### Node Config Panel

`NodeConfigPanel` (`features/editor/components/node-config/node-config-panel.ts`) is the largest UI component. It gets the field list for the selected node from `nodeRegistry.getFields(node.type)` and renders each field with a `@switch (field.kind)` block. To change a node's form, edit its `fields` in `NodeRegistryService`, not the template.

### NodeRegistryService

Maps every `NodeType` to `NodeTypeMetadata`:

```typescript
export interface NodeTypeMetadata {
  type: NodeType;
  label: string;
  description: string;
  category: NodeCategory;
  icon: string;               // PrimeIcons class, e.g. 'pi-globe'
  color: string;              // category color token
  canHaveChildren: boolean;
  childCategories: NodeCategory[];
  defaultConfig: NodeConfig;
  fields: FieldDef[];
}
```

---

## 7. CLI Tool (Commander.js)

**Package:** `apps/cli/`, **Binary:** `testcraft`

### Commands

```
testcraft run <file>              # Execute a .conf (HOCON) or .jmx plan
  -e, --environment <env>         # Environment label sent with the run
  -v, --var <KEY=VALUE...>        # Variable overrides (also read by ${__P(KEY)})
  -o, --output <dir>              # Report output directory (default: ./reports)
  -f, --format <fmt...>           # json, junit, html, markdown, csv (default: json junit)
  --csv <files...>                # CSV files for CSV Data Set Config (.jmx only)
  --api-url <url>                 # Default: TESTCRAFT_API_URL or http://localhost:3000
  --dry-run                       # Validate on the server, no execution
  --verbose                       # Debug output
  --ci                            # Also exit 1 when tests fail

testcraft validate <file>         # Local text checks only (no API call)
  --strict                        # Fail on warnings

testcraft export <id> <file>      # Download plan from server → HOCON file
testcraft import <file>           # Upload HOCON file → server
  --name <name>                   # Override plan name
testcraft import-jmx <file>       # Convert a JMeter .jmx and save it on the server
  --name <name>  --csv <files...>  --out <file>   # --out also writes the HOCON locally

testcraft list                    # List server plans
  --tags <tag...>                 # Filter by tags
  --search <query>                # Search by name or description
  --json                          # Output as JSON

testcraft init                    # Scaffold new test plan
  -t, --template <type>           # http, database, load, ai (default: http)
  -o, --output <file>             # Default: test-plan.conf

testcraft version
```

`export`, `import`, `import-jmx` and `list` also take `--api-url`.

### Run Command Flow

1. Read the plan file. A `.jmx` file is first converted with `POST /api/v1/plans/import-jmx` and `save: false`.
2. Parse `--var` overrides into `Record<string, string>`.
3. With `--dry-run`: POST to `/api/v1/plans/validate`, print the result and stop.
4. POST to `/api/v1/plans/execute` with `hoconContent` (or `plan`), `environment` and `variables`.
5. Open a WebSocket to `/api/v1/executions/<id>/stream`. If it fails, poll `GET /api/v1/executions/<id>`.
6. On Ctrl-C, POST `/api/v1/executions/<id>/cancel`. A second Ctrl-C exits with 130.
7. Fetch `/api/v1/executions/<id>/report?format=<fmt>` for each format and write `test-report.<ext>` to the output directory.
8. Exit code (`exitCodeFor` in `commands/run.ts`): success 0; failed 1 with `--ci`, else 0; cancelled 130 after Ctrl-C, else 1; error 1. Any request or file error also exits 1.

---

## 8. Docker Runner Containers

**Location:** `docker/runners/<language>/`

Each language has:
- `Dockerfile` — Base image, system deps, non-root user (`runner:testcraft`), dependency pre-installation
- `runner.sh` — Entry script that compiles (if needed), executes code, returns JSON result

### Runner Script Contract

**Input:**
- Code file at `${CODE_DIR}/main.<ext>` (written via K8s exec before runner starts)
- Optional stdin
- Environment variables: `TIMEOUT` (seconds, default 60), `CODE_DIR`, `OUTPUT_DIR`

**Output:** JSON written to `${OUTPUT_DIR}/result.json` and printed to stdout last, between two marker lines:

```
Executing Python code...
__TESTCRAFT_RESULT_BEGIN__
{ ...result.json... }
__TESTCRAFT_RESULT_END__
```

Progress lines and compiler output come before the markers. `containers/runner-output.ts` parses the last block between the markers. A marker counts only on a line of its own. For images built before the markers, it takes the last line that starts with `{` as the start of the JSON.

```json
{
  "status": "0",             // the exit code as a string (python/runner.sh:32)
  "language": "java",
  "duration_ms": 1234,
  "output": "stdout and stderr combined",
  "exit_code": 0
}
```

Java and Kotlin write `"status": "error"` and `"error": "compilation_failed"` when compilation fails. Go, Rust and C# set `exit_code` to 1 on a build failure. The script exits 1 when the code's exit code is not 0.

**ExecutionResult** (what the execution routes return), mapped from the result JSON:

| Field | Value |
|-------|-------|
| `status` | `success` for `exit_code` 0. `timeout` for 124 (GNU `timeout`, python image) or 143 (BusyBox `timeout`, the Alpine images). `error` otherwise |
| `exitCode` | `exit_code` from the JSON |
| `output` | `output` from the JSON: the program's stdout and stderr combined |
| `error` | Only when not `success`: `compilation_failed`, the runner's stderr, `Exited with code N`, or a timeout message |
| `log` | Runner stdout outside the result block: progress lines and compiler output |
| `stderr` | The runner script's own stderr, if any |
| `duration` | Milliseconds for the whole request in the API (lookup, copy, run) |

Without a result block, `status` is `error`, `exitCode` is the exec exit code and `output` is the raw stdout.

### Language-Specific Details

| Language | Base Image | Compilation | Memory | Notes |
|----------|-----------|-------------|--------|-------|
| Java | eclipse-temurin:21-jdk-alpine | javac + java | -Xmx512m -Xms256m | Extracts class name from source |
| Python | python:3.12-slim | None | — | PYTHONUNBUFFERED=1. Debian based |
| C# | mcr.microsoft.com/dotnet/sdk:8.0-alpine | dotnet build | — | Uses template.csproj |
| JavaScript | node:22-alpine | None | — | |
| TypeScript | node:22-alpine | npx tsx | — | Direct TS execution, no tsc |
| Go | golang:1.22-alpine | go build | — | Uses go.mod for deps |
| Rust | rust:1.76-alpine | cargo build | — | Uses Cargo.toml template |
| Ruby | ruby:3.3-alpine | None | — | Uses Gemfile |
| PHP | php:8.3-cli-alpine | None | — | Uses composer.json |
| Kotlin | eclipse-temurin:21-jdk-alpine | kotlinc + java | -Xmx512m -Xms256m | |

### Important Constraint

9 of the 10 runners use **Alpine Linux** (`addgroup -S testcraft && adduser -S runner`). Python uses `python:3.12-slim` (Debian, `groupadd`/`useradd`). BusyBox `date` does NOT support `%N` (nanoseconds), so every runner measures duration as `$(date +%s) * 1000` (second precision).

---

## 9. Kubernetes Orchestration

### Namespace: `testcraft-runners`

### RBAC

- **ServiceAccount `testcraft-runner`** — Used by runner pods. Can get/list/watch pods, get pods/log, get/list configmaps, get secrets.
- **ServiceAccount `testcraft-orchestrator`** — Used by the API server (ClusterRole). Pods: create/delete/get/list/watch/patch. pods/log: get. pods/exec: create. Configmaps and secrets: create/delete/get/list/watch. Services: create/delete/get/list. There is no `update` verb.

### Runner Warm Pool

Pre-created Deployments that run `sleep infinity`, keeping pods warm for immediate code execution:

```yaml
# From k8s/runners/all-runners.yaml
Deployments (replicas): JavaScript(2), TypeScript(2), Go(2), Rust(1), Ruby(1), PHP(1), Kotlin(1)
# From k8s/runners/ individual files:
Java(2), Python(2), C#(2)
```

Warm pool pods use labels: `app.kubernetes.io/name: testcraft`, `app.kubernetes.io/component: runner`, `testcraft.io/language: <language>`, `testcraft.io/pool: warm`.

### Pod Template (`k8s/base/pod-template.yaml`)

Dynamic pods created for cold-start execution:

```yaml
# Placeholders replaced at runtime:
# {{EXECUTION_ID}}, {{LANGUAGE}}, {{IMAGE}}, {{TIMEOUT}}, {{CREATED_AT}}
activeDeadlineSeconds: {{TIMEOUT}}
securityContext:            # pod level
  runAsUser: 1000
  runAsNonRoot: true
# container securityContext:
#   allowPrivilegeEscalation: false
#   readOnlyRootFilesystem: false
#   capabilities: { drop: [ALL] }
resources:
  requests: { cpu: 100m, memory: 256Mi }
  limits:   { cpu: "1", memory: 1Gi }
volumes:
  - emptyDir: {} # /app/code
  - emptyDir: {} # /app/output
```

### API Deployment (`k8s/api.yaml`)

- 2 replicas with rolling update
- HPA: 2–10 replicas (70% CPU / 80% memory targets)
- PDB: minAvailable 1
- Health probes: startup on `/api/v1/health/live` (period 2s, failureThreshold 30), readiness on `/api/v1/health/ready` (delay 5s, period 5s), liveness on `/api/v1/health/live` (delay 30s, period 10s)
- Non-root, read-only root filesystem
- Secrets from `testcraft-db-credentials`, `testcraft-jwt-secret` and `testcraft-ai-credentials`

### ConfigMap (`k8s/base/configmap.yaml`)

Runner image tags, default timeout (60s), max memory (512m), log level.

### Kustomization

Kustomize overlay applies namespace `testcraft-runners`, common labels, and image tag management for all 10 runner images.

---

## 10. Database (YugabyteDB)

### Connection

YugabyteDB is PostgreSQL-compatible (wire protocol). Accessed on port **5433** (not 5432).

```typescript
// apps/api/src/modules/database/yugabyte-client.ts
import { Pool } from 'pg';
const pool = new Pool({
  host: config.database.host,
  port: config.database.port,    // 5433
  database: config.database.name, // testcraft
  user: config.database.user,     // yugabyte
  password: config.database.password,
  ssl: config.database.ssl ? { rejectUnauthorized: false } : undefined,
  max: config.database.poolSize,  // DB_POOL_SIZE, default 10
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});
```

### Migrations (`apps/api/src/modules/database/migrations.ts`)

SQL-based sequential migrations. Tables created:

- `schema_migrations` — Migration tracking
- `users`, `api_keys`, `revoked_tokens`, `user_sessions` — Auth
- `audit_logs` — Audit trail
- `test_plans_hocon` — Plan storage used by the hocon routes
- `test_plan_versions` — Version history (`GET /plans/:id/history`)
- `rate_limits` — Rate limiter windows
- `test_plans`, `tree_nodes`, `test_executions`, `node_executions`, `ai_generations`, `app_metrics` — Created, never read or written by the API
- `rag_documents` — `vector(1536)` column, never queried

Run migrations: `cd apps/api && npm run migrate`. Also `npm run migrate:status` and `npm run migrate:rollback`.

### pgvector for RAG

Not implemented. The `rag_documents` table is created, but no code reads or writes it.

---

## 11. HOCON Test Plan Format

HOCON (Human-Optimized Config Object Notation) is the primary format for defining test plans.

### Basic Structure

`nodes` and `children` are arrays. Each node has `name`, `type`, a `config` block and optional `children`. A full working plan is `examples/sqlancer/postgres-sqlancer.conf`.

```hocon
testcraft {
  version = "1.0"

  plan {
    name = "My Test Plan"
    description = "Description"
    tags = ["smoke", "api"]

    variables {
      base_url = "https://api.example.com"
      user_count {
        type = "string"
        description = "Threads"
        default = "${__P(users,10)}"    // -v users=20 on the CLI
      }
    }

    nodes = [
      {
        name = "Main Users"
        type = "thread-group"
        config { threads = 10, rampUp = 30, loops = 5 }
        children = [
          {
            name = "Get Users"
            type = "http-request"
            config {
              method = "GET"
              url = "${base_url}/api/users"
              headers { Content-Type = "application/json" }
            }
            children = [
              {
                name = "Extract user ID"
                type = "json-extractor"
                config { variableName = "user_id", jsonPath = "$.data[0].id" }
              }
            ]
          }
        ]
      }
    ]
  }
}
```

**Not implemented:** a `hooks` block is ignored. An `environments` block is parsed and kept, but the API does not apply it: the `environment` field of a run is only a label (`HoconParser.applyEnvironment` in `parser.ts` has no caller in the routes).

`${?NAME}` and `${NAME}` outside a string are HOCON substitutions. `${NAME}` is kept as text and resolved at run time. `${?NAME}` never reads environment variables: a plan cannot see the API server environment, so `NAME` is treated as not set and the rest of the line is the value.

### Built-in Functions

JMeter functions, available as `${__name(args)}` (`hocon/jmeter-functions.ts`):
- `${__P(name,default)}`, `${__property(name,default)}` — Run variable or property. `__P` defaults to `1`
- `${__UUID()}` — Random UUID
- `${__time(format,var)}` — Current time. Empty format gives epoch millis
- `${__Random(min,max,var)}` — Random integer
- `${__RandomString(length,chars,var)}` — Random string
- `${__threadNum()}` — Thread number
- `${__intSum(a,b,...,var)}`, `${__longSum(a,b,...,var)}` — Sum
- `${__counter(TRUE|FALSE,var)}` — Counter per thread (TRUE) or per run (FALSE)
- `${__urlencode(text)}` — URL encoding
- `${__V(name,default)}` — Variable lookup by computed name
- `${__eval(text)}`, `${__evalVar(name)}` — Evaluate again
- `${__jexl2(expr)}`, `${__jexl3(expr)}`, `${__groovy(expr)}`, `${__javaScript(expr)}` — Run a condition expression (`common/condition.ts`), not real Groovy or JavaScript

An unknown function name stays in the text unchanged.

### Variable Substitution

`${varName}` is replaced at execution time from the run's variables. Request variables (CLI `--var`) override plan variables. Plan variable values are evaluated once when the run starts. Substitution is a single pass, innermost reference first.

---

## 12. AI & RAG Integration

The API has one AI feature: a chat proxy (`modules/ai/routes.ts`) with `GET /api/v1/ai/status` and `POST /api/v1/ai/chat`. The web app's auto-fill uses it. The code generation flow, the RAG service and the LM Studio proxy below are **not implemented**.

### AI Code Generation Flow (not implemented)

1. User provides natural-language `intent` for a node (e.g., "Send a POST request to create a user with JSON body")
2. RAG service searches knowledge base for relevant examples
3. AI service builds a prompt combining:
   - Node type and config
   - Available context variables
   - RAG results (code examples, API docs, DB schemas)
   - Target language
4. AI generates executable code
5. Code is stored in `TreeNode.generatedCode`
6. Code is validated (syntax, security)
7. On execution, code runs in the language runner container

### RAG Service (not implemented, no such routes)

**Storage:** pgvector in YugabyteDB. Documents are chunked, embedded (1536-dim vectors), and stored.

**Indexing Endpoints:**
- `POST /api/v1/ai/rag/documents` — General document indexing
- `POST /api/v1/ai/rag/code-examples` — Code example indexing (with language metadata)
- `POST /api/v1/ai/rag/api-docs` — API specification indexing
- `POST /api/v1/ai/rag/db-schemas` — Database schema indexing

**Search:** `POST /api/v1/ai/rag/search` with query string, returns top-k similar documents.

**Backup:** `GET /api/v1/ai/rag/export` (JSON dump), `POST /api/v1/ai/rag/import` (restore).

### AI API Configuration

```
AI_PROVIDER=anthropic    # anthropic (default) or openai (any OpenAI-compatible server)
AI_API_KEY=...           # or ANTHROPIC_API_KEY
AI_BASE_URL=             # default ''; required for openai
AI_MODEL=claude-opus-5-5 # default model
```

Source: `apps/api/src/config/index.ts:98-101`. `POST /ai/chat` returns 503 when anthropic has no key or openai has no base URL (`isConfigured`, `ai/routes.ts:53`).

### LM Studio Proxy (not implemented)

There is no `/ai/lm-studio/complete` route and no SSRF check. An LM Studio server can be used through `AI_PROVIDER=openai` and `AI_BASE_URL`.

---

## 13. WebSocket Protocol

### Connection

There are two sockets:

```
ws://localhost:3000/api/v1/executions/<executionId>/stream   # one plan run
ws://localhost:3000/ws                                         # general socket, subscribe by message
```

The stream socket sends the run's recorded events, then live events until the run ends. For an unknown id it sends one `execution:error` frame and closes. The CLI and the web `ExecutionStore` use it.

With auth on, both routes accept the credential as `?token=<JWT or API key>` on the upgrade request (checked by the global `onRequest` hook in `auth/auth.plugin.ts`), or as a header. Other routes ignore `?token=`.

### Client → Server Messages (`/ws`)

```json
{ "type": "subscribe:execution", "executionId": "uuid" }
{ "type": "unsubscribe:execution", "executionId": "uuid" }
{ "type": "subscribe:validation", "nodeId": "uuid" }
{ "type": "unsubscribe:validation", "nodeId": "uuid" }
{ "type": "ping" }
```

### Server → Client Messages

`subscribe:validation` and `unsubscribe:validation` are accepted, but the server never sends validation frames.

### Server → Client Messages

`/ws` only:

```json
{ "type": "connected", "timestamp": 1765280000000 }
{ "type": "pong" }
```

Plan run events, on both sockets. On `/ws` each frame also carries `executionId`. Shapes come from `hocon/plan-runner.ts`:

```json
{ "type": "execution:started", "executionId": "exec-...", "planName": "..." }
{ "type": "node:started", "nodeId": "<step id>", "sourceNodeId": "...", "nodeName": "...", "nodeType": "http-request", "thread": 1, "iteration": 1 }
{ "type": "node:completed", "nodeId": "...", "sourceNodeId": "...", "nodeName": "...", "nodeType": "...", "thread": 1, "iteration": 1,
  "status": "success", "duration": 120, "responseTime": 118, "error": "only when set",
  "assertions": [{ "name": "...", "passed": true, "message": "..." }],
  "output": {}, "extractedVariables": {}, "request": {}, "response": {} }
{ "type": "log", "level": "info", "message": "...", "sourceNodeId": "...", "thread": 1 }
{ "type": "execution:error", "executionId": "...", "error": "..." }
{ "type": "execution:completed", "executionId": "...", "status": "success", "totalTests": 10, "passed": 9, "failed": 1, "skipped": 0, "duration": 5400 }
```

`node:completed` has `subResult: true` for a child sample of a transaction with `generateParentSample = true`. When such child samples become steps because the thread stopped inside the transaction, they are sent again with the same `nodeId`, no `subResult` field and `promoted: true`.

`log.level` is `info`, `warn` or `debug`. `execution:completed.status` is `success`, `failed`, `error` or `cancelled`, and the frame has `error` when the run failed with one. There are no `execution:step-started`, `execution:step-completed`, `execution:failed` or `validation:result` frames.

---

## 14. Execution Pipeline — End to End

### Step 1: Parse Test Plan

HOCON file → parser.ts → `TestPlan` with tree of `TreeNode` objects.

### Step 2: Resolve Variables

Plan variables are evaluated once at start, then request `variables` (CLI `--var`) override them. The `environments` block is not applied. JMeter functions in node fields are evaluated when each step runs.

### Step 3: Walk the Tree

The plan runner (`hocon/plan-runner.ts`) runs inside the API process and processes nodes depth-first:

```
root
└── thread-group (spawn N threads, ramp-up)
    ├── http-request (sampler → execute code)
    │   ├── json-extractor (post-processor → extract values)
    │   └── response-assertion (assertion → verify)
    ├── if-controller (evaluate condition)
    │   └── jdbc-request (sampler → execute code)
    └── constant-timer (pause)
```

**Processing rules:**
- **Thread Groups**: Create N virtual threads with ramp-up delay
- **Samplers**: Run in-process through `testing/executor.ts` (fetch, pg, child_process, node:vm, docker CLI, k8s API), collect result
- **Controllers**: Control flow (loops, conditions, switches)
- **Pre-Processors**: Run before the sampler in the same scope
- **Post-Processors / Extractors**: Run after sampler, extract values into context
- **Assertions**: Validate the sampler result, mark pass/fail
- **Timers**: Introduce delays between samplers
- **Listeners**: Collect and report results
- **Config Elements**: Set defaults for child samplers

### Step 4: Execute Code in K8s

This step belongs to the code execution endpoints (`POST /api/v1/executions`), not to plan runs. `containers/orchestrator.ts` uses the Kubernetes client library, not kubectl:

```
1. Orchestrator receives ExecutionRequest { language, code, timeout, dependencies }
2. Find a warm pod by labels testcraft.io/language=<lang>, testcraft.io/pool=warm (WARM_POOL_LOOKUP)
3. On a miss, create a pod from the pod template (COLD_START_BEGIN)
4. Install dependencies, if any (DEPENDENCIES_INSTALL_START)
5. Copy code with k8sClient.copyToPod, then check the written size with wc -c (CODE_COPY_START)
6. Run k8sClient.execInPod(['/app/runner.sh']) (EXECUTION_START)
7. mapRunnerResult parses the result block from the captured stdout (§8)
8. Return an ExecutionResult; a non-zero exit code is stored as failed
```

`execInPod` passes Writable streams to the client-node `Exec`, so stdout and stderr are captured, and resolves when the exec status arrives. The exit code comes from the status `details.causes` entry with reason `ExitCode`. The runner stops the program after `TIMEOUT` seconds. The API also gives up on the exec after `max(timeout, 60) + 180` seconds; the result is then `status: timeout`. A socket that closes without a status is an error.

### Step 5: Context Propagation

After each sampler executes:
- Post-processors extract values from the response
- Extracted values are stored in the context with their variable names
- Next node can reference extracted values via `${variable_name}`
- Variables are per thread. Properties (`__P`, `__property`) are shared by the run

### Step 6: Generate Reports

The plan runner turns its steps into `StepResult[]` (`reportSteps`). `GET /api/v1/executions/:id/report` passes them to `reporting/report-generator.ts`. A finished run is also recorded in the in-memory reporting store.

---

## 15. Testing Strategy

### API Unit Tests (Vitest)

**Location:** `apps/api/src/**/*.test.ts`: 21 files in `src/__tests__/`, plus `junit-reporter.test.ts` and `report-generator.test.ts` in `modules/reporting/`.

**Config:** globals enabled (no `import { describe, it, expect }`), 30s timeout, node environment.

**Test files in `src/__tests__/`:**
- `ai-routes`, `error-handler`, `execution-routes`, `hocon-routes`, `plan-versions-clone` — Route behavior
- `plan-runner`, `tree-execution-order`, `executor`, `executor-r4`, `node-types` — Plan runs and node execution
- `hocon-syntax`, `jmx-importer`, `condition`, `safe-regex`, `logger`, `cli-exit-codes` — Units
- `execution`, `execution-with-dependencies`, `dependency-installation`, `docker-cleanup`, `docker-integration` — Code execution and containers

**Run single test:**
```bash
cd apps/api && npx vitest run src/__tests__/plan-runner.test.ts
```

### Node Integration Tests (Custom Framework)

**Location:** `tests/framework/`

185 tests across 15 test-case files validating all node types against a running API server.

**Suites:**
- `smoke` — Quick validation of core functionality
- `full` — All 185 tests
- `samplers` — HTTP, JDBC, GraphQL, gRPC, etc.
- `controllers` — Loop, while, if, switch, transaction, etc.
- `assertions` — Response, JSON, schema, XPath, duration, etc.
- `http` — HTTP-specific tests
- `timers`, `extractors`, `containers`, `database`, `variables`, `chaining`

**Test runner features:**
- Parallel execution with configurable `maxConcurrency`
- Dependency ordering via topological sort
- Retry with exponential backoff (`retryCount`, `retryDelay`)
- Expected output pattern matching
- Coverage calculation across all node types

### Frontend Tests

`npm test` in `apps/web` runs `ng test` with Vitest. 19 `*.spec.ts` files sit next to the components and services they test.

---

## 16. Security Model

### Authentication

- **JWT**: HS256 tokens with configurable expiry. Login returns a refresh token, but `POST /auth/refresh` returns 501. Token revocation via database table.
- **API Keys**: `tc_` + `crypto.randomBytes(24)` as hex (`auth.service.ts:283`), stored as a SHA-256 hash. Sent in the `X-API-Key` header. Effective scopes are the key's scopes that the owner's current role grants.
- **Roles**: `admin` (read, write, delete, admin, host), `user` (read, write, delete; host with `AUTH_USER_HOST_ACCESS=true`), `viewer` (read). The host scope is needed for shell, docker, k8s and script nodes.
- **Dev bypass**: `AUTH_SKIP_IN_DEV=true` injects a dev admin user (never use in production). It is local only: the API listens on 127.0.0.1 by default, and requests need Host `localhost`, `127.0.0.1` or `::1` (or a name in `AUTH_SKIP_ALLOWED_HOSTS`) and, when they send an Origin, one in `CORS_ORIGIN` or on loopback.

### Transport Security

- TLS/HTTPS support via config (`TLS_ENABLED`, cert/key paths)
- CORS from `CORS_ORIGIN` (comma-separated). Default `http://localhost:4200,http://127.0.0.1:4200` in development, empty in production. With `*`, CORS responses do not allow credentials
- Security headers: CSP, X-Frame-Options SAMEORIGIN, X-Content-Type-Options nosniff. HSTS only when `NODE_ENV=production`

### Execution Isolation

These apply to K8s runner pods (code execution endpoints). Plan runs execute in the API process.

- Runner containers use non-root user (UID 1000)
- Root filesystem is writable in runner pods (`readOnlyRootFilesystem: false`). The API pod's is read-only
- Resource limits enforced (CPU/memory)
- Network policies can restrict runner egress
- No privilege escalation (`allowPrivilegeEscalation: false`)
- emptyDir volumes for code/output (ephemeral)

### Data Protection

- Sensitive variables encrypted with AES-256-GCM in context manager
- Password hashing via `crypto.scrypt` with random salt
- Report generator masks sensitive data patterns before export
- Connection passwords encrypted at rest in context

### Input Validation

- The auth, execution, audit and ai routes use Zod schemas. The hocon, context, reporting, testing and containers routes check bodies by hand
- Regex operations use `safe-regex.ts` to prevent ReDoS
- **Not implemented:** SSRF protection and private-IP URL checks. Samplers can reach any address the API host can reach

### Rate Limiting

- Global fixed-window limiter stored in YugabyteDB (`common/rate-limiter.ts`), on unless `RATE_LIMIT_ENABLED=false`
- Stricter limits on `/api/v1/ai/*` (`AI_RATE_LIMIT_MAX` / `AI_RATE_LIMIT_WINDOW_MS`)
- AI limit key: `ai:{userId}`, or `ai:{ip}` without a user
- `AUTH_RATE_LIMIT_MAX` and `AUTH_RATE_LIMIT_WINDOW_MS` are read into config but no limiter uses them

---

## 17. Configuration Reference

All configuration is in `apps/api/src/config/index.ts`, loaded from environment variables.

### Server

| Env Var | Default | Description |
|---------|---------|-------------|
| `PORT` | `3000` | API server port |
| `HOST` | `127.0.0.1` when `AUTH_SKIP_IN_DEV=true` outside production, else `0.0.0.0` | Bind address |
| `NODE_ENV` | `development` | Environment |
| `CORS_ORIGIN` | `http://localhost:4200,http://127.0.0.1:4200` in dev, empty in production | Allowed CORS origins (comma-separated; `false` disables; `*` allows any origin without credentials) |
| `PLAN_MAX_CONCURRENT_RUNS` | `20` | Plan runs at the same time; one more gets 429 |
| `TESTCRAFT_INSTANCE_ID` | `<hostname>:<PORT>` | Instance id in the `testcraft.instance` label of containers that docker-run starts |

### TLS

| Env Var | Default | Description |
|---------|---------|-------------|
| `TLS_ENABLED` | `false` | Enable HTTPS |
| `TLS_CERT_PATH` | `/etc/ssl/certs/server.crt` | Path to TLS certificate |
| `TLS_KEY_PATH` | `/etc/ssl/private/server.key` | Path to TLS private key |
| `TLS_CA_PATH` | — | Path to CA certificate (optional) |

### Authentication

| Env Var | Default | Description |
|---------|---------|-------------|
| `JWT_SECRET` | random per start in dev; required in production | HS256 signing secret |
| `JWT_EXPIRY_SECONDS` | `3600` (1h) | Token TTL |
| `AUTH_SKIP_IN_DEV` | `false` | Skip auth in development (local requests only) |
| `AUTH_SKIP_ALLOWED_HOSTS` | empty | Host names, besides `localhost`, `127.0.0.1` and `::1`, that requests may use while auth is skipped (comma-separated) |
| `AUTH_ALLOW_REGISTRATION` | `true`; `false` when `NODE_ENV=production` | `POST /auth/register` is open |
| `AUTH_USER_HOST_ACCESS` | `false` | Role `user` gets the `host` scope |

`API_KEY_PREFIX` (`tc_`) is the start of new API keys; `verifyApiKey` refuses keys without it. `REFRESH_TOKEN_EXPIRY_DAYS` (30), `PASSWORD_MIN_LENGTH` (8), `MAX_LOGIN_ATTEMPTS` (5) and `LOCKOUT_DURATION_MINUTES` (15) are read into config, but no code uses them.

### Database

| Env Var | Default | Description |
|---------|---------|-------------|
| `DB_HOST` | `localhost` | YugabyteDB host (alias `YUGABYTE_HOST`) |
| `DB_PORT` | `5433` | YugabyteDB YSQL port (alias `YUGABYTE_PORT`) |
| `DB_NAME` | `testcraft` | Database name (alias `YUGABYTE_DB`) |
| `DB_USER` | `yugabyte` in dev; required in production | Database user |
| `DB_PASSWORD` | `yugabyte` in dev; required in production | Database password |
| `DB_SSL` | `false` | Enable SSL |
| `DB_POOL_SIZE` | `10` | Connection pool size |
| `DB_CONNECTION_TIMEOUT_MS` | `10000` | Pool connection timeout (ms) |
| `DB_IDLE_TIMEOUT_MS` | `30000` | Pool idle client timeout (ms) |

### Kubernetes

| Env Var | Default | Description |
|---------|---------|-------------|
| `K8S_NAMESPACE` | `testcraft-runners` | Runner namespace |
| `K8S_IN_CLUSTER` | `false` | Use in-cluster config |
| `KUBECONFIG` | unset (client library default) | Kubeconfig path |

Runner images: `RUNNER_IMAGE_<LANGUAGE>` (for example `RUNNER_IMAGE_JAVA`), default `testcraft/runner-<language>:latest`.

### AI

| Env Var | Default | Description |
|---------|---------|-------------|
| `AI_PROVIDER` | `anthropic` | `anthropic` or `openai` (OpenAI-compatible server) |
| `AI_API_KEY` | — | AI provider API key (fallback `ANTHROPIC_API_KEY`) |
| `AI_BASE_URL` | empty | AI API base URL; required for `openai` |
| `AI_MODEL` | `claude-opus-5-5` | Default model |

### Rate Limiting

| Env Var | Default | Description |
|---------|---------|-------------|
| `RATE_LIMIT_ENABLED` | `true` | Enable rate limiting |
| `GLOBAL_RATE_LIMIT_MAX` | `1000` | Global requests per window |
| `GLOBAL_RATE_LIMIT_WINDOW_MS` | `60000` | Global window (ms) |
| `AI_RATE_LIMIT_MAX` | `100` | AI requests per window |
| `AI_RATE_LIMIT_WINDOW_MS` | `60000` | AI window (ms) |
| `AUTH_RATE_LIMIT_MAX` | `10` | Read into config, not used |
| `AUTH_RATE_LIMIT_WINDOW_MS` | `60000` | Read into config, not used |

### Execution

| Env Var | Default | Description |
|---------|---------|-------------|
| `DEFAULT_TIMEOUT` | `60` | Default execution timeout (sec) |
| `MAX_TIMEOUT` | `300` | Max execution timeout (sec) |
| `MAX_CONCURRENT` | `10` | Read into config, not used |

### Logging

| Env Var | Default | Description |
|---------|---------|-------------|
| `LOG_LEVEL` | `debug` in dev, `info` in production | Pino log level of the app logger and the Fastify logger |
| `LOG_FORMAT` | `pretty` in dev, `json` in production | `pretty` or `json` |

### Metrics

| Env Var | Default | Description |
|---------|---------|-------------|
| `METRICS_ENABLED` | `true` | Enable metrics collection |
| `METRICS_PATH` | `/metrics` | Prometheus scrape path |

---

## 18. Code Conventions & Patterns

### ESM Imports

Always use `.js` extension even for TypeScript files:

```typescript
import { logger } from '../../common/logger.js';
import { config } from '../../config/index.js';
import type { FastifyInstance } from 'fastify';
```

### Logger

```typescript
import { logger } from '../../common/logger.js';  // NOT ../logging/logger

logger.info({ key: 'value' }, 'Message');
logger.error({ err }, 'Something failed');
logger.debug({ phase: 'WARM_POOL_LOOKUP' }, 'Looking for warm pod');
```

### Error Handling

`AppError` is defined but no route uses it yet. Most routes send a flat `{ error, ... }` body with `reply.status(...)`. A thrown `AppError` reaches the error handler plugin and becomes `{ error: { code, message } }`.

```typescript
import { AppError } from '../../common/error-handler.js';

// Throw typed errors:
throw AppError.badRequest('Invalid language');
throw AppError.notFound('Execution');   // message: "Execution not found"
throw AppError.unauthorized('Token expired');

// In routes:
try {
  const result = await doSomething();
  return result;
} catch (err) {
  logger.error({ err }, 'Operation failed');
  throw err; // Error handler plugin formats the response
}
```

### Route Module Pattern

```typescript
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

const CreateSchema = z.object({
  name: z.string().min(1).max(100),
  language: z.enum(['java', 'python', ...]),
});

export async function myRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: z.infer<typeof CreateSchema> }>('/', async (request, reply) => {
    const body = CreateSchema.parse(request.body);
    // ...
    return reply.status(201).send(result);
  });
}
```

### Type-Only Imports

```typescript
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { NodeType, TreeNode, ExecutionResult } from '@testcraft/shared-types';
```

### Shared Types Rule

Node types live in `packages/shared-types/src/nodes.ts`. `index.ts` re-exports `nodes.ts` and also defines `SupportedLanguage`, `LANGUAGE_INFO`, `TestPlan`, `TreeNode`, `ExecutionResult` and other shared types. When adding a new node type:

1. Add to the `NodeType` union in `nodes.ts`
2. Add to the appropriate `NODE_CATEGORIES` array
3. Create a config interface extending `BaseNodeConfig`
4. Add to the `NodeConfig` union type

The API also has its own `SupportedLanguage`, `SUPPORTED_LANGUAGES` and `LANGUAGE_INFO` in `modules/containers/types.ts`, and `SUPPORTED_LANGUAGES` in `common/constants.ts`.

### Angular Conventions

- Standalone components (no NgModules)
- Signals for state, `computed()` for derived state
- `inject()` instead of constructor injection
- PrimeNG components for UI elements
- CSS custom properties for theming (`--tc-primary`, `--tc-bg-*`, `--tc-text-*`, `--tc-spacing-*`)

### Prettier

In the root `package.json`:

```json
{ "printWidth": 100, "singleQuote": true, "overrides": [{ "files": "*.html", "options": { "parser": "angular" } }] }
```

### Constants

Magic numbers go in `apps/api/src/common/constants.ts` under the appropriate category object (`EXECUTION_CONSTANTS`, `AI_CONSTANTS`, `K8S_CONSTANTS`, etc.). Environment-driven values go in `config/index.ts`.

---

## 19. Common Tasks for Agents

### Adding a New Node Type

1. **shared-types** (`nodes.ts`):
   - Add to `NodeType` union
   - Add to `NODE_CATEGORIES.<category>` array
   - Create `MyNewNodeConfig extends BaseNodeConfig` interface
   - Add to `NodeConfig` union

2. **API** (`modules/testing/executor.ts`):
   - Add a `case` in the executor switch and the type to `EXECUTABLE_NODE_TYPES`
   - A type that only shapes the run (controller, thread group, config) goes in `PLAN_ONLY_NODE_TYPES` and is handled in `modules/hocon/plan-runner.ts`

3. **Web UI** (`core/services/node-registry.service.ts`):
   - Add metadata with its `fields`. The config panel renders fields from the registry, so the template needs no change

4. **Tests** (`tests/framework/test-cases/`):
   - Add test cases in the appropriate test file

### Adding a New API Endpoint

1. Create or modify `apps/api/src/modules/<module>/routes.ts`
2. Define Zod schema for request validation
3. Export the routes function
4. Register in `main.ts` with appropriate prefix
5. Add tests in `apps/api/src/__tests__/`

### Adding a New Language Runner

1. Create `docker/runners/<language>/Dockerfile` + `runner.sh`
2. Add to `SupportedLanguage`, `SUPPORTED_LANGUAGES` and `LANGUAGE_INFO` in `packages/shared-types/src/index.ts`
3. Add the same to `apps/api/src/modules/containers/types.ts`
4. Add to `SUPPORTED_LANGUAGES` in `apps/api/src/common/constants.ts`
5. Add runner image to `k8s/base/configmap.yaml`
6. Add deployment to `k8s/runners/`
7. Add to `k8s/kustomization.yaml` images list
8. Add to `docker-compose.yaml` (under `runners` profile)
9. Add sample code in `tests/samples/<language>.txt`

### Adding a New Report Format

1. Add to `ReportFormat` type in `modules/reporting/types.ts`
2. Add generator method in `report-generator.ts`
3. Add format option in reporting routes

### Working with the Database

```bash
# Start local YugabyteDB
docker compose up -d yugabyte

# Run migrations
cd apps/api && npm run migrate

# Check migration status
cd apps/api && npm run migrate:status

# Rollback last migration
cd apps/api && npm run migrate:rollback

# Connect directly (ysqlsh or psql on port 5433)
psql -h localhost -p 5433 -U yugabyte -d testcraft
```

### Running the Full Stack Locally

```bash
# Option 1: Python orchestrator
python3 start.py

# Option 2: Manual
docker compose up -d yugabyte          # Start DB
npm run start:api                       # Terminal 1: API on :3000
npm run start:web                       # Terminal 2: Frontend on :4200

# Option 3: With K8s runners
make k8s-up                             # Deploy UI + API + DB to K8s
make k8s-deploy-runners                 # Deploy the runner warm pools
```

---

*This document was checked against the code on 2026-12-09 (branch `feat/review-mcp-jmx-themes`). Update it when making significant architectural changes.*
