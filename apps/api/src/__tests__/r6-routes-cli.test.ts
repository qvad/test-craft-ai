/**
 * Round 6 fixes in the plan routes and the CLI (agent 4):
 * D-1 CSV files keyed by path (embedCsvFiles and the CLI --csv keys), C-9 execute answers 429
 * when PLAN_MAX_CONCURRENT_RUNS runs are running, C-10 the stream route watches the credential,
 * execute passes planWarnings (without the missing-version warning) and B-14 planVersion,
 * validate warns about the host check and does not list node-defined variables as missing,
 * A-6 the CLI prints a Reason line, and the CLI shows the message of an error body.
 * The CLI tests need the built CLI: cd apps/cli && npm run build.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';

const runner = vi.hoisted(() => ({
  started: [] as Array<{ id: string; plan: any; options: any }>,
  running: 0,
  unsubscribed: 0,
}));
vi.mock('../modules/hocon/plan-runner.js', () => ({
  startPlanRun: (id: string, plan: any, options: any) => {
    runner.started.push({ id, plan, options });
  },
  subscribeToPlanRun: (id: string) => (id === 'e-live' ? () => void runner.unsubscribed++ : undefined),
  getPlanRunReport: () => undefined,
  cancelPlanRun: () => undefined,
  listPlanRuns: () => [],
  getPlanRunStatus: () => undefined,
  runningPlanCount: () => runner.running,
  MAX_CONCURRENT_RUNS: 3,
}));

const stored = vi.hoisted(() => new Map<string, any>());
vi.mock('../modules/hocon/storage.js', () => ({
  InvalidPlanError: class InvalidPlanError extends Error {},
  TestPlanStorage: class {
    async get(id: string) {
      return stored.get(id) ?? null;
    }
  },
}));

const watch = vi.hoisted(() => ({ calls: 0, stops: 0 }));
vi.mock('../modules/auth/auth.plugin.js', () => ({
  watchCredential: () => {
    watch.calls++;
    return () => void watch.stops++;
  },
}));

const { hoconRoutes, embedCsvFiles } = await import('../modules/hocon/routes.js');
const { validateTestPlan } = await import('../modules/hocon/parser.js');

const httpNode = (url = 'http://127.0.0.1:1/x') => ({ type: 'http-request', name: 'hit', config: { method: 'GET', url } });
const plan = (children: unknown[], extra: Record<string, unknown> = {}) => ({
  name: 'P',
  version: '1.0',
  nodes: [{ type: 'thread-group', name: 'U', config: { threads: 1, loops: 1 }, children }],
  ...extra,
});

async function appWith(scopes: string[]): Promise<FastifyInstance> {
  const app = Fastify();
  app.addHook('onRequest', async (request) => {
    request.user = { id: 'u1', email: 'alice@test', name: 'U', role: 'user', createdAt: new Date() };
    request.scopes = scopes;
  });
  await app.register(websocket);
  await app.register(hoconRoutes, { prefix: '/api/v1' });
  await app.ready();
  return app;
}

describe('r6 plan routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await appWith(['read', 'write']);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    runner.started.length = 0;
    runner.running = 0;
    runner.unsubscribed = 0;
    watch.calls = 0;
    watch.stops = 0;
    stored.clear();
  });

  describe('execute passes planWarnings and planVersion', () => {
    it('planWarnings are the validator warnings without the missing-version warning', async () => {
      const body = { name: 'NoVersion', nodes: [{ type: 'thread-group', name: 'U', config: { threads: 1 }, children: [httpNode(), { type: 'no-such-type', name: 'odd' }] }] };
      const expected = validateTestPlan(body).warnings;
      expect(expected).toContain('Missing version, will default to 1.0');

      const res = await app.inject({ method: 'POST', url: '/api/v1/plans/execute', payload: { plan: body } });
      expect(res.statusCode).toBe(202);
      expect(runner.started).toHaveLength(1);
      const { planWarnings } = runner.started[0].options;
      expect(planWarnings).toEqual(expected.filter((w: string) => w !== 'Missing version, will default to 1.0'));
      expect(planWarnings.some((w: string) => w.includes('Unknown node type "no-such-type"'))).toBe(true);
    });

    it('B-14: a stored plan run gets planId and planVersion', async () => {
      const id = '11111111-1111-4111-8111-111111111111';
      stored.set(id, {
        id,
        version: 7,
        hoconContent: `testcraft { plan { name = "Stored", version = "1.0", nodes = [ { type = "thread-group", name = "U", config { threads = 1 }, children = [ { type = "http-request", name = "hit", config { method = "GET", url = "http://127.0.0.1:1/x" } } ] } ] } }`,
      });
      const res = await app.inject({ method: 'POST', url: '/api/v1/plans/execute', payload: { planId: id } });
      expect(res.statusCode).toBe(202);
      expect(runner.started[0].options).toMatchObject({ planId: id, planVersion: 7 });
    });
  });

  describe('C-9: run limit', () => {
    it('answers 429 with Retry-After 5 and starts nothing when the limit is reached', async () => {
      runner.running = 3;
      const res = await app.inject({ method: 'POST', url: '/api/v1/plans/execute', payload: { plan: plan([httpNode()]) } });
      expect(res.statusCode).toBe(429);
      expect(res.headers['retry-after']).toBe('5');
      expect(res.json()).toEqual({
        error: 'Too Many Requests',
        message: '3 plan runs are already running (PLAN_MAX_CONCURRENT_RUNS); wait for one to end',
      });
      expect(runner.started).toHaveLength(0);
    });

    it('starts the run below the limit', async () => {
      runner.running = 2;
      const res = await app.inject({ method: 'POST', url: '/api/v1/plans/execute', payload: { plan: plan([httpNode()]) } });
      expect(res.statusCode).toBe(202);
      expect(runner.started).toHaveLength(1);
    });
  });

  describe('validate', () => {
    it('warns that execute will refuse a host node for this caller', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/plans/validate',
        payload: { plan: plan([{ type: 'shell-command', name: 'List', config: { command: 'ls' } }]) },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.valid).toBe(true);
      expect(body.warnings).toContain(
        'Node "List" (shell-command) needs the "host" scope; running this plan with the current credential will be refused (403)'
      );
    });

    it('does not list variables that nodes define as missing', async () => {
      const children = [
        { type: 'csv-data-set', name: 'Users', config: { filename: 'u.csv', variableNames: 'user,pass' } },
        { type: 'user-defined-variables', name: 'UDV', config: { variables: [{ name: 'host', value: 'h' }] } },
        { type: 'counter', name: 'Off', enabled: false, config: { variableName: 'cnt' } },
        {
          ...httpNode('http://${host}/a?u=${user}&p=${pass}&t=${tok_1}&m=${tok_matchNr}&j=${id}&k=${second}&c=${cnt}&n=${nope}&e=${env.HOME}'),
          children: [
            { type: 'regex-extractor', name: 'Tok', config: { variableName: 'tok', regex: 'x(.)' } },
            { type: 'json-extractor', name: 'Id', config: { variableName: 'id', jsonPath: '$.id', extra: [{ variableName: 'second', jsonPath: '$.b' }] } },
          ],
        },
      ];
      const res = await app.inject({ method: 'POST', url: '/api/v1/plans/validate', payload: { plan: plan(children) } });
      expect(res.statusCode).toBe(200);
      expect(res.json().executionPlan.variables.missing.sort()).toEqual(['cnt', 'nope']);
    });
  });

  describe('C-10: stream', () => {
    it('watches the credential while the stream is open and stops the watch on close', async () => {
      const ws = await app.injectWS('/api/v1/executions/e-live/stream');
      expect(watch.calls).toBe(1);
      const closed = new Promise((resolve) => ws.once('close', resolve));
      ws.terminate();
      await closed;
      await vi.waitFor(() => {
        expect(watch.stops).toBe(1);
        expect(runner.unsubscribed).toBe(1);
      });
    });
  });

  describe('D-1: embedCsvFiles', () => {
    const csvNode = (filename: string) => ({ type: 'csv-data-set', name: `CSV ${filename}`, config: { filename } }) as any;

    it('takes the exact path first, then a unique path suffix, then a unique file name', () => {
      const a = csvNode('data/a/users.csv');
      const b = csvNode('C:\\perf\\data\\b\\users.csv');
      const c = csvNode('other/items.csv');
      const warnings = embedCsvFiles([a, b, c], {
        'data/a/users.csv': 'A',
        'data/b/users.csv': 'B',
        '/home/u/p/lists/items.csv': 'I',
      });
      expect(warnings).toEqual([]);
      expect(a.config.data).toBe('A');
      expect(b.config.data).toBe('B');
      expect(c.config.data).toBe('I');
    });

    it('a backslash key matches a slash filename', () => {
      const a = csvNode('data/users.csv');
      expect(embedCsvFiles([a], { 'data\\users.csv': 'X' })).toEqual([]);
      expect(a.config.data).toBe('X');
    });

    it('warns and embeds nothing when several files share the file name and no path decides', () => {
      const a = csvNode('users.csv');
      const warnings = embedCsvFiles([a], { 'x/users.csv': 'X', 'y/users.csv': 'Y' });
      expect(a.config.data).toBeUndefined();
      expect(warnings).toEqual([
        'CSV file "users.csv" for "CSV users.csv" matches several uploaded files (x/users.csv, y/users.csv); pass paths that match the filename in the plan',
      ]);
    });
  });
});

const cli = fileURLToPath(new URL('../../../cli/dist/index.js', import.meta.url));
const runJs = fileURLToPath(new URL('../../../cli/dist/commands/run.js', import.meta.url));

function runCli(args: string[], cwd: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args], { cwd, timeout: 20000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0;
      resolve({ code, output: `${stdout}${stderr}` });
    });
  });
}

describe.skipIf(!existsSync(cli))('r6 CLI', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'tc-cli-r6-'));
    writeFileSync(join(dir, 'plan.conf'), 'testcraft { plan { name = "x", nodes = [] } }');
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe('D-1: --csv keys', () => {
    it('keys each file by its path and refuses a path given twice', async () => {
      const { readCsvFiles } = await import(pathToFileURL(runJs).href);
      writeFileSync(join(dir, 'a.csv'), 'a\n1\n');
      writeFileSync(join(dir, 'b.csv'), 'b\n2\n');
      const files = await readCsvFiles([join(dir, 'a.csv'), join(dir, 'b.csv')]);
      expect(files).toEqual({ [join(dir, 'a.csv')]: 'a\n1\n', [join(dir, 'b.csv')]: 'b\n2\n' });
      await expect(readCsvFiles([join(dir, 'a.csv'), join(dir, 'a.csv')])).rejects.toThrow(`--csv lists ${join(dir, 'a.csv')} twice`);
    });
  });

  describe('run against a fake API', () => {
    let server: Server;
    let wss: WebSocketServer;
    let apiUrl: string;
    let events: unknown[] = [];
    let executeStatus = 202;

    beforeAll(async () => {
      server = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          if (req.method === 'GET' && req.url?.startsWith('/api/v1/executions/e-r6/report')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{}');
            return;
          }
          if (req.method === 'POST' && req.url === '/api/v1/plans/execute') {
            if (executeStatus === 429) {
              res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '5' });
              res.end(JSON.stringify({ error: 'Too Many Requests', message: '20 plan runs are already running (PLAN_MAX_CONCURRENT_RUNS); wait for one to end' }));
              return;
            }
            res.writeHead(202, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ executionId: 'e-r6' }));
            return;
          }
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
        });
      });
      wss = new WebSocketServer({ server });
      wss.on('connection', (socket) => {
        for (const event of events) socket.send(JSON.stringify(event));
        setTimeout(() => socket.close(), 50);
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      apiUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    afterAll(async () => {
      wss.close();
      await new Promise((r) => server.close(r));
    });

    beforeEach(() => {
      executeStatus = 202;
    });

    it('A-6: prints the Reason line of a failed run', async () => {
      events = [
        { type: 'execution:started', executionId: 'e-r6' },
        {
          type: 'execution:completed',
          executionId: 'e-r6',
          status: 'failed',
          reason: 'Every sampler was skipped: 0 tests ran',
          totalTests: 0,
          passed: 0,
          failed: 0,
          skipped: 2,
          duration: 3,
        },
      ];
      const { code, output } = await runCli(['run', 'plan.conf', '--ci', '--api-url', apiUrl], dir);
      expect(code).toBe(1);
      expect(output).toContain('Reason: Every sampler was skipped: 0 tests ran');
    });

    it('A-6: a run error without a completed event is printed once, as the reason', async () => {
      events = [{ type: 'execution:error', executionId: 'e-r6', error: 'Execution not found' }];
      const { output } = await runCli(['run', 'plan.conf', '--ci', '--api-url', apiUrl], dir);
      expect(output).toContain('Reason: Execution not found');
      expect(output).not.toContain('Error: Execution not found');
    });

    it('C-9: shows the message of a 429 answer', async () => {
      executeStatus = 429;
      const { code, output } = await runCli(['run', 'plan.conf', '--ci', '--api-url', apiUrl], dir);
      expect(code).not.toBe(0);
      expect(output).toContain('Too Many Requests: 20 plan runs are already running (PLAN_MAX_CONCURRENT_RUNS); wait for one to end');
    });
  });
});
