---
name: testcraft-run-checks
description: Run the TestCraft build and all test suites and report which ones pass. Use after any code change in this repository and before you say a change is done.
---

# Run the TestCraft checks

Run the checks in this order from the repository root. Run all five even if one fails.
Checks 1, 2, 3 and 5 pass when the exit code is `0`. Print the exit code with `echo $?` after each command.

| # | Command | Needs | Passes when the output shows |
|---|---------|-------|------------------------------|
| 1 | `npm run build` | nothing | `Tasks:    5 successful, 5 total` |
| 2 | `(cd apps/api && npx vitest run)` | nothing | `Tests` line with `passed` and no `failed` |
| 3 | `(cd apps/web && npx ng test --no-watch)` | nothing | `Tests` line with `passed` and no `failed` |
| 4 | `SKIP_K8S_TESTS=true npm run test:full` | API on port 3000 | a `Failed:` count no higher than before your change |
| 5 | `npm test -w @testcraft/mcp` | nothing | `Tests  56 passed (56)` |

Check 4 is out of date. It still sends plan-only node types (controllers, config elements) and
node types the API does not run (`ai-*`, `kafka-*`, `mongodb-request`) to `/test/node`, and its HTTP cases call `httpbin.org`, so many
cases fail and its exit code is `1`. Run it before and after your change and compare the
`FAILED TESTS:` lists. A test that passed before and fails after is a failure.

Check 4 needs the stack. If `curl -s http://localhost:3000/api/v1/health` does not print
`"status":"ok"`, use the skill `testcraft-start-stack` first.

If the database runs on another port, add it to check 4:

```bash
YUGABYTE_PORT=15433 SKIP_K8S_TESTS=true npm run test:full
```

Counts on 2026-12-10: check 2 gives 699 passed and 1 skipped, check 3 gives 370 passed,
check 5 gives 56 passed. The CLI has its own tests: `npm test -w apps/cli` gives 17 passed. On 2026-12-09 check 4 gave 78 passed and 104 failed of 182.
A lower `passed` count after your change means tests were removed or skipped. Report it.

## Read a failure

- Check 1: the first line that contains `error TS` names the file and the line.
- Checks 2 and 3: each failed test starts with `FAIL` and the file name. The lines below it
  show the expected and the actual value.
- Check 4: failed tests are under `FAILED TESTS:`. Each has a `Node Type:` line. Run that node
  alone with the skill `testcraft-test-node` to see the full response.

## Faster runs while you work

| Command | Runs |
|---------|------|
| `(cd apps/api && npx vitest run src/__tests__/<file>.test.ts)` | one API test file |
| `SKIP_K8S_TESTS=true npm run test:smoke` | 8 node tests (4 failed on 2026-12-09, same reasons as check 4) |
| `npm run test:http` | HTTP node tests |
| `npm run test:controllers` | controller node tests |
| `npm run test:assertions` | assertion node tests |

## Report

Report one line for each check: the number, `pass` or `fail`, and the counts. Example:

```
1 pass (5 of 5 built)
2 pass (699 passed, 1 skipped)
3 pass (370 passed)
4 fail (76 passed, 106 failed; new failures: json-assertion, http-request)
5 pass (56 passed)
```

## Rules

- Do not delete a test, add `.skip`, or change an expected value to make a check pass.
- Do not say a change is done while a check fails. Report the failure.
- `npm run lint` does not work in this repository (ESLint is not installed). Do not run it as a check.
- Without `SKIP_K8S_TESTS=true`, the `k8s-pod` test fails on a machine with no Kubernetes cluster.
  That failure is expected.

## Stop and report

- A check fails and the failing file is not one you changed.
- Check 4 fails with different tests on each run.
- A command needs `sudo`.
