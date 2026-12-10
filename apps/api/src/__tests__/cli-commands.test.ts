/**
 * CLI commands against a fake API (needs the built CLI: cd apps/cli && npm run build):
 * list --tags, connection errors, run --dry-run, validate, init templates, and reports
 * after execution:error. The init template check also uses the live API when it runs.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';

const cli = fileURLToPath(new URL('../../../cli/dist/index.js', import.meta.url));
const errorsJs = fileURLToPath(new URL('../../../cli/dist/errors.js', import.meta.url));
const LIVE_API = process.env.TESTCRAFT_API_URL || 'http://127.0.0.1:3000';

function runCli(args: string[], cwd: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args], { cwd, timeout: 20000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0;
      resolve({ code, output: `${stdout}${stderr}` });
    });
  });
}

async function liveApiUp(): Promise<boolean> {
  try {
    const res = await fetch(`${LIVE_API}/api/v1/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

interface Reply { status: number; body: unknown }

describe.skipIf(!existsSync(cli))('CLI commands', () => {
  let dir: string;
  let server: Server;
  let wss: WebSocketServer;
  let apiUrl: string;
  let requests: Array<{ method: string; url: string; body: any }>;
  let routes: Record<string, Reply>;
  let wsEvents: unknown[];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tc-cli-cmd-'));
    writeFileSync(join(dir, 'plan.conf'), 'testcraft { plan { name = "x", nodes = [] } }');
    server = createServer((req, res) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => {
        let body: any;
        try { body = JSON.parse(data); } catch { body = undefined; }
        requests.push({ method: req.method ?? 'GET', url: req.url ?? '/', body });
        const path = (req.url ?? '/').split('?')[0];
        const reply = routes[`${req.method} ${path}`] ?? { status: 404, body: { error: `no fake route ${path}` } };
        const text = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
        res.writeHead(reply.status, { 'content-type': typeof reply.body === 'string' ? 'text/plain' : 'application/json' });
        res.end(text);
      });
    });
    // The run stream: send the configured events, then close.
    wss = new WebSocketServer({ server });
    wss.on('connection', (socket) => {
      for (const event of wsEvents) socket.send(JSON.stringify(event));
      setTimeout(() => socket.close(), 50);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    apiUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  beforeEach(() => {
    requests = [];
    routes = {};
    wsEvents = [];
  });

  afterAll(async () => {
    wss.close();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  it('list --tags sends repeated tags= parameters', async () => {
    routes['GET /api/v1/plans'] = { status: 200, body: { items: [], total: 0 } };
    const { code } = await runCli(['list', '--api-url', apiUrl, '--tags', 'smoke', 'api'], dir);
    expect(code).toBe(0);
    const query = new URLSearchParams(requests[0].url.split('?')[1]);
    expect(query.getAll('tags')).toEqual(['smoke', 'api']);
    expect(requests[0].url).not.toContain('%5B%5D');
  });

  it('a refused connection to localhost prints the address and code', async () => {
    const { code, output } = await runCli(['list', '--api-url', 'http://localhost:59997'], dir);
    expect(code).toBe(1);
    expect(output).toMatch(/ECONNREFUSED .*59997/);
    expect(output).toContain('GET http://localhost:59997/api/v1/plans');
  });

  it('errorMessage unwraps an AggregateError with an empty message', async () => {
    const { errorMessage } = await import(pathToFileURL(errorsJs).href);
    const agg = new AggregateError([new Error('connect ECONNREFUSED ::1:1'), new Error('connect ECONNREFUSED 127.0.0.1:1')], '');
    expect(errorMessage(agg)).toBe('connect ECONNREFUSED ::1:1; connect ECONNREFUSED 127.0.0.1:1');
    const coded = Object.assign(new Error(''), { code: 'ECONNRESET' });
    expect(errorMessage(coded)).toBe('ECONNRESET');
  });

  it('run --dry-run prints the parse errors of a 400 and exits 1', async () => {
    routes['POST /api/v1/plans/validate'] = { status: 400, body: { valid: false, errors: ['Failed to parse HOCON: line 3'], warnings: [] } };
    const { code, output } = await runCli(['run', 'plan.conf', '--dry-run', '--api-url', apiUrl], dir);
    expect(code).toBe(1);
    expect(output).toContain('Failed to parse HOCON: line 3');
    expect(output).not.toContain('Request failed with status code 400');
  });

  it('run --dry-run exits 1 when HTTP 200 says valid:false', async () => {
    routes['POST /api/v1/plans/validate'] = { status: 200, body: { valid: false, errors: ['Plan must have a name'], warnings: ['w1'] } };
    const { code, output } = await runCli(['run', 'plan.conf', '--dry-run', '--api-url', apiUrl], dir);
    expect(code).toBe(1);
    expect(output).toContain('Plan must have a name');
    expect(output).toContain('w1');
  });

  it('run --dry-run of a valid plan prints the warnings and exits 0', async () => {
    routes['POST /api/v1/plans/validate'] = {
      status: 200,
      body: { valid: true, errors: [], warnings: ['no url'], executionPlan: { name: 'x', nodeCount: 0, nodes: [], warnings: ['no url'] } },
    };
    const { code, output } = await runCli(['run', 'plan.conf', '--dry-run', '--api-url', apiUrl], dir);
    expect(code).toBe(0);
    expect(output).toContain('no url');
  });

  it('validate uses the API and prints its errors', async () => {
    routes['POST /api/v1/plans/validate'] = { status: 400, body: { valid: false, errors: ['Failed to parse HOCON: bad'], warnings: [] } };
    const { code, output } = await runCli(['validate', 'plan.conf', '--api-url', apiUrl], dir);
    expect(code).toBe(1);
    expect(output).toContain('Failed to parse HOCON: bad');
    expect(requests[0].body).toEqual({ hoconContent: readFileSync(join(dir, 'plan.conf'), 'utf-8') });
  });

  it('validate --strict fails on API warnings', async () => {
    routes['POST /api/v1/plans/validate'] = { status: 200, body: { valid: true, errors: [], warnings: ['careful'] } };
    expect((await runCli(['validate', 'plan.conf', '--api-url', apiUrl], dir)).code).toBe(0);
    const strict = await runCli(['validate', 'plan.conf', '--strict', '--api-url', apiUrl], dir);
    expect(strict.code).toBe(1);
    expect(strict.output).toContain('careful');
  });

  it('validate exits 1 when the API is unreachable and suggests --offline', async () => {
    const { code, output } = await runCli(['validate', 'plan.conf', '--api-url', 'http://127.0.0.1:59996'], dir);
    expect(code).toBe(1);
    expect(output).toContain('--offline');
  });

  it('validate --offline accepts an unquoted version', async () => {
    writeFileSync(join(dir, 'unquoted.conf'), 'testcraft {\n  version = 1.0\n  plan {\n    name = "x"\n    nodes = []\n  }\n}\n');
    const { code, output } = await runCli(['validate', 'unquoted.conf', '--offline', '--strict', '--api-url', 'http://127.0.0.1:59996'], dir);
    expect(output).not.toContain('Missing version');
    expect(code).toBe(0);
  });

  it('run writes the reports and exits 1 after execution:error', async () => {
    routes['POST /api/v1/plans/execute'] = { status: 202, body: { executionId: 'e-err' } };
    routes['GET /api/v1/executions/e-err/report'] = { status: 200, body: '<testsuites errors="1"/>' };
    wsEvents = [
      { type: 'execution:started', executionId: 'e-err' },
      { type: 'execution:error', executionId: 'e-err', error: 'Setup exploded' },
      { type: 'execution:completed', executionId: 'e-err', status: 'error', totalTests: 0, passed: 0, failed: 0, skipped: 0, duration: 3, error: 'Setup exploded' },
    ];
    const { code, output } = await runCli(['run', 'plan.conf', '-o', 'out-err', '-f', 'junit', '--api-url', apiUrl], dir);
    expect(code).toBe(1);
    expect(output).toContain('Setup exploded');
    expect(readFileSync(join(dir, 'out-err', 'test-report.xml'), 'utf-8')).toBe('<testsuites errors="1"/>');
  });

  it('run exits 1 with a warning when execution:error has no report', async () => {
    routes['POST /api/v1/plans/execute'] = { status: 202, body: { executionId: 'e-gone' } };
    wsEvents = [{ type: 'execution:error', executionId: 'e-gone', error: 'Execution not found' }];
    const { code, output } = await runCli(['run', 'plan.conf', '-o', 'out-gone', '--api-url', apiUrl], dir);
    expect(code).toBe(1);
    expect(output).toContain('Execution not found');
    expect(output).toContain('Could not write reports');
  });

  it('init rejects an unknown template', async () => {
    const { code, output } = await runCli(['init', '-t', 'ai', '-o', 'ai.conf'], dir);
    expect(code).toBe(1);
    expect(output).toContain('Templates: http, database, load');
    expect(existsSync(join(dir, 'ai.conf'))).toBe(false);
  });

  it('every init template validates on the live API with no errors or warnings', async (ctx) => {
    if (!(await liveApiUp())) ctx.skip(`no TestCraft API at ${LIVE_API}`);
    for (const template of ['http', 'database', 'load']) {
      const file = `${template}.conf`;
      expect((await runCli(['init', '-t', template, '-o', file], dir)).code).toBe(0);
      const res = await fetch(`${LIVE_API}/api/v1/plans/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hoconContent: readFileSync(join(dir, file), 'utf-8') }),
      });
      const result = await res.json();
      expect({ template, ...result }).toMatchObject({ template, valid: true, errors: [], warnings: [] });
    }
  });
});
