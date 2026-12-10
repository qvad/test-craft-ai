# TestCraft Development Guide

## Getting Started

### Prerequisites

- Node.js 20+
- Docker & Docker Compose
- Optional: a Kubernetes cluster (minikube/kind) and kubectl. Only the code-execution runners and the `k8s-pod` node need them.

### Setup

```bash
# Clone the repository
git clone https://github.com/qvad/test-craft-ai.git
cd test-craft-ai

# Install dependencies
npm install

# Start infrastructure (YugabyteDB only; waits until it accepts connections)
make docker-up

# Optional: apply Kubernetes manifests for runner pods (namespace testcraft-runners)
kubectl apply -k k8s/

# Start the API server (port 3000; runs migrations on startup)
npm run dev --workspace=apps/api

# In another terminal, start the web UI (port 4200)
npm run start:web

# Build the CLI
npm run build --workspace=apps/cli
```

### Project Structure

```
test-craft-ai/
├── apps/
│   ├── api/              # Backend API (Fastify)
│   ├── cli/              # CLI tool (Commander.js)
│   ├── mcp/              # MCP server (stdio)
│   └── web/              # Web UI (Angular 21, PrimeNG)
├── packages/
│   └── shared-types/     # Shared TypeScript definitions
├── docker/
│   └── runners/          # Language runner Dockerfiles
├── k8s/                  # Kubernetes manifests
├── tests/                # Node test framework and example plans
├── examples/             # feature-check, jmeter, sqlancer
├── scripts/              # Dev and K8s helper scripts
├── jenkins/              # Jenkins integration
├── docs/                 # Documentation
└── docker-compose.yaml   # Local infrastructure
```

---

## Architecture Overview

### Core Components

1. **API Server** (`apps/api/`) - Fastify-based REST API
2. **Web UI** (`apps/web/`) - Angular plan editor
3. **CLI Tool** (`apps/cli/`) - Command-line interface
4. **MCP Server** (`apps/mcp/`) - Model Context Protocol server for agents
5. **Shared Types** (`packages/shared-types/`) - TypeScript definitions
6. **Runners** (`docker/runners/`) - Language-specific Docker images
7. **Kubernetes** (`k8s/`) - Deployment manifests

### Module Structure

Modules in `apps/api/src/modules/` have no `index.ts`. Most follow this pattern:

```
module-name/
├── routes.ts         # API routes
├── <name>.ts         # Business logic, named by role (e.g. parser.ts, storage.ts)
└── types.ts          # Type definitions (optional)
```

API tests live in `apps/api/src/__tests__/`. The reporting module also keeps two `*.test.ts` files next to its code.

---

## Adding New Features

### Checklist

Before adding a feature:

1. [ ] Check `docs/FEATURES.md` for existing capabilities
2. [ ] Check `docs/ARCHITECTURE.md` for system design
3. [ ] Review related code in `apps/api/src/modules/`
4. [ ] Plan integration with existing systems

### Adding a New Node Type

1. **Register the type** in `apps/api/src/modules/testing/executor.ts`. Add it to `EXECUTABLE_NODE_TYPES` if it runs on its own, or to `PLAN_ONLY_NODE_TYPES` if only the plan runner handles it. Plan validation (`hocon/parser.ts`) reads both lists.

2. **Implement it** as a `case` in the `switch (nodeType)` of `executeNodeTest()` in the same file. It returns a `NodeResult` (`status: 'success' | 'error' | 'timeout'`, `output`, optional `error` and `extractedValues`):

```typescript
case 'new-sampler-type': {
  try {
    const result = await performAction(String(config.param1 ?? ''));
    return { status: 'success', output: result };
  } catch (err) {
    return { status: 'error', output: null, error: err instanceof Error ? err.message : String(err) };
  }
}
```

Plan-only behavior (controllers, config elements, thread groups) goes in `apps/api/src/modules/hocon/plan-runner.ts`.

3. **Add it to the web UI**: add the type to `SUPPORTED_NODE_TYPES` in `apps/web/src/app/shared/models/node.model.ts` and add an entry (label, description, icon, defaults, fields) in `apps/web/src/app/core/services/node-registry.service.ts`.

   Optional: add it to the `NodeType` union in `packages/shared-types/src/nodes.ts` and map the JMeter element in `apps/api/src/modules/jmeter/jmx-importer.ts`.

4. **Document** in `docs/HOCON-REFERENCE.md`:

```hocon
### New Sampler Type

\`\`\`hocon
{
  id = "new-sampler-1"
  type = "new-sampler-type"
  name = "My New Sampler"
  config {
    param1 = "value"
    param2 = 42
  }
}
\`\`\`
```

5. **Update `docs/FEATURES.md`** if it's a major feature.

### Adding a New API Endpoint

1. Create or update routes file in the appropriate module:

```typescript
// apps/api/src/modules/my-feature/routes.ts
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';

export async function myFeatureRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get('/my-endpoint', async (request, reply) => {
    // Implementation
  });
}
```

2. Register in `apps/api/src/main.ts`:

```typescript
import { myFeatureRoutes } from './modules/my-feature/routes.js';

// In registerRoutes():
await app.register(myFeatureRoutes, { prefix: '/api/v1/my-feature' });
```

3. Document in `docs/API-REFERENCE.md`.

### Adding a New CLI Command

1. Create command file:

```typescript
// apps/cli/src/commands/my-command.ts
import chalk from 'chalk';
import ora from 'ora';

interface MyCommandOptions {
  option1?: string;
}

export async function myCommand(arg: string, options: MyCommandOptions): Promise<void> {
  const spinner = ora('Processing...').start();

  try {
    // Implementation
    spinner.succeed(chalk.green('Done!'));
  } catch (err) {
    spinner.fail(chalk.red('Failed'));
    console.error(err);
    process.exit(1);
  }
}
```

2. Register in `apps/cli/src/index.ts`:

```typescript
import { myCommand } from './commands/my-command.js';

program
  .command('my-command <arg>')
  .description('Description of my command')
  .option('-o, --option1 <value>', 'Option description')
  .action(myCommand);
```

3. Document in `docs/CLI-REFERENCE.md`.

### Adding a New Language Runner

1. Create directory structure:

```
docker/runners/newlang/
├── Dockerfile
├── runner.sh
└── dependencies.txt (or equivalent)
```

2. Create Dockerfile:

```dockerfile
FROM newlang:latest

WORKDIR /app

# Install dependencies
COPY dependencies.txt .
RUN install-deps dependencies.txt

# Copy runner script
COPY runner.sh /runner.sh
RUN chmod +x /runner.sh

CMD ["sleep", "infinity"]
```

3. Create runner script:

```bash
#!/bin/bash
# runner.sh

CODE_FILE=$1
TIMEOUT=${2:-60}

# Execute with timeout
timeout $TIMEOUT newlang $CODE_FILE
```

4. Add Kubernetes manifest:

```yaml
# k8s/runners/newlang-deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: newlang-runner-pool
  namespace: testcraft-runners
spec:
  replicas: 2
  selector:
    matchLabels:
      app.kubernetes.io/name: testcraft
      testcraft.io/language: newlang
      testcraft.io/pool: warm
  template:
    metadata:
      labels:
        app.kubernetes.io/name: testcraft
        testcraft.io/language: newlang
        testcraft.io/pool: warm
    spec:
      serviceAccountName: testcraft-runner
      containers:
      - name: runner
        image: testcraft/runner-newlang:latest
        command: ["sleep", "infinity"]
        resources:
          requests:
            memory: "256Mi"
            cpu: "100m"
          limits:
            memory: "512Mi"
            cpu: "500m"
```

The API finds warm pods with the selector `testcraft.io/language=<lang>,testcraft.io/pool=warm` (`containers/k8s-client.ts`), so keep both labels.

5. Update `k8s/kustomization.yaml`.

6. Add the language in the API and build scripts:
   - `apps/api/src/modules/containers/types.ts`: the `SupportedLanguage` union, `SUPPORTED_LANGUAGES` and the runner config
   - `apps/api/src/common/constants.ts`: `SUPPORTED_LANGUAGES`
   - `apps/api/src/modules/containers/orchestrator.ts`: the dependency `switch`, the file name map and the list in `getPoolStatus()`
   - `apps/api/src/modules/execution/routes.ts`: the dependency schema and the sample code for `POST /test/:language`
   - `apps/api/src/config/index.ts`: `RUNNER_IMAGE_<LANG>`
   - `scripts/build-runners.sh` (`LANGUAGES`) and the `kind-load` target in `Makefile`

7. Document in `docs/FEATURES.md`.

---

## Testing

### Node Type Test Framework

The framework in `tests/framework/` holds 188 test cases over 101 node type names. Each case sends one node to `POST /api/v1/test/node` on a running API (default `http://localhost:3000/api/v1`, override with `API_URL`).

#### Running Node Tests

```bash
# List suites and the test count
npx tsx tests/framework/index.ts --list

# Run smoke tests (quick validation)
npm run test:smoke

# Run full test suite (all 188 tests)
npm run test:full

# Run specific categories
npm run test:samplers
npm run test:controllers
npm run test:assertions
npm run test:http

# Other suites: containers, database, variables, chaining
npx tsx tests/framework/index.ts database
```

#### Test Coverage

`/test/node` runs only the 32 types in `EXECUTABLE_NODE_TYPES`. Cases for plan-only types (controllers, config elements, thread groups) and for types with no implementation (AI nodes, Kafka, gRPC, JMS, listeners and others) get `status: error`. For full feature coverage of real plan runs, use `examples/feature-check`.

The cases cover these categories:

| Category | Node Types | Tests |
|----------|------------|-------|
| Samplers | http-request, graphql-request, jdbc-request, grpc-request, websocket-request, kafka-producer/consumer, mongodb-request, tcp, smtp, ftp, ldap, jms, shell-command, script-sampler | 30+ |
| Controllers | loop, while, foreach, if, switch, transaction, throughput, parallel, runtime, interleave, random, once-only, module, include | 20+ |
| Timers | constant, uniform-random, gaussian-random, poisson-random, constant-throughput, synchronizing, precise-throughput | 10+ |
| Assertions | response, json, json-schema, duration, size, xpath, md5, compare, html, xml, jsr223, beanshell | 20+ |
| Extractors | json, regex, css, xpath, boundary | 10+ |
| Config Elements | http-defaults, http-header-manager, http-cookie-manager, jdbc-connection, csv-data-set, counter, random-variable, user-defined-variables, dns-cache-manager | 15+ |
| Preprocessors/Postprocessors | user-parameters, html-link-parser, jsr223-preprocessor/postprocessor, beanshell-preprocessor/postprocessor | 10+ |
| Listeners | view-results-tree, summary-report, aggregate-report, backend-listener, simple-data-writer | 5 |
| Thread Groups | root, thread-group, setup-thread-group, teardown-thread-group | 5 |
| AI Nodes | ai-test-generator, ai-data-generator, ai-response-validator, ai-load-predictor, ai-anomaly-detector, ai-scenario-builder, ai-assertion, ai-extractor, ai-script | 9 |
| Containers | docker-run, k8s-deploy, k8s-pod | 10 |
| Database | yugabyte-request, postgresql-request, database-request | 6 |

#### Infrastructure-Dependent Tests

These tests need external infrastructure. They run unless you set the skip flag to `true`. The framework does not detect missing infrastructure.

| Node Type | Requirement | Skip Flag |
|-----------|-------------|-----------|
| `docker-run` | Docker daemon | `SKIP_DOCKER_TESTS=true` |
| `k8s-deploy`, `k8s-pod` | Kubernetes cluster | `SKIP_K8S_TESTS=true` |
| `yugabyte-request`, `postgresql-request`, `database-request` | YugabyteDB | `SKIP_DB_TESTS=true` |
| `websocket-request` | External WebSocket server | `SKIP_WEBSOCKET_TESTS=true` |

`k8s-deploy` is not an executable type, so its cases fail even with the infrastructure up. `yugabyte-request` and `database-request` run as `postgresql-request`. The chaining tests run only when `SKIP_CHAIN_TESTS=false`.

**Running with full infrastructure:**

```bash
# Start infrastructure
make docker-up

# Run all tests including infrastructure-dependent ones
npm run test:full
```

#### Test Structure

```
tests/framework/
├── index.ts                    # Test suite entry point
├── test-runner.ts              # Test execution engine
└── test-cases/
    ├── sampler-tests.ts        # HTTP, GraphQL, Shell, Script samplers
    ├── controller-tests.ts     # Loop, If, While, ForEach, etc.
    ├── assertion-extractor-tests.ts  # Response, JSON, Schema assertions
    ├── container-tests.ts      # Docker and Kubernetes tests
    ├── database-tests.ts       # YugabyteDB/PostgreSQL tests
    ├── variable-substitution-tests.ts  # ${variable} substitution
    ├── thread-group-tests.ts   # Root and thread group tests
    ├── config-element-tests.ts # HTTP defaults, CSV, Counter, etc.
    ├── preprocessor-postprocessor-tests.ts  # Pre/post processors
    ├── more-assertion-tests.ts # XPath, MD5, HTML, XML assertions
    ├── more-controller-tests.ts # Runtime, Random, Module controllers
    ├── listener-tests.ts       # Result listeners
    ├── more-sampler-tests.ts   # JDBC, TCP, SMTP, Kafka, etc.
    ├── ai-node-tests.ts        # AI-powered nodes
    └── chaining-tests.ts       # Multi-step chains
```

#### Adding a New Node Type Test

```typescript
// tests/framework/test-cases/my-tests.ts
import type { TestCase } from '../test-runner';

export const myTests: TestCase[] = [
  {
    id: 'my-node-basic',
    name: 'My Node - Basic Test',
    description: 'Test basic functionality',
    nodeType: 'my-node-type',
    category: 'samplers',
    config: {
      type: 'my-node-type',
      param1: 'value',
    },
    inputs: {},
    expectedOutput: {
      status: 'success',
      customValidator: (result: any) => result.output?.isValid === true,
    },
    timeout: 5000,
    tags: ['my-node', 'basic'],
    skip: process.env.SKIP_MY_TESTS === 'true',  // Optional skip flag
  },
];

export default myTests;
```

Then register in `tests/framework/index.ts`:

```typescript
import myTests from './test-cases/my-tests';

const allTests = [
  // ...existing tests
  ...myTests,
];
```

---

### Unit Tests

The API and MCP server use Vitest. The web app uses `ng test`.

```bash
# Run all tests (turbo)
npm test

# Run specific workspace tests
npm run test:api
npm run test:web
cd apps/api && npx vitest run
cd apps/web && npx ng test --watch=false
cd apps/mcp && npx vitest run

# Run with coverage
npm run test:coverage

# Run in watch mode (API)
cd apps/api && npx vitest
```

Current counts: API 699 passed and 1 skipped, web 370 passed, MCP 56 passed, CLI 17 passed (`npm test -w apps/cli`). The 14 tests in `apps/api/src/__tests__/docker-integration.test.ts` need a running API (`API_URL`, default `http://localhost:3000/api/v1`) and Docker. When the API does not answer on `/health`, they are skipped and the suite name says why.

### Writing Unit Tests

Use Vitest for API and MCP tests:

```typescript
// my-feature.test.ts
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MyFeature } from './my-feature';

describe('MyFeature', () => {
  let feature: MyFeature;

  beforeEach(() => {
    feature = new MyFeature();
  });

  it('should do something', () => {
    const result = feature.doSomething();
    expect(result).toBe('expected');
  });

  it('should handle errors', async () => {
    await expect(feature.failingMethod()).rejects.toThrow('Expected error');
  });
});
```

### Test Naming Conventions

- API and MCP tests: `*.test.ts` (Vitest includes `src/**/*.test.ts`)
- Web tests: `*.spec.ts`
- Integration tests use the same suffix, for example `apps/api/src/__tests__/docker-integration.test.ts`

---

## Code Style

### TypeScript

- Use strict mode
- Explicit return types for public functions
- Interfaces for object shapes
- Enums for fixed sets of values

```typescript
// Good
export interface UserConfig {
  name: string;
  timeout?: number;
}

export function createUser(config: UserConfig): User {
  // ...
}

// Avoid
export function createUser(config: any) {
  // ...
}
```

### Naming Conventions

| Type | Convention | Example |
|------|------------|---------|
| Files | kebab-case | `context-manager.ts` |
| Classes | PascalCase | `ExecutionContextManager` |
| Functions | camelCase | `getVariable()` |
| Constants | SCREAMING_SNAKE | `MAX_TIMEOUT` |
| Interfaces | PascalCase, no `I` prefix | `UserConfig` |
| Types | PascalCase | `VariableScope` |

### Comments

- Use JSDoc for public APIs
- Inline comments for complex logic
- TODO format: `// TODO: description`

```typescript
/**
 * Execute a test node and return the result.
 *
 * @param node - The node to execute
 * @param context - Execution context with variables and connections
 * @returns The step result with status, assertions, and metrics
 */
export async function executeNode(
  node: TestNode,
  context: ExecutionContextManager
): Promise<StepResult> {
  // ...
}
```

---

## Documentation Updates

When making changes, update the relevant documentation:

| Change Type | Update |
|-------------|--------|
| New feature | `docs/FEATURES.md` |
| New node type | `docs/HOCON-REFERENCE.md` |
| New API endpoint | `docs/API-REFERENCE.md` |
| New CLI command | `docs/CLI-REFERENCE.md` |
| Architecture change | `docs/ARCHITECTURE.md` |
| New language runner | `docs/FEATURES.md` |

---

## Debugging

### API Server

```bash
# Run with debug logging
LOG_LEVEL=debug npm run dev --workspace=apps/api

# JSON logs instead of pretty output
LOG_FORMAT=json npm run dev --workspace=apps/api
```

### Kubernetes Pods

```bash
# View runner pod logs
kubectl logs -n testcraft-runners -l testcraft.io/language=python -f

# Exec into a runner pod
kubectl exec -it -n testcraft-runners <pod-name> -- /bin/bash

# View pod status
kubectl get pods -n testcraft-runners -w
```

### Database

```bash
# Connect to YugabyteDB (YSQL listens on the container IP, not localhost)
docker compose exec yugabyte bash -c 'ysqlsh -h $(hostname -i) -p 5433 -U yugabyte -d testcraft'

# View tables
\dt

# Query saved plans
SELECT id, name, updated_at FROM test_plans_hocon ORDER BY updated_at DESC LIMIT 10;
```

Plan runs are kept in API memory, not in the database: the last 200 runs, and at most 100 000 steps over all finished runs. The oldest finished runs are dropped first. A finished run's stream replays only start, log, error and completed events. Use `GET /api/v1/plans/executions` to list them.

---

## Release Process

1. Update version in `package.json` files
2. Create git tag
3. Build and publish Docker images
4. Publish npm packages

The repository has no `CHANGELOG.md`.

```bash
# Tag release
git tag -a v1.2.0 -m "Release v1.2.0"
git push origin v1.2.0

# Build and push Docker images (build context is the repository root, as in docker-compose.yaml)
docker build -f apps/api/Dockerfile -t testcraft/api:v1.2.0 .
docker push testcraft/api:v1.2.0

# Publish CLI
npm publish --workspace=apps/cli
```

---

## Getting Help

- Check existing documentation in `docs/`
- Search existing issues
- Create a new issue with:
  - Clear description
  - Steps to reproduce
  - Expected vs actual behavior
  - Environment details
