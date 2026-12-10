# HOCON Test Plan Reference

## Overview

TestCraft uses HOCON (Human-Optimized Config Object Notation) for defining test plans. This reference documents the plan keys and node types that the plan runner (`apps/api/src/modules/hocon/plan-runner.ts`) and the node executor (`apps/api/src/modules/testing/executor.ts`) read. Keys that are not listed here are stored with the plan but have no effect on a run.

Supported HOCON syntax (`apps/api/src/modules/hocon/hocon-syntax.ts`): `#`, `//` and `/* */` comments; `key = value`, `key : value`, `key { ... }` and `key += value`; dotted and quoted keys; `"double"`, `'single'` and `"""multi-line"""` strings; commas or newlines as separators; value concatenation on one line. A number written in a form that would print differently as a number (`1.10`, `00123`, `1e3`, integers above 2^53) keeps its text, so it is not changed when used as a string. Extra quotes before a closing `"""` belong to the string: `"""a"""""` is `a""`. `include "file"` is not resolved when a plan reaches the API (CLI, REST, MCP, web editor), so includes do not work in runs.

- `+=` needs an array; on any other value it is an error.
- Empty path elements (`a..b`, `.a`) are an error; a quoted empty key `""` is allowed.
- Unknown escapes such as `\d` are kept as written. A `\u` not followed by 4 hex digits is kept, and validate shows a warning.

## Basic Structure

```hocon
testcraft {
  version = "1.0"

  plan {
    # Required fields
    name = "Test Plan Name"

    # Optional fields
    description = "Plan description"
    tags = ["tag1", "tag2"]
    author = "QA team"

    # Run settings
    settings { ... }

    # Variables
    variables { ... }

    # Test nodes (required, may be empty)
    nodes = [ ... ]
  }
}
```

A plan needs `name` and a `nodes` array. `version` is optional; the runner does not read it.

Not supported: `config`, `secrets`, `setup`, `teardown`, `hooks` and plan-level `connections`. They parse but no run reads them. Use `setup-thread-group` and `teardown-thread-group` nodes for setup and teardown. `environments` is not applied either: `-e`/`environment` only labels the run and its reports.

## Plan Configuration

```hocon
settings {
  # Stop the whole run when a sampler fails (default false)
  stopOnError = false
}
```

`stopOnError` is the only setting the runner reads. It follows the boolean rules in [Node Structure](#node-structure), also when set with `${}` or `__P()`. Per-thread-group failure handling is set with `onSampleError` on the thread group (see [Thread Group](#thread-group)). A node can set its own `timeout` and `retries` (see [Node Structure](#node-structure)).

In the web editor, the plan's Plan tab has a "Stop on first failure" checkbox. It writes `stopOnError` as `true` or `false` only when you change it. Saving from the web editor keeps every plan and node key, including keys the editor does not show, but not HOCON comments or formatting.

Not supported: `timeout`, `parallelExecution`, `maxConcurrent`, `retryFailedTests`, `screenshotOnFailure` and `environment`. Thread groups always run in parallel with each other; setup groups run first and teardown groups run last.

Run limits: at most 200 threads per run and 10000 recorded steps. The thread count is taken after `${...}` and `__P()` are resolved, and `users` counts. Plans may nest at most 1000 levels, counted from the plan object.

## Variables

### Regular Variables

```hocon
variables {
  # Static value
  baseUrl = "https://api.example.com"

  # Optional substitution: plans never see the server environment, so this is "localhost"
  dbHost = ${?DB_HOST} "localhost"

  # Run property (CLI -v name=value, or "variables" in the execute request), with a default
  users = "${__P(users,5)}"

  # Number
  timeout = 30000

  # Boolean
  debug = true

  # Array
  tags = ["tag1", "tag2"]

  # Definition object: the runner reads "default", then "value"
  region {
    type = "string"
    description = "Target region"
    default = "eu-west-1"
  }
}
```

- An object value is read as a definition: its `default` (or `value`) is the variable value. An object without either key is ignored, so a variable cannot hold an object.
- Variables passed with the run (CLI `-v name=value`, `variables` in `POST /api/v1/plans/execute`) replace plan values with the same name and are also readable with `${__P(name)}`.
- Plan variable values are evaluated once, in order, before any thread starts. Substitution is single-pass: text that a variable inserts is never parsed again.
- `${?NAME}` never reads an environment variable: a plan cannot see the environment of the API server or of the CLI. `NAME` is always treated as not set, so the rest of the line is the value; with nothing left, the key is omitted. Pass such values as run variables and read them with `${__P(name,default)}`.
- `${env.NAME}` is not supported in runs: it stays as literal text. In the plan `name`, `description` and `tags` it is also stored as written, never replaced with a value from the server environment.

### Secrets (Encrypted)

Not supported. A `secrets { ... }` block parses but no run reads it, and `${secrets.name}` stays as literal text. Pass sensitive values as run variables (CLI `-v`) and read them with `${__P(name)}`.

## Node Structure

```hocon
{
  # Required
  type = "node-type"

  # Optional
  id = "unique-node-id"     # generated when missing
  name = "Human-readable name"
  enabled = true            # false: the node is reported as skipped
  timeout = 30000           # sampler time limit: ms, or a duration such as "5s", "500ms", "1 m"
  retries = 0               # extra attempts when the sampler fails (a whole number)
  retryDelay = 0            # wait between attempts: ms or a duration
  continueOnError = false   # true: a failure here does not trigger stopOnError or onSampleError

  # Node-specific configuration
  config { ... }

  # Child nodes: controller children, or elements scoped to a sampler
  children = [ ... ]
}
```

Scoping follows JMeter. Config elements, timers, pre-processors, post-processors (extractors) and assertions apply to every sampler at their level and below. Put them in a sampler's `children` to apply them to that sampler only. Samplers and controllers placed under a sampler run after it.

- Ids should be unique. A duplicate id runs as `id~2` (then `id~3`, ...) with its own state (CSV cursor, counter, controller state). Events and reports show the new id. Validate warns, and the run repeats the warning: `Duplicate node id "X": the repeat runs as "X~2" (then ~3, ...) with its own state; give each node its own id`.
- Boolean fields in `config`, `continueOnError` and `settings.stopOnError` accept `true` and `false`, and the strings `yes`, `no`, `on` and `off` in any case. The value is read after `${}` and `__P()` are resolved. Any other value, such as `"maybe"`, `1` or `""`, uses the field's default. Validate warns for `config` fields and `stopOnError`: `Node "x": negation = "maybe" is not a boolean; the run uses false. Use true or false.`
- `enabled` disables a node only when it is the boolean `false`. A string such as `"false"` keeps the node enabled, and validate warns.
- `retries`: a failed sampler runs again, at most `retries` more times. With an `assumeSuccess` assertion in scope, a response ends the retries. Only the last attempt's cookies, variables and response are kept. When every attempt fails, the error ends with `(after N attempts)`.
- `timeout` and `retryDelay` accept a number of milliseconds or a duration with a unit: ns, us, ms, s, m, h, d (long forms such as `seconds` also work). Any other value gives a validate warning, and the node runs without a time limit. After a timeout the attempt is stopped before a retry starts. If it does not stop within 5 s, no retry is made.

Not supported at node level: `description` (stored, not used), `dependsOn`, `condition` (use `if-controller`), `runAlways`, `repeat` (use `loop-controller`), `assertions` and `extractors` (use assertion and extractor nodes in `children`, or the inline shorthand in `config`, see [Assertions](#assertions)).

## Node Types

The runner supports these node types. Any other type fails its step with "not supported".

| Category | Types |
|----------|-------|
| Thread groups (top level only) | `thread-group`, `setup-thread-group`, `teardown-thread-group` |
| Samplers | `http-request`, `graphql-request`, `jdbc-request`, `postgresql-request` (aliases `yugabyte-request`, `database-request`), `shell-command`, `script-sampler`, `tcp-sampler`, `websocket-request`, `context-setup`, `docker-run`, `docker-stop`, `k8s-pod` |
| Controllers | `simple-controller`, `loop-controller`, `if-controller`, `while-controller`, `foreach-controller`, `switch-controller`, `transaction-controller`, `once-only-controller`, `random-controller`, `random-order-controller`, `interleave-controller`, `runtime-controller`, `throughput-controller`, `parallel-controller` |
| Timers | `constant-timer`, `uniform-random-timer`, `gaussian-random-timer`, `poisson-random-timer`, `constant-throughput-timer` |
| Assertions | `response-assertion`, `json-assertion`, `json-schema-assertion`, `duration-assertion`, `size-assertion`, `xpath-assertion`, `xml-assertion`, `md5hex-assertion`, `jsr223-assertion` |
| Extractors and processors | `json-extractor`, `regex-extractor`, `boundary-extractor`, `css-extractor`, `xpath-extractor`, `jsr223-postprocessor`, `jsr223-preprocessor` |
| Config elements | `http-request-defaults`, `http-header-manager`, `http-cookie-manager`, `http-authorization-manager`, `csv-data-set`, `counter`, `random-variable`, `user-defined-variables`, `jdbc-connection-config` |

Notes on elements not shown in the examples below:

- `while-controller`: `condition`, `maxIterations`. A blank condition enters once, then stops after a failed sample. `LAST` (any case) also checks the sample before the loop, so it does not enter after a failure. Without `maxIterations` the loop stops at 1000 iterations with a warning.
- `switch-controller`: `switchValue` is a child index (0-based) or a child name. An empty or out-of-range number runs the first child. A name that matches no child runs a child named `default`, if there is one.
- `once-only-controller`: runs once per thread directly under a thread group, and once each time its nearest loop is entered when inside a loop.
- `switch-controller`, `interleave-controller` and `random-controller` ignore disabled children when they pick a child.
- `parallel-controller` runs its children at the same time. The branches share variables, cookies and per-thread state (CSV position, counters, once-only). Each branch has its own transaction scope. The controller ends when all branches end. A stop thread, start next loop or stop test in one branch takes effect after the other branches finish. After the controller, the last sample is OK only if it was OK in every branch.
- `throughput-controller`: `style` (`percent` or `total`, any case; any other value uses percent, and validate and the run warn), `percentThroughput`, `maxThroughput`, `perThread`. `runtime-controller`: `seconds`. `interleave-controller`: `acrossThreads`.
- Timers (delays in ms): `constant-timer` `delay`; `uniform-random-timer` `delay` + `range`; `gaussian-random-timer` `delay` + `deviation`; `poisson-random-timer` `delay` + `lambda`; `constant-throughput-timer` `throughput` (samples per minute, per thread).
- `csv-data-set`: `data` (the CSV text; the runner reads no file from disk, but `testcraft run plan.jmx --csv file.csv` fills `data` for imported JMeter plans), `variableNames`, `delimiter`, `ignoreFirstLine`, `recycle`, `stopThread`, `quotedData` (default `true`; `false` reads `"` as an ordinary character), `shareMode`. Share modes (any case; a `shareMode.` prefix is ignored): `all` or empty gives one cursor per file for the run, `group` one per file and thread group, `thread` one per element and thread. Any other value gives one cursor for the elements that use the same file and the same value. Without `filename`, the node id stands for the file.
- `counter`: `start` (default 1), `increment` (default 1; `0` keeps the value), `end` (wraps to `start` after it), `format` (a Java DecimalFormat pattern, for example `000`, `USER_000` or `#,##0.00`; a pattern TestCraft cannot read gives the plain number), `perThread`, `resetOnThreadGroupIteration` (with `perThread = true`: back to `start` at each thread-group iteration), `variableName`.
- `random-variable`: `minimum` (default 0), `maximum` (default 100), `outputFormat` (a DecimalFormat pattern, the same rules as `counter` `format`), `variableName`, `seed` (a number gives a repeatable sequence), `perThread` (`true`: each thread has its own generator; otherwise all threads share one).
- `user-defined-variables`: `variables` as a list of `{ name, value }` or an object.
- `http-cookie-manager`: keeps cookies per thread; `clearEachIteration` clears them at each thread-group iteration. With `controlledByThreadGroup = true`, they are also cleared at each iteration when the thread group has `sameUserOnNextIteration = false` (default `true`). Preset `cookies = [{ name, value, domain, path, secure }]` are added to each thread's cookies and are kept by `clearEachIteration`. An empty `domain` matches every host. A `secure` cookie is sent only over HTTPS. A cookie path matches on `/` boundaries: `/echo` is sent to `/echo` and `/echo/x`, not to `/echoes`. Cookies with longer paths are sent first. A server cookie replaces a preset cookie with an empty `domain` and the same name and path. When the cookie manager has cookies for the URL, its `Cookie` header replaces a header-manager `Cookie` header. Otherwise the header-manager value is sent.
- `http-authorization-manager`: `authorizations = [{ url, username, password, mechanism }]`. Only `BASIC` is supported; other mechanisms fail the step.
- `jdbc-connection-config`: a named connection, as in JMeter's JDBC Connection Configuration. `name` (or `variableName`, `dataSource`) is the name a `jdbc-request` gives in `connectionRef`. Connection fields: `url` (`jdbc:postgresql://host:port/database` or `jdbc:yugabytedb://...`; `dbUrl` and `databaseUrl` are also read), or `host`, `port`, `database`; plus `username` (or `user`) and `password`. A config in the request's scope wins; otherwise the first one with that name anywhere in the plan is used. `driver` and the pool fields are not read.
- `script-sampler`, `jsr223-preprocessor`, `jsr223-postprocessor`, `jsr223-assertion`: `script` in JavaScript only (`language` other than javascript fails). Scripts get `vars.get/put`, `prev`, `log`, and have a 2000 ms time limit.
- `graphql-request`: `endpoint`, `query`, `variables`, `headers` (an object or a list of `{ name, value }`). The request is a POST with a JSON body.
- `shell-command`: `command` (one program), `arguments` (list), `environmentVariables`, `workingDirectory` (the process starts there; a missing directory fails the step), `timeout` (ms; the process group gets SIGTERM, then SIGKILL 2 s later, and the step reports "timed out after N ms"), `checkReturnCode`, `expectedReturnCode` (default 0). The step passes when the exit code equals `expectedReturnCode`. With `checkReturnCode = false` any exit code passes. A process stopped by a signal fails the step. The process sees only `PATH`, `HOME` and `environmentVariables`. Stdin is closed. The command runs in its own process group: a timeout or a cancelled run stops the whole group, including background children.
- `tcp-sampler`: `server` (required; without it the step fails), `port`, `requestData`, `timeout` (ms with no data, default 10000), `closeConnection` (`true`: TestCraft closes its side of the connection after it sends `requestData`). `eolByte` (-128 to 127; the read ends when a received chunk ends with this byte), `reUseConnection` (default `true`). The step ends when the server closes the connection, at `eolByte`, or 500 ms after the last data if `eolByte` is not set. With `closeConnection = false` the connection stays open for the next sample of the same thread to the same server and port; it closes when the thread ends. A read that gets no response within `timeout` is an error.
- `docker-run`: `pullPolicy` is `ifNotPresent` (default, `docker run --pull missing`), `always` or `never`. Other values fail the step. Docker 20.10 or later is required. A container that fails to start is removed when `--rm` was not used. Each container gets the labels `testcraft.managed=true`, `testcraft.instance=<instance id>` and `testcraft.run=<execution id>` (`adhoc` for `POST /test/node`). `TESTCRAFT_INSTANCE_ID` sets the instance id; the default is `<hostname>:<PORT>`. Before it starts a named container, `docker-run` checks an existing container with that name:
  - Not started by TestCraft (no `testcraft.managed` label): it is never removed, and the step fails with `Container "<name>" exists and was not started by TestCraft; remove it or choose another name`.
  - Used by another running plan of this instance: the step fails with "in use by another running plan".
  - Running for another TestCraft instance: the step fails with `Container "<name>" is running for another TestCraft instance (<instance>, run <run>); choose another name or stop it there`.
  - Any other TestCraft container is a leftover: it is removed. The step output lists `note: Removed leftover container <name> from run <run>`, and the run warns.
- `docker-stop`: `containerName` or `containerId`. A container that another running plan started is refused with "in use by another running plan (<id>)". A running container of another TestCraft instance is refused with the same message as in `docker-run`. A container without TestCraft labels can still be stopped.
- JMX import: `TCPSampler.server` becomes `server`. A `SystemSampler` keeps the command and the argument list separate. It imports the environment, working directory, timeout, `checkReturnCode` (JMeter's default is `false`) and `expectedReturnCode`. Stdin, stdout and stderr files are not supported and give a warning. Properties saved as `<FloatProperty>`, `<doubleProp>` or another property tag with a `<name>` child are read, for example the Throughput Controller percent and the Constant Throughput Timer throughput. A property that cannot be read gives a warning, and the default value is used. `Cookie.secure` is imported. An HTML Assertion is not imported. A Constant Throughput Timer `calcMode` other than "this thread only" gives a warning. An element that is not imported is counted as skipped with all the elements below it. Also imported:
  - An HTTP argument with `always_encode=false` gets `encode = false` and is sent as written.
  - `ThreadGroup.same_user_on_next_iteration=false` becomes `sameUserOnNextIteration = false`, and `CookieManager.controlledByThreadGroup` becomes `controlledByThreadGroup`: the cookies are cleared at each iteration.
  - Counter `reset_on_tg_iteration` becomes `resetOnThreadGroupIteration`. `incr = 0` keeps the value.
  - CSV Data Set `quotedData` is always written (JMeter's default is `false`; a HOCON plan without it uses `true`).
  - A Response Assertion `test_type` with no type bit (for example `0`, `4` or `36`) is `matches`, as in JMeter.
  - `Assertion.custom_message` becomes `customMessage`, the failure message.
  - Known differences from JMeter: DELETE arguments are sent in the query string only. A form body is sent as `application/x-www-form-urlencoded` without a charset. In the query string, a space in an `encode = false` value is sent as `%20`.

### HTTP Request

```hocon
{
  id = "http-request-1"
  type = "http-request"
  name = "GET Users"
  config {
    method = "GET"  # GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS
    url = "${baseUrl}/users"
    # Or JMeter style: protocol, serverName, port, path

    # Query parameters (form body for POST/PUT/PATCH without bodyData)
    parameters = [
      { name = "page", value = "1" }
      { name = "limit", value = "10" }
    ]

    # Headers (an object or a list of { name, value })
    headers {
      Authorization = "Bearer ${authToken}"
      Content-Type = "application/json"
    }

    # Raw request body ("body" is also read)
    bodyData = """
      {
        "name": "John Doe",
        "email": "john@example.com"
      }
    """

    # Response timeout in ms (default 30000; "timeout" is also read)
    responseTimeout = 30000

    # Connect timeout in ms (0 = none)
    connectTimeout = 5000

    # Follow redirects (default true)
    followRedirects = true
  }
  children = [
    { type = "response-assertion", name = "status 200", config { testField = "response-code", testType = "equals", patterns = ["200"] } }
    { type = "duration-assertion", name = "under 1 s", config { maxDuration = 1000 } }
    { type = "json-extractor", name = "first id", config { variableName = "userId", jsonPath = "$.data[0].id" } }
  ]
}
```

- Without `url` and `serverName`, the request uses the `baseUrl` variable plus `path`.
- A parameter with `encode = false` (`{ name = "a", value = "x%3D", encode = false }`) is sent as written, without URL encoding, also when it comes from `http-request-defaults`.
- A parameter with `useEquals = false` is sent in the query string without `=` (`d`, or `cx` for value `x`). A form body always has `name=value`. A parameter with an empty name is not sent. The JMX import sets `useEquals = false` when `Argument.metadata` is not `=`, as JMeter does.
- A status from 200 to 399 passes. Redirects (301, 302, 303, 307, 308) are followed hop by hop, at most 20. A 301, 302 or 303 after a method other than GET or HEAD turns into a GET without a body.
- With an `http-cookie-manager` in scope, cookies set on each redirect hop are stored under that hop's URL and sent on later hops. Without one, cookies are not carried between hops.
- A raw body is sent with every method except GET and HEAD (Node fetch cannot send one; the step logs a warning). DELETE sends its body.
- The response is decoded with the charset from `Content-Type` (UTF-8 when missing or unknown).
- JMX import: a sampler with neither `HTTPSampler.follow_redirects` nor `HTTPSampler.auto_redirects` gets `followRedirects = false`, as in JMeter. A HOCON plan without `followRedirects` still follows redirects.
- Not supported: `proxy`.

### JDBC Request

```hocon
{
  id = "db-query-1"
  type = "jdbc-request"
  name = "Query Users Table"
  config {
    # Name of a jdbc-connection-config, or of a context-setup connection
    # (reads <connectionRef>_host, _port, _database, _username, _password)
    connectionRef = "primary_db"

    # Or inline connection: a JDBC URL, or host/port/database
    url = "jdbc:postgresql://localhost:5432/testdb"
    host = "localhost"
    port = 5432
    database = "testdb"
    user = "postgres"
    password = "postgres"

    # Query
    query = """
      SELECT * FROM users
      WHERE status = 'active'
      LIMIT 10
    """

    # Store the rows in this variable
    resultVariable = "users"

    # Column variables: id_1 ... id_N, id_# = row count (empty name skips a column)
    variableNames = "id,,email"
  }
  children = [
    { type = "json-assertion", name = "has rows", config { jsonPath = "$.rows[0].id" } }
    { type = "json-extractor", name = "ids", config { variableName = "userIds", jsonPath = "$.rows[*].id", matchNumber = -1 } }
  ]
}
```

- `jdbc-request` connects with the PostgreSQL client only (10 s connect timeout). A JDBC URL other than `jdbc:postgresql:` or `jdbc:yugabytedb:` fails the step.
- Each connection field is taken from the first source that sets it: the request config (`user` or `username`), the request `url`, the matching `jdbc-connection-config`, the `<connectionRef>_*` variables of a `context-setup` node, the `DB_HOST`, `DB_PORT` (or `port_5432`), `DB_NAME`, `DB_USER`, `DB_PASSWORD` variables, then the defaults: `localhost:5432` and database `postgres`. There is no default user or password: without a user the step fails with `jdbc-request needs "username"`, and an unset password sends none. Thread variables named `host`, `port`, `database`, `user` or `password` are not read.
- A `connectionRef` that matches no `jdbc-connection-config` and no `context-setup` connection fails the step: `No JDBC connection named "<name>"`.
- `variableNames` works as in JMeter: for a query that returns rows, column `i` sets `<name>_1` ... `<name>_N` and `<name>_#`. Values above the new row count from an earlier run are removed.
- Assertions and extractors read the sampler output as JSON text: `{ connectionRef, queryType, rowCount, rows }`.
- `queryType`: `Select Statement` or `Update Statement` run the text. `Prepared Select Statement` or `Prepared Update Statement` run it with `parameters`; `?` outside quotes becomes `$1..$n`.
- Other types (`Callable Statement`, `Commit`, `Rollback`, `AutoCommit(...)`) fail the step: `queryType "<x>" is not supported`. Validate warns.
- `parameters`: a list, or comma-separated text. `]NULL[` is SQL NULL.
- `queryTimeout`: ms or a duration; it sets `statement_timeout`.
- Not supported: `driver`, `connectionString` and `timeout` in `config` (use the node-level `timeout`).
- JMX import: a `JDBCDataSource` becomes a `jdbc-connection-config`, and a `JDBCSampler` `dataSource` becomes `connectionRef`. JDBC `queryArguments` with `queryArgumentsTypes`, `resultVariable` and `queryTimeout` (seconds, converted to ms) are imported. Other JDBC properties that differ from JMeter's defaults are listed in a warning. `autocommit=false` gives a warning, because each jdbc-request runs in its own autocommit connection.

#### Database connections and output

These rules apply to `jdbc-request`, `postgresql-request`, `yugabyte-request` and `database-request`.

- `postgresql-request`, `yugabyte-request` and `database-request` need `host`, `database` and `user`; there are no defaults. The port defaults to 5433 for yugabyte-request and 5432 for the others.
- `sslmode`: `disable` (default), `require` (TLS, no certificate check), `verify-ca` (checks the CA, not the host name) or `verify-full`. `prefer` and `allow` connect without TLS and add a step warning. Any other value fails the step.
- `sslRootCert`: PEM text of the CA certificate. jdbc-request also reads `sslmode=` and `ssl=true` from the URL.
- `timestamp` and `date` columns are returned as the database text (`2026-01-15 10:00:00`, `2026-01-15`); `timestamptz` is ISO.
- The output has `columns`. A repeated column name gets `_2`, `_3` (`a`, `a_2`). Several statements return the last result that has columns, plus `statements: [{ command, rowCount }]`. An empty or comment-only query fails the step: `The query is empty`.
- These samplers need the `host` scope (see the API reference, Authentication).

### Code Execution

Not supported as a plan node: `code-execution` fails with "not supported". In a plan, use `script-sampler` (JavaScript) or `shell-command`:

```hocon
{
  id = "script-1"
  type = "script-sampler"
  name = "Process user"
  config {
    language = "javascript"
    script = """
      const userId = vars.get("userId");
      vars.put("processed", "user-" + userId);
      return { processed: userId };
    """
  }
}
{
  id = "shell-1"
  type = "shell-command"
  name = "Run Python script"
  config {
    command = "python3"
    arguments = ["-c", "import json; print(json.dumps({'processed': True}))"]
    environmentVariables { DEBUG = "true" }
  }
}
```

The multi-language code runner (Java, Python, Go and others) is a separate API, `POST /api/v1/executions`, not a plan node.

### Loop Controller

```hocon
{
  id = "loop-1"
  type = "loop-controller"
  name = "Repeat 10 Times"
  config {
    loops = 10
  }
  children = [
    { type = "constant-timer", name = "pace", config { delay = 1000 } }
    {
      id = "looped-request"
      type = "http-request"
      name = "Status check"
      config {
        method = "GET"
        url = "${baseUrl}/status?n=${__counter(TRUE)}"
      }
    }
  ]
}
```

`loops` (or `loopCount`) as JMeter reads it: a whole number. `0` runs no iteration. A value that is not a whole number (also an unresolved `${var}`) runs 0 iterations. Both log a warning. A negative number (or `"forever"`) repeats until the 1000-iteration cap, which also logs a warning. Default: 1.

Not supported: `iterations` at node level and `paceMs`. Use `config.loops` and a timer.

### ForEach Controller

```hocon
{
  id = "foreach-1"
  type = "foreach-controller"
  name = "Process Each User"
  config {
    inputVariable = "userIds"   # reads userIds_1, userIds_2, ...
    outputVariable = "userId"
    startIndex = 0              # exclusive
    # endIndex = 5              # inclusive
    useSeparator = true         # false: reads userIds1, userIds2, ...
  }
  children = [
    {
      id = "process-user"
      type = "http-request"
      name = "Get User"
      config {
        method = "GET"
        url = "${baseUrl}/users/${userId}"
      }
    }
  ]
}
```

The loop stops at the first missing `<inputVariable>_<n>`. Extractors with `matchNumber = -1` create these variables.

Not supported: `dataSource`, inline data arrays and `${item.*}`.

### If Controller

```hocon
{
  id = "if-1"
  type = "if-controller"
  name = "Conditional Logic"
  config {
    condition = "'${environment}' == 'production'"
  }
  children = [
    {
      id = "prod-only"
      type = "http-request"
      name = "Production Check"
      config {
        method = "GET"
        url = "${baseUrl}/production-status"
      }
    }
  ]
}
```

The condition goes in `config`; a node-level `condition` is not read. The grammar (`apps/api/src/common/condition.ts`) supports `==`, `!=`, `===`, `!==`, `>`, `>=`, `<`, `<=`, `&&`, `||`, `!`, quoted strings, numbers, `true`, `false`, `null` and bare words. A `${__jexl3(...)}`, `${__groovy(...)}` or `${__javaScript(...)}` wrapper is unwrapped and evaluated with the same grammar. A condition outside the grammar fails the step.

### Transaction Controller

```hocon
{
  id = "transaction-1"
  type = "transaction-controller"
  name = "User Registration Flow"
  config {
    # Include timer time in the transaction duration
    includeTimers = false

    # Record only the transaction step, not the child samples
    generateParentSample = false
  }
  children = [
    { id = "step-1", ... }
    { id = "step-2", ... }
    { id = "step-3", ... }
  ]
}
```

The transaction records a parent step when at least one child sample ran. It fails when any child sample fails. Its duration is the wall-clock time of the controller, minus the time spent in timers when `includeTimers = false`. When parallel branches wait in timers at the same time, that time is subtracted once. Samples of a nested transaction are not counted twice.

Without `generateParentSample`, the parent is not a sample: it is not in `totalTests` and is counted in `transactions`.

With `generateParentSample = true` the child samples are not recorded as steps. The run results, the report totals and JUnit count the transaction once. The transaction step output lists each child sample (name, type, status, duration, error). Its error names the number of failed samples and the first failure. The live events for the child samples are still sent, marked `subResult: true`. If the thread stops inside the transaction, the child samples that ran are recorded as steps. Those child samples are sent again as `node:completed` events with the same `nodeId`, no `subResult` field and `promoted: true`.

### Thread Group

```hocon
{
  id = "load-test-1"
  type = "thread-group"
  name = "Functional Users"
  config {
    threads = 5            # at least 1; at most 200 per run in total (counted after ${} and __P() are resolved)
    rampUp = 10            # seconds over which threads start
    delay = 0              # seconds before the group starts
    loops = 1              # 0 = no iteration, -1 = forever
    duration = 0           # seconds; 0 = no limit
    onSampleError = "continue"  # continue, startnextloop, stopthread, stoptest, stoptestnow
  }
  children = [ ... ]
}
```

- Thread groups are allowed only at the top level of `nodes`. Samplers outside any thread group run first, in one thread.
- `loops = -1` without a `duration` stops at 1000 iterations with a warning. `loops` 0 or not a whole number runs 0 iterations with a warning.
- Each thread has its own variables and cookies. Branches of a `parallel-controller` share the thread's variables and cookies. TestCraft is a functional runner, not a load generator: there is no throughput shaping.
- Not supported: `iterations`, and thread-group assertions such as `throughput`, `error-rate` and `percentile`.

### AI Nodes

Not supported. `ai-data-generator`, `ai-response-validator`, `ai-anomaly-detector` and the other `ai-*` types exist in the shared type definitions, but the runner fails them with "not supported". AI in TestCraft is limited to the editor's AI auto-fill of node fields, through `POST /api/v1/ai/chat`.

### Context Setup

```hocon
{
  id = "context-setup"
  type = "context-setup"
  name = "Setup Execution Context"
  config {
    # Connection variables for jdbc-request connectionRef
    connections = [
      {
        name = "primary_db"
        type = "postgresql"   # postgresql, mysql, mongodb, redis, yugabyte
        host = "${dbHost}"
        port = 5432
        database = "testdb"
        username = "${dbUser}"
        password = "${__P(dbPassword)}"
      }
    ]

    # Set variables
    variables = [
      { name = "runId", value = "${__UUID()}" }
      { name = "startTime", value = "${__time()}" }
    ]
  }
}
```

`context-setup` opens no connection. For each connection it sets the variables `<name>_url`, `<name>_host`, `<name>_port`, `<name>_database`, `<name>_username`, `<name>_password` and `<name>_driver` in the current thread.

Not supported: `scope` on variables and `services`.

## Assertions

Assertions are nodes. Put them in a sampler's `children` to check that sampler, or at a controller or thread-group level to check every sampler there. A failed assertion fails the step.

For older plans, a sampler's `config.assertions` list accepts three shorthand forms. Any other shorthand type fails the step with "not supported".

### Status Code
```hocon
# Shorthand in config.assertions
{ type = "status", expected = 200 }

# Node form
{ type = "response-assertion", config { testField = "response-code", testType = "equals", patterns = ["200"] } }
{ type = "response-assertion", config { testField = "response-code", testType = "matches", patterns = ["200|201"] } }
{ type = "response-assertion", config { testField = "response-code", testType = "equals", patterns = ["500"], negation = true } }
```

The `status` shorthand also sets `assumeSuccess`: the sampler's own HTTP status does not fail the step, only the assertion does. Not supported in the shorthand: `oneOf` and `notExpected`.

### JSON Path
```hocon
# Shorthand in config.assertions
{ type = "json-path", path = "$.data.id", expected = "123" }
{ type = "json-path", path = "$.name", pattern = "[A-Z].*" }   # full regex match

# Node form
{ type = "json-assertion", config { jsonPath = "$.data.id", expectedValue = "123" } }
{ type = "json-assertion", config { jsonPath = "$.items" } }           # path exists
{ type = "json-assertion", config { jsonPath = "$.deleted", expectNull = true } }
{ type = "json-assertion", config { jsonPath = "$.error", invert = true } }
```

An invalid JSONPath fails the assertion, and validate warns. Not supported: `isArray` and `isNumber` (they are ignored, so the check becomes "path exists").

### Response Time
```hocon
# Shorthand in config.assertions
{ type = "response-time", maxMs = 1000 }

# Node form
{ type = "duration-assertion", config { maxDuration = 1000 } }
```

Not supported: `percentile`.

### Body Content
```hocon
{ type = "response-assertion", config { testType = "substring", patterns = ["success"] } }
{ type = "response-assertion", config { testType = "substring", patterns = ["error"], negation = true } }
{ type = "response-assertion", config { testType = "contains", patterns = ["id\":\\s*\\d+"] } }
{ type = "size-assertion", config { size = 1024, comparisonType = "less-than" } }
```

- `response-assertion`: `testField` is `response-data` (default), `response-code`, `response-message`, `response-headers`, `url`, `request-headers` or `request-data` (the request body sent, up to 2000 characters). `response-text` and `document` mean `response-data`. `testType` is `contains` (regex search, default), `matches` (whole-value regex), `equals` or `substring`; use `negation = true` to invert. Both are read in any case. An unknown value fails the step, and validate warns. `customMessage` replaces the failure message; the generated text stays in the step output as `detail`. `matchAny = true` passes when one pattern matches. `assumeSuccess = true` ignores the sampler's own failure when a response arrived (JMeter "Ignore status"). An invalid regex fails the assertion.
- `size-assertion` counts the bytes received, not decoded characters. `comparisonType`: `equals`, `not-equals`, `greater-than`, `less-than`, `greater-than-or-equal`, `less-than-or-equal`.
- Also available: `json-schema-assertion` (`schema`), `xpath-assertion` (`xpath`, `negate`), `xml-assertion`, `md5hex-assertion` (`md5hex`), `jsr223-assertion` (`script`).
- Not supported: `body-contains`, `body-not-contains` and `body-regex` shorthand types.

### Header
```hocon
{ type = "response-assertion", config { testField = "response-headers", testType = "contains", patterns = ["(?i)content-type: application/json"] } }
{ type = "response-assertion", config { testField = "response-headers", testType = "contains", patterns = ["(?i)x-request-id:"] } }
```

Not supported: `header-equals` and `header-exists` shorthand types.

### Database
```hocon
{ type = "json-assertion", config { jsonPath = "$.rowCount", expectedValue = "10" } }
{ type = "json-assertion", config { jsonPath = "$.rows[0].status", expectedValue = "active" } }
{ type = "duration-assertion", config { maxDuration = 100 } }
```

A `jdbc-request` output is checked as JSON (`rowCount`, `rows`). Not supported: `result-count`, `column-value` and `execution-time` shorthand types.

## Extractors

Extractors are nodes, scoped like assertions. The value is stored in the thread's variables and is visible to later samplers in the same thread.

```hocon
children = [
  # JSON Path
  { type = "json-extractor", config { variableName = "userId", jsonPath = "$.data.id", defaultValue = "NOT_FOUND" } }

  # Regex (template $1$ = first group)
  { type = "regex-extractor", config { variableName = "token", regularExpression = "token=([^&]+)", template = "$1$" } }

  # XPath (for XML)
  { type = "xpath-extractor", config { variableName = "value", xpathQuery = "//response/value/text()" } }

  # Header
  { type = "regex-extractor", config { variableName = "requestId", useField = "headers", regularExpression = "(?i)x-request-id: (.+)" } }

  # Text between two boundaries
  { type = "boundary-extractor", config { variableName = "csrf", leftBoundary = "name=\"csrf\" value=\"", rightBoundary = "\"" } }

  # CSS selector (attribute empty = element text)
  { type = "css-extractor", config { variableName = "link", cssSelector = "a.next", attribute = "href" } }
]
```

- `matchNumber`: `1` (default) is the first match, `n` the n-th, `0` a random match. `-1` stores every match as `name_1` ... `name_N` and the count as `name_matchNr`; values from an earlier, larger match set are removed. When nothing matches, `name` gets `defaultValue`.
- `regex-extractor` with `-1` also sets `name` to `defaultValue`. `useField`: body (default), `headers`, or `code`. An invalid regex fails this step only and keeps the default value.
- `regex-extractor` group variables, as in JMeter: the chosen match sets `name_g0` (whole match), `name_g1` ... `name_gN` and `name_g` (the group count). With `-1` each match sets `name_<i>_g0` ... `name_<i>_gN` and `name_<i>_g`. When nothing matches, the group variables are removed. Groups left from an earlier match with more groups are removed.
- `json-extractor`: `matchNumber` can be given per reference (`"1;-1"`), extra references go in `extra = [{ variableName, jsonPath, defaultValue, matchNumber }]`, and `computeConcatenation = true` adds `name_ALL` (values joined with `,`) for `-1`. An invalid JSONPath sets `defaultValue` and fails the step, and validate warns.
- `json-extractor` sets `name_matchNr` for every `matchNumber` except `0`, as JMeter does. A path that returns one value stores that value whatever the `matchNumber`. A match number above the number of matches gives `defaultValue`. In JMX import, a blank `match_numbers` entry means `0` (random).
- `jsr223-postprocessor` sets variables with `vars.put`.
- Shorthand for older plans: a sampler's `config.extract = [{ name = "userId", type = "json-path", path = "$.data.id", default = "" }]`. Only `json-path` works; any other type fails the step.
- Not supported: `full-response`, `column` and `row` extractor types. A `jdbc-request` `resultVariable` stores all rows.

### Scope Options

Not supported: `scope` (`global`, `plan`, `node`) on extractors. Every extracted variable belongs to the thread that ran the sampler.

## Built-in Functions

Use in variable values or any string in `config`. Names are case-sensitive. An unknown function or variable stays in the text unchanged, as in JMeter. Substitution is single-pass: a value that a variable or function inserts (for example, an extracted response value) is never parsed again. Only `__eval` and `__evalVar` evaluate again, at most 10 levels deep.

| Function | Description | Example |
|----------|-------------|---------|
| `${__P(name,default)}` | Run property (CLI `-v`, execute request `variables`); `1` when unset and no default | `${__P(users,5)}` |
| `${__property(name,default)}` | Like `__P`; empty when unset and no default | `${__property(env,dev)}` |
| `${__UUID()}` | Random UUID | `550e8400-e29b-41d4-a716-446655440000` |
| `${__time(format,var)}` | Current time; no format = epoch ms, `/1000` = seconds, tokens `yyyy MM dd HH mm ss SSS` | `${__time(yyyy-MM-dd)}` |
| `${__Random(min,max,var)}` | Random whole number, `min` to `max` inclusive | `${__Random(1,100)}` |
| `${__RandomString(length,chars,var)}` | Random string from `chars` (default letters and digits) | `${__RandomString(10)}` |
| `${__counter(TRUE\|FALSE,var)}` | `TRUE`: one counter per thread; `FALSE`: one counter for the run. Each call text has its own counter | `1`, `2`, `3`... |
| `${__threadNum}` | Thread number in its group, from 1 | `1` |
| `${__intSum(a,b,...,var)}` | Sum of whole numbers | `${__intSum(2,3)}` |
| `${__longSum(a,b,...,var)}` | Sum of 64-bit whole numbers | `${__longSum(9007199254740993,1)}` |
| `${__urlencode(text)}` | URL-encode (space becomes `+`) | `${__urlencode(a b)}` |
| `${__V(name,default)}` | Value of the variable named by `name` (may be built from other variables) | `${__V(user_${__threadNum},none)}` |
| `${__eval(text)}` | Evaluate `text` once more | `${__eval(${template})}` |
| `${__evalVar(name)}` | Evaluate the value of variable `name` | `${__evalVar(template)}` |
| `${__jexl3(expr)}` | Boolean comparison (also `__jexl2`, `__groovy`, `__javaScript`); same grammar as the If Controller | `${__jexl3(${count} > 3)}` |

A trailing `var` argument also stores the result in that variable.

Not supported: `__uuid`, `__timestamp`, `__random`, `__randomString`, `__env`, `__dateFormat` (lowercase or non-JMeter names stay as text).

## Hooks

Not supported. A `hooks { ... }` block (`beforeAll`, `afterAll`, `beforeEach`, `afterEach`, `onFailure`) parses but no run reads it. Use a `setup-thread-group` for work before the run and a `teardown-thread-group` for work after it. Teardown groups also run after a cancel, a stop on error or a failed setup. Reports are exported with `GET /api/v1/executions/{id}/report?format=...` or the CLI `--format` option.

## Complete Example

```hocon
testcraft {
  version = "1.0"

  plan {
    name = "E-commerce API Tests"
    description = "Test the e-commerce API endpoints"
    tags = ["api", "e-commerce", "integration"]

    settings {
      stopOnError = false
    }

    variables {
      baseUrl = ${?API_URL} "https://api.example.com"
      apiKey = "${__P(apiKey)}"
    }

    nodes = [
      {
        id = "setup"
        type = "setup-thread-group"
        name = "Get Auth Token"
        config { threads = 1, loops = 1, onSampleError = "stoptest" }
        children = [
          {
            id = "setup-auth"
            type = "http-request"
            name = "Get Auth Token"
            config {
              method = "POST"
              url = "${baseUrl}/auth/token"
              headers { Content-Type = "application/json" }
              bodyData = """{"apiKey": "${apiKey}"}"""
            }
            children = [
              { type = "json-extractor", name = "token", config { variableName = "authToken", jsonPath = "$.token" } }
              { type = "response-assertion", name = "status 200", config { testField = "response-code", testType = "equals", patterns = ["200"] } }
            ]
          }
        ]
      }
      {
        id = "products"
        type = "thread-group"
        name = "Product Tests"
        config { threads = 1, loops = 1 }
        children = [
          { type = "http-header-manager", name = "auth", config { headers { Authorization = "Bearer ${__P(token)}" } } }
          {
            id = "tx-products"
            type = "transaction-controller"
            name = "Product Flow"
            children = [
              {
                id = "list-products"
                type = "http-request"
                name = "List Products"
                config {
                  method = "GET"
                  url = "${baseUrl}/products"
                }
                children = [
                  { type = "response-assertion", name = "status 200", config { testField = "response-code", testType = "equals", patterns = ["200"] } }
                  { type = "json-assertion", name = "has items", config { jsonPath = "$.items" } }
                  { type = "duration-assertion", name = "under 500 ms", config { maxDuration = 500 } }
                  { type = "json-extractor", name = "product ids", config { variableName = "productId", jsonPath = "$.items[*].id", matchNumber = -1 } }
                ]
              }
              {
                id = "foreach-product"
                type = "foreach-controller"
                name = "Validate Each Product"
                config { inputVariable = "productId", outputVariable = "item" }
                children = [
                  {
                    id = "get-product"
                    type = "http-request"
                    name = "Get Product"
                    config {
                      method = "GET"
                      url = "${baseUrl}/products/${item}"
                    }
                    children = [
                      { type = "response-assertion", name = "status 200", config { testField = "response-code", testType = "equals", patterns = ["200"] } }
                      { type = "json-assertion", name = "same id", config { jsonPath = "$.id", expectedValue = "${item}" } }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      }
      {
        id = "cleanup"
        type = "teardown-thread-group"
        name = "Cleanup"
        config { threads = 1, loops = 1 }
        children = [
          {
            id = "cleanup-orders"
            type = "jdbc-request"
            name = "Cleanup Test Data"
            config {
              host = "localhost"
              database = "ecommerce"
              user = "test"
              password = "${__P(dbPassword)}"
              query = "DELETE FROM orders WHERE test_flag = true"
            }
          }
        ]
      }
    ]
  }
}
```

Run it with `testcraft run plan.conf -v apiKey=... token=... dbPassword=...`. Variables do not cross thread groups: each thread starts from the plan variables, so `authToken` extracted in the setup group is not visible in the main group. Pass shared values as run properties and read them with `${__P(name)}`.
