# TestCraft Features

## Table of Contents

1. [HOCON Test Plans](#hocon-test-plans)
2. [Context Management](#context-management)
3. [Reporting System](#reporting-system)
4. [AI Features](#ai-features)
5. [Multi-Language Execution](#multi-language-execution)
6. [CI/CD Integration](#cicd-integration)
7. [Metrics & Monitoring](#metrics--monitoring)
8. [Logging System](#logging-system)

---

## HOCON Test Plans

### Overview

Test plans are defined in HOCON (Human-Optimized Config Object Notation) format, providing a readable, version-control friendly way to define tests. JMeter `.jmx` files can be imported and converted to HOCON. See [HOCON-REFERENCE.md](HOCON-REFERENCE.md) for every supported key.

### Structure

```hocon
testcraft {
  version = "1.0"
  plan {
    name = "My Test Plan"
    description = "Description of the test"
    tags = ["api", "integration"]

    settings {
      stopOnError = false
    }

    variables {
      baseUrl = ${?BASE_URL} "https://api.example.com"
      apiKey = "${__P(apiKey)}"
    }

    nodes = [
      {
        id = "step-1"
        type = "http-request"
        name = "API Health Check"
        config { ... }
        children = [ ... ]   # assertions, extractors, timers
      }
    ]
  }
}
```

A `config` block (`timeout`, `parallelExecution`) and a `secrets` block are not supported: they parse, but no run reads them.

### Key Features

- **Variable Substitution**: Use `${variable}` and JMeter functions such as `${__P(name,default)}`, `${__UUID()}` and `${__time()}`. Substitution is single-pass: inserted values are never parsed again.
- **Environment Variables**: Not read. A plan never sees the API server environment: `${?NAME}` is treated as not set, so the rest of the line is the value. `${env.VAR_NAME}` is not supported in runs and stays as literal text. Use run variables and `${__P(name,default)}` instead.
- **Includes**: Not supported. `include "other-file.hocon"` is not resolved when a plan is run through the CLI, the REST API, MCP or the web editor.
- **Comments**: Support for `#`, `//` and `/* */` comments
- **Web editor saves**: Saving from the web editor keeps every plan and node key, including ones the editor does not show. It does not keep HOCON comments or formatting. Export downloads the saved version; unsaved edits are not in the file.
- **Web editor runs**: Run on a saved plan with no unsaved edits sends `{ planId }`, so the server runs the stored plan. With unsaved edits it sends `{ plan, planId }`.

### Location
- `apps/api/src/modules/hocon/hocon-syntax.ts`
- `apps/api/src/modules/hocon/parser.ts`
- `apps/api/src/modules/hocon/plan-runner.ts`
- `packages/shared-types/src/hocon-schema.ts`

---

## Context Management

### Overview

The context API stores variables (optionally encrypted) and database connection settings for one execution, under `/api/v1/executions/{executionId}/context`. It is separate from plan runs: the plan runner keeps its own per-thread variables and does not read or write this context. Contexts are held in memory and are lost when the API restarts.

### Variable Scopes

| Scope | Description | Use Case |
|-------|-------------|----------|
| `global` | Shared by all scopes of one execution context | Shared configuration |
| `plan` | Default scope of one execution context | Test data |
| `node` | Checked first when a variable is read | Temporary values |
| `thread` | Checked after `node` | Thread-local data |

All four scopes live inside one execution context. A read checks `node`, then `thread`, then `plan`, then `global`. No scope persists across executions.

### Code Example

```typescript
// Set a variable
context.setVariable('userId', '12345', {
  scope: 'plan',
  sensitive: false,
});

// Set a sensitive variable (encrypted)
context.setVariable('authToken', 'secret-token', {
  scope: 'plan',
  sensitive: true,  // Encrypted with AES-256-GCM
});

// Register a database connection
const connectionId = context.registerConnection({
  type: 'postgresql',
  host: 'localhost',
  port: 5432,
  database: 'testdb',
  username: 'user',
  password: 'pass',  // Stored encrypted
});

// Generate code injection for Python
const code = context.generateCodeInjection('python', ['userId'], [connectionId]);
```

The encryption key comes from `CONTEXT_ENCRYPTION_KEY`. Without it, each API process generates a random key, so encrypted values cannot be read after a restart.

### Supported Languages for Code Injection

- Python
- JavaScript/TypeScript
- Java
- C#
- Go
- Ruby

Any other language gets the values as a generic JSON block.

### Location
- `apps/api/src/modules/context/context-manager.ts`
- `apps/api/src/modules/context/routes.ts`

---

## Reporting System

### Overview

Reports in multiple output formats, designed for CI/CD integration. Plan runs, imported JMeter runs and MCP runs all produce reports.

### Report Formats

| Format | Extension | Use Case |
|--------|-----------|----------|
| JUnit XML | `.xml` | CI/CD systems (Jenkins, GitHub Actions) |
| HTML | `.html` | Human-readable summary with step details and a timeline |
| JSON | `.json` | Programmatic access |
| Markdown | `.md` | Documentation |
| CSV | `.csv` | Spreadsheet analysis |

### JUnit Report Features

- Standard JUnit XML (`testsuites`, `testsuite`, `testcase`)
- One test case per step, with an `assertions` count attribute
- Assertions are not separate test cases: a failed assertion fails its step's test case
- Run header in the suite's system output; plan-run steps have no per-step output
- Properties for metadata (`execution.id`, `plan.name`, `environment`, `metrics.*`)

### HTML Report Features

- Interactive step expansion
- Timeline visualization
- Summary tiles: total, passed, failed, errors, skipped, duration and assertions
- The theme is always light. No report route accepts a theme option.
- Step duration chart drawn with Chart.js 4.4.1, loaded from cdn.jsdelivr.net. Without network access the report shows no chart.
- Not supported for plan runs: the log viewer (plan-run steps carry no logs) and service metrics (no metrics are collected)

### Report API

```bash
# Generate single format (json, junit, html, markdown, csv); 409 while the run is still running
GET /api/v1/executions/{id}/report?format=junit

# Generate multiple formats
POST /api/v1/reports/executions/{id}/reports
{
  "formats": ["junit", "html", "json"]
}
```

### Location
- `apps/api/src/modules/hocon/routes.ts` (single-format endpoint)
- `apps/api/src/modules/reporting/routes.ts` (multi-format endpoint)
- `apps/api/src/modules/reporting/junit-reporter.ts`
- `apps/api/src/modules/reporting/html-reporter.ts`
- `apps/api/src/modules/reporting/report-generator.ts`

---

## AI Features

### Overview

The API proxies chat requests to one configured model provider. The web editor uses it to fill node configuration fields from a plain-language description (AI auto-fill). AI is optional: without a configured provider, `/ai/status` reports `configured: false` and `/ai/chat` returns 503.

### AI API

| Endpoint | Description |
|----------|-------------|
| `GET /api/v1/ai/status` | Whether a provider is configured |
| `POST /api/v1/ai/chat` | Send messages to the configured model (rate limited) |

Provider settings: `AI_API_KEY` or `ANTHROPIC_API_KEY` for Anthropic (default). For an OpenAI-compatible server, set `AI_PROVIDER=openai` and `AI_BASE_URL`. `AI_MODEL` selects the model (default `claude-opus-5-5`).

### AI Node Types

Not supported. The `ai-*` node types (`ai-test-generator`, `ai-data-generator`, `ai-response-validator`, `ai-load-predictor`, `ai-anomaly-detector`, `ai-scenario-builder`, `ai-assertion`, `ai-extractor`, `ai-script`) are declared in the shared types, but the plan runner fails them with "not supported".

### RAG (Retrieval-Augmented Generation)

Not supported. There is no RAG service and no vector search in the API.

### Location
- `apps/api/src/modules/ai/routes.ts`
- `apps/web/src/app/core/services/ai/auto-fill.service.ts`
- `apps/web/src/app/features/editor/components/auto-fill-dialog/auto-fill-dialog.ts`
- `packages/shared-types/src/nodes.ts` (AI node type declarations, not executable)

---

## Multi-Language Execution

This is the code execution API (`/api/v1/executions`), separate from HOCON plan runs. Plan nodes cannot call these runners; in a plan, use `script-sampler` (JavaScript) or `shell-command`.

### Supported Languages

| Language | Docker Image | Runner |
|----------|--------------|--------|
| Java | `testcraft/runner-java` | JDK 21 |
| Python | `testcraft/runner-python` | Python 3.12 |
| C# | `testcraft/runner-csharp` | .NET 8 |
| JavaScript | `testcraft/runner-javascript` | Node.js 22 |
| TypeScript | `testcraft/runner-typescript` | Node.js 22 with tsx |
| Go | `testcraft/runner-go` | Go 1.22 |
| Rust | `testcraft/runner-rust` | Rust 1.76 |
| Ruby | `testcraft/runner-ruby` | Ruby 3.3 |
| PHP | `testcraft/runner-php` | PHP 8.3 |
| Kotlin | `testcraft/runner-kotlin` | Kotlin 1.9 |

### Warm Pool Architecture

Kubernetes keeps warm pods ready so a request does not wait for a pod to start. When no warm pod is available, the orchestrator starts a new pod.

### Result

The response holds `status` (`success`, `error` or `timeout`), `exitCode`, `output` (the program's stdout and stderr combined), `error` (only on failure), `log` (progress and compiler output) and `duration` in milliseconds. Each runner prints its result JSON last, between `__TESTCRAFT_RESULT_BEGIN__` and `__TESTCRAFT_RESULT_END__` lines. See `docs/AI-AGENT-SPEC.md` §8.

```yaml
# Deployment creates ready-to-use pods
replicas: 2  # Warm pool size (1 for Rust, Ruby, PHP and Kotlin)
resources:
  requests:
    memory: "256Mi"  # 512Mi for Rust and Kotlin
    cpu: "100m"
```

### Location
- `docker/runners/` - Dockerfiles
- `k8s/runners/` - Kubernetes manifests
- `apps/api/src/modules/containers/orchestrator.ts`

---

## CI/CD Integration

### Jenkins

**Jenkinsfile:**
```groovy
@Library('testcraft') _

pipeline {
  stages {
    stage('Test') {
      steps {
        testcraft.run(
          plan: 'tests/api-tests.hocon',
          environment: 'staging'
        )
      }
    }
  }
}
```

The library has no `parallel` option. Thread groups in a plan run in parallel. To run several plans at once, use `testcraft.runParallel()`.

**Available Methods:**
- `testcraft.run()` - Execute a test plan
- `testcraft.validate()` - Validate HOCON on the API (`apiUrl` or `TESTCRAFT_API_URL`)
- `testcraft.importPlan()` - Import plan to server
- `testcraft.exportPlan()` - Export plan from server
- `testcraft.list()` - List plans on the server
- `testcraft.init()` - Write a starter plan (`name`, `dir`, `template`: `http`, `database` or `load`)
- `testcraft.runParallel()` - Run multiple plans in parallel Jenkins stages

### GitHub Actions

No workflow file ships with the repository. A step that runs the CLI:

```yaml
- name: Run TestCraft Tests
  run: |
    npm install -g @testcraft/cli
    testcraft run tests/api-tests.hocon \
      --api-url ${{ secrets.TESTCRAFT_API_URL }} \
      --environment staging \
      --format junit html \
      --ci
```

The CLI writes `test-report.<ext>` files to `./reports` (change with `-o`). With `--ci`, the CLI also exits 1 when tests fail.

### Location
- `jenkins/Jenkinsfile`
- `jenkins/vars/testcraft.groovy`
- `apps/cli/src/index.ts`

---

## Metrics & Monitoring

### Context Services

Not supported. `context-service.ts` defines `SystemResourceMonitor`, `HttpEndpointMonitor`, `PrometheusCollector`, `DatabaseMonitor` and `CustomMetricsCollector`, but no part of the API creates or starts them, and no API or plan setting turns them on. Reports show no service metrics.

The classes, for reference:

```typescript
// System resource monitor
const systemMonitor = new SystemResourceMonitor(5000);
serviceManager.register(systemMonitor);

// HTTP endpoint monitor
const httpMonitor = new HttpEndpointMonitor({
  endpoints: [
    { name: 'api', url: 'http://api.example.com/health' }
  ],
  interval: 10000,
});
serviceManager.register(httpMonitor);

// Prometheus collector
const prometheusCollector = new PrometheusCollector({
  endpoint: 'http://prometheus:9090',
  queries: [
    { name: 'http_requests_total', query: 'sum(http_requests_total)' }
  ],
});
serviceManager.register(prometheusCollector);

// Start all services
serviceManager.startAll();

// Get metrics snapshot
const metrics = serviceManager.getAllSnapshots();
```

### Available Service Types

| Service Type | Description | Metrics Collected |
|--------------|-------------|-------------------|
| `system` | System resources | CPU, memory, event loop lag |
| `prometheus` | Prometheus queries | Custom PromQL queries |
| `http` | HTTP endpoints | Response time, availability |
| `database` | Database health | Query time, connections |
| `custom` | User-defined | Any custom metrics |

### Location
- `apps/api/src/modules/context/context-service.ts`

---

## Logging System

### Features

- Structured JSON logging with pino
- Automatic sensitive data masking
- Log levels: trace, debug, info, warn, error, fatal (set with `LOG_LEVEL`, default `debug` when `NODE_ENV` is not `production`, else `info`; the app logger and the Fastify request logger use the same level)
- Pretty-printed output when `NODE_ENV` is not `production`
- Not supported: file rotation and log export. Logs go to standard output.

### Masked Patterns

Masks these patterns in the message string and in the fields of the object passed to a log call of the app logger (`common/logger.ts`):
- Passwords (`password=xxx`)
- API keys (`api_key=xxx`)
- Tokens (`token=xxx`, `Bearer xxx`)
- Secrets (`secret=xxx`)
- Connection string passwords (`postgresql://user:pass@host`)
- AWS keys (`AKIA...`)
- Any field named like `password`, `secret`, `token`, `apikey`, `api_key` or `authorization`

Not masked: credit card numbers, private keys, and the Fastify request log (its own logger, which logs request URLs as sent).

### Usage

```typescript
import { logger, createChildLogger } from '../common/logger.js';

logger.info({ executionId: '123' }, 'Test started');
logger.error({ error: err.message }, 'Test failed');

const log = createChildLogger({ executionId: '123' });
log.debug('Step finished');
```

### Location
- `apps/api/src/common/logger.ts`
