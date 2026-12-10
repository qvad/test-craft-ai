---
name: testcraft-start-stack
description: Start the TestCraft database and API on this machine and confirm they answer. Use before any task that calls the API on port 3000.
---

# Start the TestCraft stack

Run every command from the repository root (the folder that contains `Makefile`).

## Steps

1. Check if the API already runs.

   ```bash
   curl -s http://localhost:3000/api/v1/health
   ```

   Success: the output contains `"status":"ok"`. If it does, stop here. The stack is up.

2. Start the database.

   ```bash
   make docker-up
   ```

   Success: the output contains `Database is ready at localhost:`.

   If the output contains `port is already allocated`, use another port:

   ```bash
   YB_YSQL_PORT=15433 make docker-up
   ```

   Then use `15433` as the database port in step 3.

3. Start the API in the background. Replace `5433` with the database port from step 2.

   ```bash
   DB_HOST=127.0.0.1 DB_PORT=5433 DB_NAME=testcraft DB_USER=yugabyte DB_PASSWORD=yugabyte \
   AUTH_SKIP_IN_DEV=true NODE_ENV=development \
   npm run start:api > /tmp/testcraft-api.log 2>&1 &
   ```

4. Wait 10 seconds. Then repeat step 1.

   Success: the output contains `"status":"ok"`.

5. Optional: start the web UI.

   ```bash
   npm run start:web > /tmp/testcraft-web.log 2>&1 &
   ```

   Success after 30 seconds: `curl -s -o /dev/null -w "%{http_code}" http://localhost:4200/` prints `200`.

## Stop the stack

```bash
fuser -k -TERM 3000/tcp
fuser -k -TERM 4200/tcp
make docker-down
```

## Stop and report

Do not try to fix these. Report the exact text to the user.

- Step 4 fails two times. Report the last 20 lines of `/tmp/testcraft-api.log`.
- `/tmp/testcraft-api.log` contains `Database initialization failed`.
- A command needs `sudo`.

## Rules

- Do not stop processes by name (`pkill node`, `pkill tsx`). Other projects use the same names.
- Do not read or change `.env` files.
- The API starts without Kubernetes. Only the node type `k8s-pod` needs a cluster.
- Keep `AUTH_SKIP_IN_DEV=true` in step 3. Without it the API answers `Unauthorized` to the CLI,
  the skills and `curl`. Only `/api/v1/health` stays open.
- With `AUTH_SKIP_IN_DEV=true` the API listens on 127.0.0.1 only and accepts only requests to
  `localhost`, `127.0.0.1` or `::1`. Use those names in URLs. Another host name gets `403`.
  Do not set `HOST=0.0.0.0` or `AUTH_SKIP_ALLOWED_HOSTS` unless the user asks for access from
  another machine.
