---
name: testcraft-test-node
description: Run one TestCraft test node (HTTP request, assertion, extractor, timer, shell command) through the API and read the result. Use to check an endpoint or to try a node config before you put it in a plan.
---

# Run one test node

The API must answer on port 3000. If `curl -s http://localhost:3000/api/v1/health`
does not print `"status":"ok"`, use the skill `testcraft-start-stack` first.

## The request

Send `POST http://localhost:3000/api/v1/test/node` with this JSON body:

```json
{ "nodeType": "<node type>", "config": { }, "inputs": { } }
```

- `nodeType`: one name from the list at the end of this file.
- `config`: the settings of the node.
- `inputs`: values the node reads. `${name}` in `config` is replaced by `inputs.name`.

## The response

```json
{ "nodeType": "...", "status": "success", "output": { }, "error": "...", "extractedValues": { }, "duration": 7, "logs": [ ] }
```

`error` is present only when the node failed. `extractedValues` is present only when the node set variables.

Read `status` first.

- `"success"`: the node passed.
- `"error"`: the node failed. `error` gives the reason.
- `"timeout"`: the node ran too long.

## Examples

Copy one example. Change only the values in `config` and `inputs`.

### HTTP request

```bash
curl -s -X POST http://localhost:3000/api/v1/test/node -H 'content-type: application/json' -d '{
  "nodeType": "http-request",
  "config": { "method": "GET", "protocol": "http", "serverName": "localhost", "port": 3000, "path": "/api/v1/health" },
  "inputs": {}
}'
```

Result: `"status":"success"`, `output.statusCode` is `200`, `output.body` is the response body.
A status code of 400 or more gives `"status":"error"`.

Other `config` keys: `headers` (object), `bodyData` (string, for POST, PUT, PATCH),
`parameters` (list of `{"name": "...", "value": "..."}`), `responseTimeout` (milliseconds).

### Check that a response contains a text

```bash
curl -s -X POST http://localhost:3000/api/v1/test/node -H 'content-type: application/json' -d '{
  "nodeType": "response-assertion",
  "config": { "testField": "response-text", "testType": "contains", "patterns": ["ok"] },
  "inputs": { "response": { "body": "{\"status\":\"ok\"}", "statusCode": 200 } }
}'
```

Result: `"status":"success"` and `output.results[0].matched` is `true`. If a pattern is missing:
`"status":"error"` and `"error":"response-data should contains \"...\" (actual: \"...\")"`.

### Check one JSON value

```json
{
  "nodeType": "json-assertion",
  "config": { "jsonPath": "$.status", "expectedValue": "ok" },
  "inputs": { "response": { "body": "{\"status\":\"ok\"}" } }
}
```

Result: `"status":"success"` and `output.actual` is `"ok"`.

### Take one value out of a JSON response

```json
{
  "nodeType": "json-extractor",
  "config": { "variableName": "status", "jsonPath": "$.status", "matchNumber": 1, "defaultValue": "NOT_FOUND" },
  "inputs": { "response": { "body": "{\"status\":\"ok\"}" } }
}
```

Result: `extractedValues` is `{"status_matchNr":"1","status":"ok"}`.

### Controllers and config elements

Thread groups, controllers (`if-controller`, `loop-controller`, ...), config elements
(`user-defined-variables`, `csv-data-set`, ...) and `constant-throughput-timer` run only inside a plan.
This endpoint answers `"status":"error"` with `"error":"<type> runs only inside a plan: run the plan to use it"`.
To try one, put it in a plan (skill `testcraft-write-plan`) and run the plan.

### Other verified configs

| nodeType | config | inputs | Result |
|----------|--------|--------|--------|
| `shell-command` | `{"command":"echo","arguments":["hello"],"expectedReturnCode":0}` | `{}` | `output.stdout` is `"hello\n"` |
| `constant-timer` | `{"delay":200}` | `{}` | `output.delay` is `200` |
| `duration-assertion` | `{"maxDuration":5000}` | `{"response":{"duration":2000}}` | `"status":"success"`, `output.actual` is `2000` |

## Use two nodes in a row

To check a live endpoint: run `http-request`, then put its result into the next node.

1. Run the HTTP request example. Keep `output.body` and `output.statusCode`.
2. Convert `output.body` to a JSON string.
3. Send the assertion with `"inputs": { "response": { "body": "<that string>", "statusCode": <that code> } }`.

## Rules

- A wrong `nodeType` gives `"status":"error"` with
  `"error":"Node type \"<name>\" is not supported by TestCraft"`. Check the name.
- To get the list of valid names: `curl -s http://localhost:3000/api/v1/test/node-types`.
  Types with `"planOnly":true` run only inside a plan.
- More configs for every node type are in `tests/framework/test-cases/*.ts`. Search there for
  `nodeType: '<name>'` and copy the `config` and `inputs` of that test case.

## Stop and report

- The API answers with HTTP 500 two times for the same request.
- The node type starts with `k8s-`. It needs a Kubernetes cluster.

## Common node types

`http-request`, `graphql-request`, `jdbc-request`, `postgresql-request`, `shell-command`,
`script-sampler`, `response-assertion`, `json-assertion`, `duration-assertion`, `size-assertion`,
`json-extractor`, `regex-extractor`, `constant-timer`.
