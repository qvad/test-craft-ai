# TestCraft CLI Reference

## Installation

The CLI is in `apps/cli`. Build it from the repository root:

```bash
npm install
npm run build -w @testcraft/cli
node apps/cli/dist/index.js --help
```

The examples below write `testcraft`. Without a global install, run `node apps/cli/dist/index.js` instead.

The CLI runs plans through the TestCraft API. It sends the API key from `--api-key` or `TESTCRAFT_API_KEY` as the `X-API-Key` header, on HTTP requests and on the run stream. A 401 or 403 error says which key to set. Without a key, start the API with `AUTH_SKIP_IN_DEV=true`. With that setting the API accepts only requests to `localhost`, `127.0.0.1` or `::1`, so use one of those names in `--api-url` (the default `http://localhost:3000` works). Another host name gets `403` unless the API sets `AUTH_SKIP_ALLOWED_HOSTS`.

## Commands

### `testcraft run`

Execute a test plan.

```bash
testcraft run <file> [options]
```

**Arguments:**
- `<file>` - Path to a HOCON test plan file, or a JMeter `.jmx` file. The API converts a `.jmx` file for this run and does not store it.

**Options:**
| Option | Description | Default |
|--------|-------------|---------|
| `-e, --environment <env>` | Environment name sent with the run | - |
| `-v, --var <vars...>` | Variables as `KEY=VALUE`, also read by `${__P(KEY)}`. Takes several values and can be repeated. A value without `=` is ignored with a warning. | - |
| `-o, --output <dir>` | Output directory for reports. It is created if missing. If it cannot be created or written, the CLI exits 2 before the run starts. | `./reports` |
| `-f, --format <formats...>` | Report formats: `json`, `junit`, `html`, `markdown`, `csv`. Takes several values, separated by spaces or commas, and can be repeated. An unknown format exits 2 before the run starts. | `json junit` |
| `--csv <files...>` | CSV files read by CSV Data Set Config elements (`.jmx` only). Each data set's file name is matched by the path as written in the plan, then by a unique path suffix, then by a unique file name. A path given twice is an error. | - |
| `--api-url <url>` | TestCraft API server URL | `TESTCRAFT_API_URL`, else `http://localhost:3000` |
| `--api-key <key>` | API key, sent as `X-API-Key` | `TESTCRAFT_API_KEY` |
| `--dry-run` | Ask the API to validate the plan, then print the nodes and warnings without running | `false` |
| `--verbose` | Also print each node when it starts | `false` |
| `--ci` | Also exit 1 when tests fail | `false` |

`-v`, `-f` and `--csv` take every value up to the next option. Put `<file>` before them: `testcraft run -v A=1 plan.conf` fails with `missing required argument 'file'`.

Reports are written to the output directory as `test-report.json`, `test-report.xml` (JUnit), `test-report.html`, `test-report.md` and `test-report.csv`, one file per requested format.

Ctrl-C cancels the run on the server. The CLI waits until the teardown thread groups finish, writes the reports and exits 130. A second Ctrl-C also stops the teardown (it sends `{"force": true}`) and exits 130 at once. SIGTERM, which CI systems send when a job is cancelled or times out, also cancels the run: the CLI exits 143 as soon as the API accepts the cancel (at most 10 s), and the teardown still runs on the server. A second signal stops the teardown too.

The CLI prints the summary first, then writes the reports. When the server reports a run error (`execution:error`), the CLI prints it, writes the reports the server has for the run and exits 1. If a report cannot be written, the CLI prints `Could not write reports: <reason>` and exits 1 when the run itself passed; otherwise it keeps the run's exit code.

The CLI follows the run on a WebSocket stream and pings it every 15 s. When the stream closes, fails or does not answer a ping, the CLI prints `Stream lost; following the run by polling` and reads the run status every 2 s until the run ends, then prints the summary and writes the reports as usual. When nothing comes from the server for 60 s, it prints `Lost contact with the server; run <id> may still be running there` and exits 1. The run is not cancelled. Each API request times out after 30 s.

Total Tests counts samples. Skipped steps and transaction-controller parents are not in it: `Skipped` has its own line, and `Transactions` is shown when the plan has transaction controllers.

The summary prints `Reason: ...` when the result is not success, for example `Reason: 2 of 15 steps failed` or `Reason: No step passed: every step was skipped or disabled`. It prints `Error: ...` only when the run error differs from the reason.

When the API refuses a request, the CLI prints `Execution failed` and then `<error>: <message>` from the response, for example:

```
✖ Execution failed
Too Many Requests: 20 plan runs are already running (PLAN_MAX_CONCURRENT_RUNS); wait for one to end
```

`--dry-run` prints the server's errors and warnings. It exits 1 when the plan is invalid, including a parse error (HTTP 400), and 0 otherwise.

**Examples:**

```bash
# Basic execution
testcraft run tests/api-tests.hocon

# With environment and variables
testcraft run tests/api-tests.hocon \
  --environment production \
  --var API_KEY=secret123 \
  --var BASE_URL=https://api.prod.com

# CI mode with multiple report formats
testcraft run tests/api-tests.hocon \
  --api-url https://testcraft.company.com \
  --format json --format junit --format html \
  --output ./reports \
  --ci

# JMeter plan with the CSV file it reads
testcraft run tests/shop.jmx --csv tests/users.csv --ci

# Dry run for validation
testcraft run tests/api-tests.hocon --dry-run
```

---

### `testcraft validate`

Validate a HOCON test plan without executing. The command sends the file to `POST /api/v1/plans/validate`, so the API parser and validator check it, and prints the errors and warnings they return. The plan info shows the plan name, description and the number of top-level nodes.

With `--offline` the command does not call the API. It runs text checks only: `testcraft`, `plan`, a `name`, `nodes`, and balanced braces and brackets (strings and comments are skipped). It warns when there is no `version` (quoted or not) and when the file uses `${env.NAME}`; the warning advises `${__P(name,default)}` and `-v name=value`. These checks do not parse HOCON. The plan info shows "Nodes (all levels)": the number of quoted `type` values in the file.

```bash
testcraft validate <file> [options]
```

**Arguments:**
- `<file>` - Path to the HOCON test plan file

**Options:**
| Option | Description | Default |
|--------|-------------|---------|
| `--strict` | Fail on warnings | `false` |
| `--offline` | Run the local text checks only, without the API | `false` |
| `--api-url <url>` | TestCraft API server URL | `TESTCRAFT_API_URL`, else `http://localhost:3000` |
| `--api-key <key>` | API key, sent as `X-API-Key` | `TESTCRAFT_API_KEY` |

The command exits 1 when it finds an error, or a warning with `--strict`. It also exits 1 when the API cannot be reached. Pass `--offline` to run the local checks instead.

**Examples:**

```bash
# Basic validation
testcraft validate tests/api-tests.hocon

# Strict validation (fail on warnings)
testcraft validate tests/api-tests.hocon --strict

# Text checks only, no API
testcraft validate tests/api-tests.hocon --offline
```

**Output:**

```
✔ Validation passed

Warnings:
  ⚠ HTTP request "Get users" has no url or server name; the step will fail

Plan Info:
  Name: API Tests
  Description: Comprehensive API test suite
  Top-level nodes: 2
```

---

### `testcraft import`

Import a HOCON test plan to the server.

```bash
testcraft import <file> [options]
```

**Arguments:**
- `<file>` - Path to the HOCON test plan file

**Options:**
| Option | Description | Default |
|--------|-------------|---------|
| `--api-url <url>` | TestCraft API server URL | `TESTCRAFT_API_URL`, else `http://localhost:3000` |
| `--api-key <key>` | API key, sent as `X-API-Key` | `TESTCRAFT_API_KEY` |
| `--name <name>` | Override plan name | - |

**Examples:**

```bash
# Import a test plan
testcraft import tests/api-tests.hocon --api-url https://testcraft.company.com

# Import with custom name
testcraft import tests/api-tests.hocon --name "Production API Tests v2"
```

**Output:**

```
✔ Test plan imported

Imported Plan:
  ID: ce897f5a-fb2a-445a-b36b-41bf5e361799
  Name: API Tests
  Version: 1

To run this plan:
  testcraft run tests/api-tests.hocon
```

---

### `testcraft import-jmx`

Convert a JMeter `.jmx` plan and store it on the server.

```bash
testcraft import-jmx <file> [options]
```

**Arguments:**
- `<file>` - Path to the `.jmx` file

**Options:**
| Option | Description | Default |
|--------|-------------|---------|
| `--api-url <url>` | TestCraft API server URL | `TESTCRAFT_API_URL`, else `http://localhost:3000` |
| `--api-key <key>` | API key, sent as `X-API-Key` | `TESTCRAFT_API_KEY` |
| `--name <name>` | Plan name | name in the `.jmx` file |
| `--csv <files...>` | CSV files read by CSV Data Set Config elements; their content is stored in the plan. Each data set's file name is matched by the path as written in the plan, then by a unique path suffix, then by a unique file name. A path given twice is an error. | - |
| `--out <file>` | Also write the converted HOCON to this file | - |

The output shows the plan ID and name, how many elements were imported and skipped, and a warning for each skipped element.

**Examples:**

```bash
testcraft import-jmx examples/jmeter/shop-api-suite.jmx \
  --csv examples/jmeter/users.csv \
  --out shop-api-suite.conf
```

---

### `testcraft export`

Export a test plan from the server to a HOCON file.

```bash
testcraft export <id> <file> [options]
```

**Arguments:**
- `<id>` - Test plan ID
- `<file>` - Output file path

**Options:**
| Option | Description | Default |
|--------|-------------|---------|
| `--api-url <url>` | TestCraft API server URL | `TESTCRAFT_API_URL`, else `http://localhost:3000` |
| `--api-key <key>` | API key, sent as `X-API-Key` | `TESTCRAFT_API_KEY` |

**Examples:**

```bash
# Export a test plan
testcraft export ce897f5a-fb2a-445a-b36b-41bf5e361799 ./exported-plan.hocon

# Export to specific location
testcraft export ce897f5a-fb2a-445a-b36b-41bf5e361799 /path/to/tests/exported.hocon --api-url https://testcraft.company.com
```

---

### `testcraft list`

List test plans on the server. It shows the first 20 plans; the header shows the total.

```bash
testcraft list [options]
```

**Options:**
| Option | Description | Default |
|--------|-------------|---------|
| `--api-url <url>` | TestCraft API server URL | `TESTCRAFT_API_URL`, else `http://localhost:3000` |
| `--api-key <key>` | API key, sent as `X-API-Key` | `TESTCRAFT_API_KEY` |
| `--tags <tags...>` | Filter by tags. Takes several values; a plan with any of them is listed. | - |
| `--search <query>` | Search by name/description | - |
| `--json` | Output as JSON | `false` |

**Examples:**

```bash
# List all plans
testcraft list --api-url https://testcraft.company.com

# Search plans
testcraft list --search "user authentication"

# JSON output for scripting
testcraft list --json | jq '.items[].name'
```

**Output:**

```
Test Plans (5 total)
────────────────────────────────────────────────────────────────────────────────
API Tests (ce897f5a-fb2a-445a-b36b-41bf5e361799)
  Comprehensive API test suite
  Tags: api, integration
  Updated: 1/15/2024, 10:30:00 AM

User Authentication Tests (0b6e1f7c-3d2a-4f5e-9a8b-7c6d5e4f3a2b)
  Test user login, logout, and session management
  Tags: auth, security
  Updated: 1/14/2024, 3:45:00 PM
```

---

### `testcraft init`

Create a sample test plan from a template.

```bash
testcraft init [options]
```

**Options:**
| Option | Description | Default |
|--------|-------------|---------|
| `-t, --template <template>` | Template type | `http` |
| `-o, --output <file>` | Output file path | `test-plan.conf` |

**Templates:**
- `http` - HTTP API test with one request and a status assertion
- `database` - `postgresql-request` query on PostgreSQL or YugabyteDB
- `load` - Thread group with 10 threads and a duration assertion

Each template validates with no errors or warnings and runs as written against a local API. Values come from run properties with defaults, so `-v` changes them:
- `http`: `baseUrl` (default `http://localhost:3000`, the API server itself) and `healthPath` (default `/api/v1/health`). The request runs on the API server, so the default works offline.
- `database`: `dbHost`, `dbPort`, `dbName`, `dbUser`, `dbPassword` (YugabyteDB defaults: `127.0.0.1`, `5433`, `yugabyte`, `yugabyte`, `yugabyte`). The query is `SELECT 1 AS one`.
- `load`: `baseUrl` and `path`, with 10 threads, `rampUp = 5` and `loops = 10`.

There is no `ai` template: the API does not run AI node types. An unknown template name prints the template list and exits 1.

**Examples:**

```bash
# Create the HTTP template
testcraft init

# Create the database template
testcraft init --template database --output tests/db-test.conf

# Create the load template
testcraft init -t load -o load-test.conf
```

---

### `testcraft version`

Print the CLI version, the Node.js version and the platform. `testcraft --version` (or `-V`) prints only the version number.

---

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `TESTCRAFT_API_URL` | Default API server URL for `run`, `import`, `import-jmx`, `export` and `list` | `http://localhost:3000` |
| `TESTCRAFT_API_KEY` | API key for every server command, sent as `X-API-Key`. `--api-key` overrides it. | none |

The CLI also loads a `.env` file from the current directory.

---

## Exit Codes

| Code | Description |
|------|-------------|
| `0` | Success. Also a run with failed tests when `--ci` is not set. |
| `1` | Failed tests with `--ci`; a run that ended in an error or was cancelled on the server; a plan that could not be read, sent or run; a server or network error in any command; `validate` errors (or warnings with `--strict`); an unknown option or a missing argument; lost contact with the server while following a run; reports that could not be written for a run that passed |
| `2` | A wrong option value found before the run: an unknown report format (`-f`) or an output directory (`-o`) that cannot be written |
| `130` | The run was cancelled with Ctrl-C |
| `143` | The run was cancelled with SIGTERM |

---

## CI/CD Usage

### Jenkins

```groovy
pipeline {
  environment {
    TESTCRAFT_API_URL = credentials('testcraft-api-url')
  }
  stages {
    stage('Test') {
      steps {
        sh '''
          testcraft run tests/api-tests.hocon \
            --environment ${ENVIRONMENT} \
            --format junit --format html \
            --output test-reports \
            --ci
        '''
      }
      post {
        always {
          junit 'test-reports/test-report.xml'
          publishHTML([
            reportDir: 'test-reports',
            reportFiles: 'test-report.html',
            reportName: 'TestCraft Report'
          ])
        }
      }
    }
  }
}
```

### GitHub Actions

```yaml
- name: Run Tests
  env:
    TESTCRAFT_API_URL: ${{ secrets.TESTCRAFT_API_URL }}
  run: |
    npm ci
    npm run build -w @testcraft/cli
    node apps/cli/dist/index.js run tests/api-tests.hocon \
      --environment ${{ github.ref == 'refs/heads/main' && 'production' || 'staging' }} \
      --format junit --format html \
      --output test-reports \
      --ci

- name: Upload Results
  uses: actions/upload-artifact@v4
  with:
    name: test-reports
    path: test-reports/
```

### GitLab CI

```yaml
test:
  script:
    - npm ci
    - npm run build -w @testcraft/cli
    - node apps/cli/dist/index.js run tests/api-tests.hocon --format junit --output test-reports --ci
  artifacts:
    reports:
      junit: test-reports/test-report.xml
```

---

## Troubleshooting

### Connection Refused

```
✖ Execution failed
connect ECONNREFUSED ::1:3000; connect ECONNREFUSED 127.0.0.1:3000 (POST http://localhost:3000/api/v1/plans/execute)
```

The line lists each address that refused the connection, then the request.

**Solution:** Ensure the TestCraft API server is running and accessible.

```bash
# Check if server is running
curl http://localhost:3000/api/v1/health

# Use correct API URL
testcraft run tests/plan.hocon --api-url http://actual-server:3000
```

### Unauthorized

```
✖ Execution failed
Unauthorized: No authentication provided
```

**Solution:** The API requires a credential. Pass `--api-key <key>` or set `TESTCRAFT_API_KEY`. For local development you can start the API with `AUTH_SKIP_IN_DEV=true` instead.

### Validation Failed

```
✖ Validation failed

Errors:
  ✗ Missing root "testcraft" element
  ✗ Missing "plan" element
```

**Solution:** Check your HOCON syntax. Ensure the file follows the correct structure.

### Timeout Error

```
✗ Get users (30001ms)
  └─ Node timed out after 30000 ms
```

**Solution:** A node with a `timeout` value (in milliseconds) fails when it runs longer. Raise the value on that node or remove it. An HTTP request also has `responseTimeout` in its `config` (default 30000 ms).

```hocon
{
  name = "Get users"
  type = "http-request"
  timeout = 60000
  config {
    responseTimeout = 60000
  }
}
```
