# TestCraft MCP server

`apps/mcp` is an MCP (Model Context Protocol) server that lets an AI agent such as Claude Code list, import, validate and run TestCraft plans and read their reports. It calls the TestCraft REST API and does not run tests itself, so the API must be running.

## Setup

Build it from the repository root:

```bash
npm install
npm run build -w @testcraft/mcp
```

Start the API on port 3000 with `AUTH_SKIP_IN_DEV=true npm run start:api`, or set `TESTCRAFT_API_KEY` to an API key; without either, every tool call fails with HTTP 401. With `AUTH_SKIP_IN_DEV=true` the API accepts only requests to `localhost`, `127.0.0.1` or `::1`, so keep `TESTCRAFT_API_URL` on one of these names. The key needs the `host` scope to run plans with shell, docker, k8s or script nodes. Then register the server in one of two ways.

The repository root has a `.mcp.json` file. Claude Code reads it when started in the repository and asks once whether to allow the `testcraft` server.

Or register it yourself:

```bash
claude mcp add testcraft -e TESTCRAFT_API_URL=http://localhost:3000 -- node /absolute/path/to/test-craft-ai/apps/mcp/dist/index.js
```

Run `/mcp` in Claude Code to check that the server is connected.

## Environment variables

| Variable | Default | Use |
|----------|---------|-----|
| `TESTCRAFT_API_URL` | `http://localhost:3000` | API base URL, without `/api/v1` |
| `TESTCRAFT_API_KEY` | none | Sent as the `X-API-Key` header |

## Tools

- `testcraft_health`: checks that the API is reachable and that `TESTCRAFT_API_KEY` works. `auth.status` is `ok` (with the user and scopes), `missing`, `invalid` or `error`. Any value other than `ok` makes the result an error with a `problem` text. `detailed` adds database, Kubernetes and runner status.
- `list_plans`: lists stored plans, with `search`, `tags`, `page` and `limit`.
- `get_plan`: returns one plan; `includeHocon` adds its HOCON text.
- `import_hocon`: stores a HOCON plan from `hoconContent` or `filePath`, with optional `name` and `tags`.
- `import_jmx`: converts a JMeter `.jmx` plan to HOCON from `jmxContent` or `filePath`; `save` (default true) also stores it. `csvFiles` takes local paths of the CSV files that a CSV Data Set Config reads; their content is embedded in the plan. Each file is matched to a data set by the path as written in the plan, then by a unique path suffix, then by a unique file name. When several files share a name and no path decides, the data set stays empty with a warning. A path listed twice is an error.
- `validate_plan`: validates a plan from `hoconContent`, `filePath` or `planId` without running it.
- `run_plan`: runs a plan from `planId`, `hoconContent` or `filePath`. By default it waits up to `timeoutSec` (default 50) and returns the totals, `reason` and the failed steps. Failed steps are grouped by node name and error, at most 20 groups. When the wait ends first, the result has `timedOut: true` and the `executionId`: call `get_run_status`, not `run_plan` again, which would start a second run. While it waits, it sends progress notifications when the request has a progress token. Cancelling the request cancels the run. The result is an error only when `result` is `error`; failed tests are a normal result. `wait: false` returns the `executionId` at once.
- `get_run_status`: returns the status of a run; `full` returns every step. Output is cut at `maxChars` (default 100 000) with a note. `totalTests` counts samples. Skipped steps and transaction-controller parents are not in it; `skipped` and `transactions` (when the plan has transaction controllers) are given separately.
- `get_run_report`: returns the report of a finished run in `markdown` (default), `json`, `junit`, `html` or `csv`. Output is cut at `maxChars` (default 100 000) with a note.
- `list_runs`: lists the plan runs the API keeps in memory (the last 200 since it started, and at most 100 000 steps over all finished runs), filtered by `planId`, `status` (`running`, `completed`, `failed`, `cancelled` or `all`) and `result` (`success`, `failed`, `error` or `cancelled`). `status` is the lifecycle: `completed` means the run reached the end, whatever the test outcome, and `failed` means the run itself stopped with an error. `result` is the verdict. To find runs with failing tests, filter `result=failed`. `reason` explains any result other than `success`. `limit` (1 to 200, default 20) caps the runs returned, newest first; `totalMatching` gives the full count. It also returns the runs that `run_plan` started in this MCP session. When the API call fails, the tool returns an error result if this session started no runs; otherwise it returns the session runs with `runs: null` and the reason in `serverRunsError`.
- `cancel_run`: stops a running plan by `executionId`. The teardown thread groups still run. A repeated cancel does not stop the teardown: it returns `status: "teardown"` with a message. `force: true` stops the teardown too.
- `list_node_types`: lists the node types the API can test.
- `test_node`: runs one node configuration and returns its output. A status of `error`, `failed` or `timeout` makes the result an error.

Tool failures come back as error results that contain the HTTP status and response body, or the API URL when the API cannot be reached. Failures with HTTP 401 or 403 also say how to fix the key.

Unknown arguments are rejected with error -32602. An unknown tool name returns error -32602. Invalid request params return error -32602 with one line per problem. A `cursor` on a list method is error -32602, because the server returns every item in one page. Read tools have `readOnlyHint`. `cancel_run` has `destructiveHint`. `run_plan` and `test_node` have `openWorldHint`.

## Resources

- `testcraft://plans`: the stored plans as JSON.
- `testcraft://plans/{id}`: the HOCON text of one plan.

Reading a plan that does not exist gives error -32002.

The server never changes its tools or resources, so `listChanged` is `false`.

## Connection

- The server exits within 1 s when stdin ends or the connection closes. Runs it started keep going on the API.
- A frame that is not JSON gets error -32700. A frame that is not one JSON-RPC 2.0 message, such as a batch, gets error -32600. Both replies have no `id`, and each is logged to stderr as one line.
- One MCP message over 10 MB closes the connection, and the API accepts at most 1 MB per request. Pass large plans with `filePath`. The stderr line names the 10 MB limit.

## Development

```bash
npm run dev -w @testcraft/mcp    # run from source with tsx
npm test -w @testcraft/mcp       # tests against a fake API, no server needed
node apps/mcp/scripts/smoke-live.mjs examples/jmeter/shop-api-suite.jmx examples/jmeter/users.csv   # live check
```

`smoke-live.mjs <plan.jmx> [csv files...] [--var name=value ...]` needs a running API, and for the example above the demo server (`node examples/jmeter/demo-api.mjs 18080`). It starts the built server over stdio, calls `tools/list`, imports the `.jmx` file with its CSV files, runs it and lists the runs. It exits 1 unless the run succeeds, and 2 when no `.jmx` file is given.

The REST paths the server calls are listed in `apps/mcp/src/endpoints.ts`.
