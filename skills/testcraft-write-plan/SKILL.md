---
name: testcraft-write-plan
description: Write a TestCraft test plan file in HOCON, validate it, and store it on the TestCraft server. Use when the user asks for a new test plan or a change to a plan file.
---

# Write a TestCraft test plan

Run every command from the repository root. The CLI is `node apps/cli/dist/index.js`.
If that file does not exist, run `npm run build` first.

## Steps

1. Create the file. Copy the template below into `<name>.conf`. Change only the marked values.

2. Validate the file. This step does not need the API.

   ```bash
   node apps/cli/dist/index.js validate <name>.conf
   ```

   Success: the output contains `Validation passed`.

3. Ask the server to parse the file. This step needs the API on port 3000
   (skill `testcraft-start-stack`).

   ```bash
   node apps/cli/dist/index.js run <name>.conf --dry-run
   ```

   Success: the output shows `Name:` with your plan name and `Total Nodes:` with a number.
   Read every line under `Warnings:`. A warning such as `Unknown node type` or
   `has no url or server name` means that step will fail when the plan runs. Fix it.
   Failure: the output shows `Execution failed` and `Request failed with status code 400`, and the
   exit code is `1`. The server could not parse the file. Check the quotes, `=` signs and brackets,
   then repeat from step 2.

4. Store the plan on the server.

   ```bash
   node apps/cli/dist/index.js import <name>.conf
   ```

   Success: the output contains `Test plan imported` and an `ID:` line. Report the ID to the user.

5. Confirm it is stored.

   ```bash
   node apps/cli/dist/index.js list
   ```

   Success: the plan name is in the list.

6. Run the plan. Do this only when the user asks for a run.

   ```bash
   node apps/cli/dist/index.js run <name>.conf --ci
   ```

   Success: the output shows `Status: SUCCESS` and the exit code is `0`.
   Failure: the output shows `Status: FAILED`, a `Failed Tests:` list with the reason for each
   test, and the exit code is `1`. Report the list to the user.
   The reports are in `./reports/test-report.json` and `./reports/test-report.xml`.

## How a run works

- `setup-thread-group` nodes run first, then all `thread-group` nodes at the same time, then
  `teardown-thread-group` nodes. Teardown groups also run after a failure or a cancel.
- Each of the `threads` of a group runs the group's children in the order of the file.
  The threads run at the same time. The limit is 200 threads per run.
- `loops` in a `thread-group` and `loops` (or `loopCount`) in a `loop-controller` repeat the children.
- A request with assertions as children passes when all its assertions pass.
  An HTTP request also fails when the HTTP status is 400 or more.
- A node with `enabled = false` is counted as skipped.
- A `json-extractor` child stores a value. Use it in later nodes as `${variableName}`.
- If `variables` has `baseUrl`, a request with only `path` uses `baseUrl` + `path`.
  Use a plan variable as `${name}` or `${variables.name}`.
- Change a variable for one run: add `-v name=value` to the command.

## Template

```hocon
testcraft {
  version = "1.0"

  plan {
    name = "CHANGE: plan name"
    description = "CHANGE: one sentence"
    tags = ["api"]

    nodes = [
      {
        name = "CHANGE: group name"
        type = "thread-group"
        config {
          threads = 1
          loops = 1
        }
        children = [
          {
            name = "CHANGE: request name"
            type = "http-request"
            config {
              method = "GET"
              protocol = "http"
              serverName = "localhost"
              port = 3000
              path = "/api/v1/health"
            }
            children = [
              {
                name = "Body contains ok"
                type = "response-assertion"
                config {
                  testField = "response-text"
                  testType = "contains"
                  patterns = ["ok"]
                }
              }
            ]
          }
        ]
      }
    ]
  }
}
```

## Syntax rules

- The file starts with `testcraft {` and has `plan {` inside it.
- `plan` needs `name` and `nodes`. `nodes` is a list: `nodes = [ { ... } { ... } ]`.
- Each node needs `name` and `type`. Settings go in `config { }`. Nested nodes go in `children = [ ]`.
- Write `key = value`. Put text in double quotes: `name = "Login"`.
- Numbers and `true` / `false` have no quotes: `port = 3000`.
- Every `{` needs a `}`. Every `[` needs a `]`.
- A comment starts with `#`.
- Text with more than one line goes between `"""` and `"""`.
- `${name}` inside a value is replaced when the plan runs.
- `key = ${?ENV_NAME} "default"` means: use the environment variable `ENV_NAME`; if it is not set, use `"default"`.

## Node types and their config

Use the config keys from the skill `testcraft-test-node`. They are the same keys.
To try a node config before you put it in the plan, use that skill.

## Other commands

| Command | Result |
|---------|--------|
| `node apps/cli/dist/index.js init -t http -o <name>.conf` | Writes a starter plan that validates and runs as written. Templates: `http`, `database`, `load` |
| `node apps/cli/dist/index.js export <id> <file>` | Writes a stored plan to a file |
| `node apps/cli/dist/index.js list --json` | Lists stored plans as JSON |

## Stop and report

- The user asks for a load test. TestCraft is a functional test runner, not a load generator.
- `import`, `list` or `run` fails with `ECONNREFUSED`: the API is not running.
- `import`, `list` or `run` fails with `Unauthorized`: the API runs without `AUTH_SKIP_IN_DEV=true`.
- The same step fails three times.
