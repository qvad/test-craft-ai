# Skills for small LLM agents

Each folder holds one `SKILL.md`: a short instruction file for a local LLM agent
(for example a model served by Ollama or LM Studio) that works in this repository.

Load one skill at a time. Pick it by the task:

| Task | Skill |
|------|-------|
| Start the database and the API, check they answer | `testcraft-start-stack/SKILL.md` |
| Write a test plan file and store it on the server | `testcraft-write-plan/SKILL.md` |
| Run one test node (HTTP call, assertion, extractor) | `testcraft-test-node/SKILL.md` |
| Check that the code still builds and all tests pass | `testcraft-run-checks/SKILL.md` |

The examples in `testcraft-test-node` and the steps in `testcraft-write-plan` were run against this
repository on 2026-12-09. The test counts in `testcraft-run-checks` are from 2026-12-08 and 2026-12-09.
The commands in `testcraft-start-stack` were last run on 2026-11-10.

The files follow these rules, so that a small model can apply them:

- One task per file. Steps are numbered and each step has one command.
- Each step states the output that means success.
- Examples are complete. Copy one and change only the marked values.
- A "Stop and report" section lists the cases the agent must not try to fix.
