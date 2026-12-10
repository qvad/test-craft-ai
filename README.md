# TestCraft AI

TestCraft AI is a visual editor and runner for test plans. You build a plan as a tree of samplers, controllers, assertions and extractors, run it on the API server, and watch each step arrive live. Plans are stored as HOCON. JMeter `.jmx` suites can be imported and run as they are.

![TestCraft AI editor after a run, Editorial Gold theme](docs/screenshots/editor-dark.png)

![The same run in the Paper & Ink theme](docs/screenshots/editor-light.png)

## What it does

- **Plan editor.** A tree of 59 node types: thread groups, HTTP, GraphQL, JDBC, PostgreSQL, TCP, WebSocket, shell and script samplers, Docker run and stop, 14 controllers, 5 timers, 9 assertions, 5 extractors, and config elements (HTTP defaults, headers, cookies, auth, CSV data set, counters, variables). The engine follows JMeter semantics for scoping, variables and `${__P(name,default)}` properties.
- **Live runs.** Run sends the plan to the API, which streams one row per executed step over a WebSocket. Each row expands to show the request, the response, every assertion and the extracted variables. Use "Failed only" to see just the failures.
- **JMeter import.** The importer converts a `.jmx` file and any CSV files its CSV Data Set elements read into a TestCraft plan. It reports how many elements it imported and lists each one it skipped and why. Import works in the UI (Import button, drag and drop), the CLI (`testcraft import-jmx`, `testcraft run plan.jmx`), the REST API (`POST /api/v1/plans/import-jmx`) and MCP (`import_jmx`).
- **Reports.** The API keeps recent runs and their steps in memory: the last 200 runs and at most 100,000 steps over all finished runs, for run status and for the Reports page. The oldest finished runs are dropped first. A restart clears them. You can export a run as JSON, JUnit XML, HTML, Markdown or CSV.
- **MCP server.** `apps/mcp` lets an agent such as Claude Code list, import, validate, run and cancel plans and read their reports. See [docs/MCP.md](docs/MCP.md).
- **Ten themes.** These are the palettes of our Caddy dashboard. The default is Editorial Gold; Paper & Ink is the light theme. Pick one with the palette button in the toolbar, or open the app with `?theme=<id>`.
- **AI auto-fill (optional).** When the API has an AI provider configured, the node panel can fill a node's fields from a plain-language description. Without a provider the AI controls are hidden.

TestCraft does not generate load. A thread group starts its threads over `rampUp` seconds, runs them at the same time, and repeats its children `loops` times or for `duration` seconds. A run allows at most 200 threads and records at most 10,000 steps.

## Quick start

Requirements: Node.js 20 or newer, and Docker for the YugabyteDB database.

```bash
npm install
make docker-up          # YugabyteDB on port 5433
AUTH_SKIP_IN_DEV=true npm run start:api   # API on http://localhost:3000, no login
npm run start:web       # UI on http://localhost:4200
```

Without `AUTH_SKIP_IN_DEV=true` the API asks for a login, and the CLI, which sends none, gets `Unauthorized`.

With `AUTH_SKIP_IN_DEV=true` every request runs as admin, so the API is local only. It listens on 127.0.0.1 unless `HOST` is set, and it answers only requests to `localhost`, `127.0.0.1` or `::1`. Requests to another host name get `403`. To reach it from another machine, set `HOST=0.0.0.0` and list the name in `AUTH_SKIP_ALLOWED_HOSTS`.

If port 5433 is taken, move the database and point the API at it:

```bash
YB_YSQL_PORT=15433 make docker-up
DB_PORT=15433 AUTH_SKIP_IN_DEV=true npm run start:api
```

## Run the JMeter example

`examples/jmeter` holds a small shop API (`demo-api.mjs`, no dependencies) and a suite that tests it (`shop-api-suite.jmx` with `users.csv`). The suite signs in three CSV users and calls five endpoints. It uses JSON and regex extractors, an If controller, a transaction controller, cookies, and JSON, response and duration assertions.

The CLI runs plans through the API, so start the API first (see Quick start).

```bash
node examples/jmeter/demo-api.mjs 18080 &
npm run build -w @testcraft/cli
node apps/cli/dist/index.js run examples/jmeter/shop-api-suite.jmx --csv examples/jmeter/users.csv --ci
```

In the UI, click Import, drop both files, check the preview, then click "Save and open" and Run.

![JMeter import preview](docs/screenshots/jmx-import.png)

Results checked on 2026-12-08:

| Check | Result |
|-------|--------|
| Apache JMeter 5.6.3, same suite | 48 HTTP samples, 0 errors |
| TestCraft, same suite | 54 steps (48 HTTP samples and 6 transactions), 54 passed |
| Demo server request log after the TestCraft run | 48 requests, the same count as JMeter |
| Import preview | 30 elements: 29 imported, 1 skipped (View Results Tree, with the reason shown) |
| UI end to end in headless Chrome | import, run and reports page; 0 console errors |
| Same suite through the MCP server, demo server running | 54 of 54 passed |
| Same suite through the MCP server, demo server stopped | run failed: 48 of 48 HTTP samples failed with `ECONNREFUSED` |

## Feature check

`examples/feature-check/run.mjs` runs one small plan per feature on a live API. Each correct plan must pass. Each broken plan (wrong status, wrong JSON value, bad SQL, exit code 3, missing image, and so on) must fail with an error message. Controllers are checked by counting the requests that reach the fixture server, so a loop of 3 must send exactly 3.

It starts its own fixture servers on ports 18090 (HTTP), 18091 (TCP) and 18092 (WebSocket). The SQL cases need YugabyteDB, and the `docker-run` cases need Docker.

```bash
node examples/feature-check/run.mjs --db-port 5433
```

On 2026-12-08 it ran 73 cases: 49 that must pass and 24 that must fail. All 73 behaved as expected. Covered: HTTP, GraphQL, PostgreSQL on YugabyteDB, shell, JavaScript script, TCP, WebSocket and `docker-run` samplers; 7 assertion types; 5 extractor types; 14 controllers; 4 timers; 6 config elements and the `__P()` function; thread counts; setup and teardown groups.

`examples/feature-check/lifecycle.mjs` checks that runs clean up after themselves. It needs Docker and runs 8 cases: a `docker-run` timeout stops the container; cancel stops a running container and a running shell command; teardown groups run after a cancel, after stop-on-error and after a failed setup; a database that never gets ready fails its step; the run status shows the container output. On 2026-12-08 all 8 passed.

```bash
node examples/feature-check/lifecycle.mjs
```

## SQLancer example

`examples/sqlancer/postgres-sqlancer.conf` starts PostgreSQL in Docker, runs the [SQLancer](https://github.com/sqlancer/sqlancer) fuzzer against it from a Java container, then stops PostgreSQL and removes the Docker network in a teardown group. The teardown runs even when the fuzzer fails or the run is cancelled.

```bash
sh examples/sqlancer/fetch.sh    # downloads SQLancer 2.0.0 and 3 libraries, checks SHA-256
node apps/cli/dist/index.js run examples/sqlancer/postgres-sqlancer.conf \
  -v jarDir=$PWD/examples/sqlancer/jars seconds=30 --ci
```

Variables: `seconds` (fuzzing time, default 30) and `pgTag` (PostgreSQL image tag, default 13). SQLancer 2.0.0 works with PostgreSQL 13. On PostgreSQL 15 and 16 it exits with code 255, because those versions reject some of the SQL it generates. Ctrl-C in the CLI cancels the run on the server and waits for the teardown; a second Ctrl-C exits at once. Stopping the API (SIGTERM or Ctrl-C) also cancels running plans and waits up to 25 seconds for their teardown. Two plans that run at the same time cannot use the same container name: the second one fails with a message instead of removing the first one's container.

## AI provider

AI is off unless the API has a key or an endpoint. Set these before starting the API:

| Variable | Default | Use |
|----------|---------|-----|
| `AI_PROVIDER` | `anthropic` | `anthropic`, or `openai` for any OpenAI-compatible server (LM Studio, Ollama, vLLM) |
| `AI_API_KEY` | `ANTHROPIC_API_KEY` if set | Provider key; optional for a local OpenAI-compatible server |
| `AI_BASE_URL` | none | Required for `openai`, for example `http://localhost:1234/v1`; optional override for `anthropic` |
| `AI_MODEL` | `claude-opus-5-5` | Model id |

`GET /api/v1/ai/status` reports whether AI is configured. `POST /api/v1/ai/chat` sends messages to the provider. It returns 503 when no provider is configured and 502 when the provider fails.

## Commands

| Command | What it does |
|---------|--------------|
| `npm run build` | Builds all 5 packages with Turborepo |
| `npm run test:api` | API tests (Vitest) |
| `npm run test:web` | UI tests (Vitest through Angular) |
| `npm test -w @testcraft/mcp` | MCP server tests against a fake API |
| `npm run test:full` | Node-type suite against a running API |
| `make k8s-up` / `make k8s-down` | Deploy or remove the stack on Kubernetes |

CLI (`apps/cli`, binary `testcraft`): `run`, `validate`, `import`, `import-jmx`, `export`, `list`, `init`. See [docs/CLI-REFERENCE.md](docs/CLI-REFERENCE.md).

Test results on 2026-12-10: build 5 of 5 packages; API 699 passed and 1 skipped; UI 370 passed; MCP 56 passed; CLI 17 passed.

## Layout

```
apps/api      Fastify API and test engine (port 3000)
apps/web      Angular 21 + PrimeNG UI (port 4200)
apps/cli      testcraft command
apps/mcp      MCP server over stdio
packages/     shared types
examples/     JMeter suite and demo server, feature check, SQLancer plan
docker/ k8s/ jenkins/   runtime images, manifests, pipelines
```

## Documentation

- [Development](docs/DEVELOPMENT.md)
- [API reference](docs/API-REFERENCE.md); the running API also serves OpenAPI at `/api/v1/docs`. It lists every route; full request and response schemas cover the health, auth and AI routes
- [CLI reference](docs/CLI-REFERENCE.md)
- [HOCON plan format](docs/HOCON-REFERENCE.md)
- [MCP server](docs/MCP.md)

## Credits

Open-source libraries added in this version:

| Library | Use | License |
|---------|-----|---------|
| `@modelcontextprotocol/sdk` | MCP server | MIT |
| `@xmldom/xmldom`, `xpath` | `.jmx` parsing, XPath assertions and extractors | MIT |
| `jsonpath-plus` | JSON extractors and assertions | MIT |
| `ajv` | JSON Schema assertion | MIT |
| `cheerio` | CSS selector extractor | MIT |
| `@anthropic-ai/sdk` | Anthropic provider for AI auto-fill | Apache-2.0 |

The `.jmx` files used as importer test fixtures come from Apache JMeter 5.6.3 (Apache-2.0). See `apps/api/src/__tests__/fixtures/jmeter/NOTICE.md`.

## License

Apache License 2.0. See [LICENSE](LICENSE).
