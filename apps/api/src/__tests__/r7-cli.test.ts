/**
 * Round 7 CLI fix (agent 2): --api-key and TESTCRAFT_API_KEY, sent as X-API-Key on HTTP requests
 * and on the run stream, shown in --help without the key value, and 401/403 errors that say
 * which credential to set. Needs the built CLI: cd apps/cli && npm run build.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const cli = fileURLToPath(new URL('../../../cli/dist/index.js', import.meta.url));

interface Reply { status: number; body: unknown }

/** Runs the CLI without TESTCRAFT_API_KEY from this process, plus the given variables. */
function runCli(args: string[], cwd: string, env: Record<string, string> = {}): Promise<{ code: number; output: string }> {
  const base = { ...process.env };
  delete base.TESTCRAFT_API_KEY;
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args], { cwd, timeout: 20000, env: { ...base, ...env } }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0;
      resolve({ code, output: `${stdout}${stderr}` });
    });
  });
}

describe.skipIf(!existsSync(cli))('CLI API key', () => {
  let dir: string;
  let server: Server;
  let wss: WebSocketServer;
  let apiUrl: string;
  let requests: Array<{ method: string; url: string; headers: IncomingHttpHeaders }>;
  let upgrades: IncomingHttpHeaders[];
  let routes: Record<string, Reply>;
  let wsEvents: unknown[];
  /** When true, /api/v1/plans* routes answer 401 unless X-API-Key is tc_good. */
  let needKey: boolean;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tc-cli-r7-'));
    writeFileSync(join(dir, 'plan.conf'), 'testcraft { plan { name = "x", nodes = [] } }');
    server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        requests.push({ method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers });
        const path = (req.url ?? '/').split('?')[0];
        const reply = routes[`${req.method} ${path}`] ?? { status: 404, body: { error: `no fake route ${path}` } };
        const status = needKey && path.startsWith('/api/v1/plans') && req.headers['x-api-key'] !== 'tc_good' ? 401 : reply.status;
        const body = status === 401 ? { error: 'Unauthorized', message: 'Invalid API key' } : reply.body;
        res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' });
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
      });
    });
    wss = new WebSocketServer({ server });
    wss.on('connection', (socket, req) => {
      upgrades.push(req.headers);
      for (const event of wsEvents) socket.send(JSON.stringify(event));
      setTimeout(() => socket.close(), 50);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    apiUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  beforeEach(() => {
    requests = [];
    upgrades = [];
    routes = {};
    wsEvents = [];
    needKey = false;
  });

  afterAll(async () => {
    wss.close();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  it('--help of every API command shows --api-key and never the key value', async () => {
    for (const command of ['run', 'validate', 'export', 'import', 'import-jmx', 'list']) {
      const { output } = await runCli([command, '--help'], dir, { TESTCRAFT_API_KEY: 'tc_secret_value' });
      expect(output, command).toContain('--api-key <key>');
      expect(output, command).toContain('TESTCRAFT_API_KEY');
      expect(output, command).not.toContain('tc_secret_value');
    }
  });

  it('--api-key is sent as X-API-Key', async () => {
    routes['GET /api/v1/plans'] = { status: 200, body: { items: [], total: 0 } };
    const { code } = await runCli(['list', '--api-url', apiUrl, '--api-key', 'tc_good'], dir);
    expect(code).toBe(0);
    expect(requests[0].headers['x-api-key']).toBe('tc_good');
  });

  it('TESTCRAFT_API_KEY is sent, and --api-key wins over it', async () => {
    routes['GET /api/v1/plans'] = { status: 200, body: { items: [], total: 0 } };
    await runCli(['list', '--api-url', apiUrl], dir, { TESTCRAFT_API_KEY: 'tc_env' });
    expect(requests[0].headers['x-api-key']).toBe('tc_env');
    await runCli(['list', '--api-url', apiUrl, '--api-key', 'tc_flag'], dir, { TESTCRAFT_API_KEY: 'tc_env' });
    expect(requests[1].headers['x-api-key']).toBe('tc_flag');
  });

  it('no key: nothing is sent and a 401 says to set --api-key or TESTCRAFT_API_KEY', async () => {
    routes['GET /api/v1/plans'] = { status: 200, body: { items: [], total: 0 } };
    needKey = true;
    const { code, output } = await runCli(['list', '--api-url', apiUrl], dir);
    expect(requests[0].headers['x-api-key']).toBeUndefined();
    expect(code).toBe(1);
    expect(output).toContain('Unauthorized: Invalid API key. The API needs an API key: pass --api-key <key> or set TESTCRAFT_API_KEY.');
  });

  it('a refused key: the 401 says the key was refused', async () => {
    routes['GET /api/v1/plans'] = { status: 200, body: { items: [], total: 0 } };
    needKey = true;
    const { code, output } = await runCli(['list', '--api-url', apiUrl, '--api-key', 'tc_bad'], dir);
    expect(code).toBe(1);
    expect(output).toContain('Unauthorized: Invalid API key. The API refused the API key: pass a valid key with --api-key <key> or TESTCRAFT_API_KEY.');
  });

  it('a 403 names the missing scope', async () => {
    routes['POST /api/v1/plans/import'] = { status: 403, body: { error: 'Forbidden', message: 'Required scope: write' } };
    const { code, output } = await runCli(['import', 'plan.conf', '--api-url', apiUrl, '--api-key', 'tc_read'], dir);
    expect(code).toBe(1);
    expect(output).toContain('Forbidden: Required scope: write. The API key lacks the "write" scope: use a key that has it (--api-key or TESTCRAFT_API_KEY).');
  });

  it('validate: a 401 says which credential to set', async () => {
    routes['POST /api/v1/plans/validate'] = { status: 401, body: { error: 'Unauthorized', message: 'No authentication provided' } };
    const { code, output } = await runCli(['validate', 'plan.conf', '--api-url', apiUrl], dir);
    expect(code).toBe(1);
    expect(output).toContain('HTTP 401: Unauthorized: Invalid API key. The API needs an API key: pass --api-key <key> or set TESTCRAFT_API_KEY.');
  });

  it('run sends the key on the run stream too', async () => {
    routes['POST /api/v1/plans/execute'] = { status: 202, body: { executionId: 'e-key' } };
    routes['GET /api/v1/executions/e-key/report'] = { status: 200, body: '<testsuites/>' };
    wsEvents = [
      { type: 'execution:completed', executionId: 'e-key', status: 'success', totalTests: 0, passed: 0, failed: 0, skipped: 0, duration: 1 },
    ];
    const { code } = await runCli(['run', 'plan.conf', '-o', 'out-key', '-f', 'junit', '--api-url', apiUrl, '--api-key', 'tc_good'], dir);
    expect(code).toBe(0);
    expect(requests.find((r) => r.url === '/api/v1/plans/execute')?.headers['x-api-key']).toBe('tc_good');
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]['x-api-key']).toBe('tc_good');
  });
});
