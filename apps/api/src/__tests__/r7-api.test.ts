/**
 * Round 7 fixes in the API routes, reports, auth, WebSocket helpers, error handler and OpenAPI:
 * B-1 (DB samplers need "host"; only an admin may reach the app database), A-4 (GET returns the
 * full plan), A-8 (expectedVersion, 409), A-9 (import with save: false), A-17 (list counts),
 * A-18/D-3 (list query schema), C-4 (stream backpressure and keepalive), C-7 (cancel force and
 * teardown reply), C-8/D-1 (counting rule), D-2 (Markdown metrics), D-4 (unknown formats),
 * D-5 (XML-safe JUnit), D-12 (deep plans), D-13 (OpenAPI lists every route), D-14 (flat error
 * shape), D-15 (dev-mode user id).
 * The database is an in-memory fake (as in r5-plans.test.ts); the plan runner is a stub that
 * records what the routes pass to it.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { WebSocket } from 'ws';
import { EventEmitter } from 'node:events';
import { XMLValidator } from 'fast-xml-parser';

const fake = vi.hoisted(() => {
  const plans = new Map<string, any>();
  const versions = new Map<string, any>();
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const checkId = (id: unknown) => {
    if (!uuid.test(String(id))) {
      throw Object.assign(new Error(`invalid input syntax for type uuid: "${id}"`), { code: '22P02' });
    }
  };
  const run = async (sql: string, p: any[] = []) => {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (q.startsWith('INSERT INTO test_plans_hocon')) {
      plans.set(p[0], { id: p[0], name: p[1], description: p[2], hocon_content: p[3], version: p[4], tags: p[5], created_by: p[6], created_at: p[7], updated_at: p[8] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('INSERT INTO test_plan_versions')) {
      versions.set(`${p[0]}|${p[1]}`, { plan_id: p[0], version: p[1], hocon_content: p[2], updated_by: p[3], updated_at: p[4] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('UPDATE test_plans_hocon')) {
      Object.assign(plans.get(p[0]), { name: p[1], description: p[2], hocon_content: p[3], version: p[4], tags: p[5], updated_at: p[6] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('SELECT * FROM test_plans_hocon WHERE id')) {
      checkId(p[0]);
      const row = plans.get(p[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('FROM test_plan_versions')) {
      checkId(p[0]);
      const rows = [...versions.values()].filter((v) => v.plan_id === p[0]).sort((a, b) => b.version - a.version);
      return { rows, rowCount: rows.length };
    }
    // api_keys.user_id is a uuid column, as in YugabyteDB.
    if (q.includes('FROM api_keys')) {
      checkId(p[0]);
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 0 };
  };
  const transaction = async (fn: (client: any) => Promise<unknown>) => fn({ query: run });
  return { plans, versions, db: { query: vi.fn(run), transaction: vi.fn(transaction) } };
});

vi.mock('../modules/database/yugabyte-client.js', () => ({ db: fake.db }));
vi.mock('../modules/audit/audit.service.js', () => ({ auditLog: { log: async () => {}, getUserActivity: async () => [] } }));

const runner = vi.hoisted(() => ({
  started: [] as Array<{ id: string; plan: any; options: any }>,
  cancels: [] as Array<{ id: string; options: any }>,
  cancelResult: 'cancelling' as 'cancelling' | 'teardown' | false,
  statuses: new Map<string, any>(),
  listeners: new Map<string, (event: unknown) => void>(),
  reports: new Map<string, string>(),
}));
vi.mock('../modules/hocon/plan-runner.js', () => ({
  startPlanRun: (id: string, plan: any, options: any) => {
    runner.started.push({ id, plan, options });
  },
  subscribeToPlanRun: (id: string, listener: (event: unknown) => void) => {
    if (!runner.statuses.has(id)) return undefined;
    runner.listeners.set(id, listener);
    return () => runner.listeners.delete(id);
  },
  getPlanRunReport: (id: string) => runner.reports.get(id),
  cancelPlanRun: (id: string, options: any) => {
    runner.cancels.push({ id, options });
    return runner.cancelResult;
  },
  listPlanRuns: () => [],
  getPlanRunStatus: (id: string) => runner.statuses.get(id),
  runningPlanCount: () => 0,
  MAX_CONCURRENT_RUNS: 20,
  forgetPlanRun: () => true,
  isPlanRunRunning: () => false,
}));

const nodeTests = vi.hoisted(() => ({ calls: [] as any[][] }));
vi.mock('../modules/testing/executor.js', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    executeNodeTest: async (...args: any[]) => {
      nodeTests.calls.push(args);
      return { status: 'passed', output: 'ok' };
    },
  };
});

const { hoconRoutes } = await import('../modules/hocon/routes.js');
const { testingRoutes } = await import('../modules/testing/routes.js');
const { reportingRoutes, recordPlanRun } = await import('../modules/reporting/routes.js');
const { authRoutes } = await import('../modules/auth/routes.js');
const { default: authPlugin, DEV_USER_ID } = await import('../modules/auth/auth.plugin.js');
const { hostAccessError, isAdmin } = await import('../modules/auth/host-access.js');
const { config } = await import('../config/index.js');
const { sendJson, keepAlive, DEFAULT_MAX_BUFFERED } = await import('../common/ws-send.js');
const { ReportGenerator, buildExecutionReport, countSteps, isReportFormat } = await import('../modules/reporting/report-generator.js');
const { JUnitReporter, sanitizeXmlText } = await import('../modules/reporting/junit-reporter.js');
const { errorHandlerPlugin } = await import('../common/error-handler.js');
const { collectRoutes, docsRoutes } = await import('../modules/docs/openapi.js');

type Caller = { email?: string; scopes: string[] };

/** The plan, test and report routes with a fixed caller, as the auth plugin would set it. */
async function appWith(caller: Caller, opts: { listen?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify();
  if (opts.listen) await app.register(websocket);
  app.addHook('onRequest', async (request) => {
    if (caller.email) request.user = { id: 'u1', email: caller.email, name: 'U', role: 'user', createdAt: new Date() };
    request.scopes = caller.scopes;
  });
  await app.register(hoconRoutes, { prefix: '/api/v1' });
  await app.register(testingRoutes, { prefix: '/api/v1' });
  await app.register(reportingRoutes, { prefix: '/api/v1/reports' });
  if (opts.listen) await app.listen({ port: 0, host: '127.0.0.1' });
  else await app.ready();
  return app;
}

const http = (name = 'hit') => ({ type: 'http-request', name, config: { method: 'GET', url: 'http://127.0.0.1:1/x' } });
const tgPlan = (children: unknown[], name = 'P') => ({
  name,
  nodes: [{ type: 'thread-group', name: 'U', config: { threads: 1, loops: 1 }, children }],
});
const planText = (name: string, extra = '') => `testcraft { plan { name = "${name}"
  ${extra}
  nodes = [ { type = "thread-group", name = "U", config { threads = 1, loops = 1 }
    children = [ { type = "http-request", name = "hit", config { method = "GET", url = "http://127.0.0.1:1/x" } } ] } ] } }`;

const t0 = new Date('2026-03-10T12:00:00Z');
function step(fields: Record<string, unknown>): any {
  return { id: 's', name: 's', type: 'http-request', status: 'passed', startTime: t0, assertions: [], metrics: {}, logs: [], ...fields };
}

beforeEach(() => {
  fake.plans.clear();
  fake.versions.clear();
  runner.started.length = 0;
  runner.cancels.length = 0;
  runner.cancelResult = 'cancelling';
  runner.statuses.clear();
  runner.listeners.clear();
  runner.reports.clear();
  nodeTests.calls.length = 0;
});

const savedAuth = { ...config.auth };
afterEach(() => {
  Object.assign(config.auth, savedAuth);
});

// ---------------------------------------------------------------------------
// B-1: DB samplers need the "host" scope; only an admin reaches the app database
// ---------------------------------------------------------------------------
describe('B-1: DB samplers', () => {
  const DB_TYPES = ['postgresql-request', 'yugabyte-request', 'database-request', 'jdbc-request'];
  const req = (scopes: string[]) => ({ scopes }) as any;

  it('hostAccessError names each DB sampler type for a read,write caller; host and admin pass', () => {
    for (const type of DB_TYPES) {
      expect(hostAccessError(req(['read', 'write']), [{ type, name: 'Q' }])).toBe(`Node "Q" (${type}) needs the "host" scope`);
      expect(hostAccessError(req(['host']), [{ type, name: 'Q' }])).toBeUndefined();
      expect(hostAccessError(req(['admin']), [{ type, name: 'Q' }])).toBeUndefined();
    }
    expect(isAdmin(req(['admin']))).toBe(true);
    expect(isAdmin(req(['host', 'read', 'write']))).toBe(false);
  });

  describe('POST /plans/execute', () => {
    const dbPlan = (type: string) =>
      tgPlan([{ type, name: 'Q', config: { host: 'db.test', database: 'app', user: 'u', username: 'u', query: 'select 1' } }]);

    it('a read,write key gets 403 for each DB sampler type and nothing starts', async () => {
      const app = await appWith({ scopes: ['read', 'write'] });
      try {
        for (const type of DB_TYPES) {
          const res = await app.inject({ method: 'POST', url: '/api/v1/plans/execute', payload: { plan: dbPlan(type) } });
          expect(res.statusCode).toBe(403);
          expect(res.json().message).toBe(`Node "Q" (${type}) needs the "host" scope`);
        }
        expect(runner.started).toHaveLength(0);
      } finally {
        await app.close();
      }
    });

    it('an admin runs with allowAppDatabase true; a host key runs with false', async () => {
      const admin = await appWith({ scopes: ['admin'] });
      const host = await appWith({ scopes: ['read', 'write', 'host'] });
      try {
        const a = await admin.inject({ method: 'POST', url: '/api/v1/plans/execute', payload: { plan: dbPlan('postgresql-request') } });
        expect(a.statusCode).toBe(202);
        const h = await host.inject({ method: 'POST', url: '/api/v1/plans/execute', payload: { plan: dbPlan('postgresql-request') } });
        expect(h.statusCode).toBe(202);
        expect(runner.started.map((s) => s.options.allowAppDatabase)).toEqual([true, false]);
      } finally {
        await admin.close();
        await host.close();
      }
    });
  });

  describe('POST /test/node', () => {
    it('a read,write key gets 403 for each DB sampler type; the node does not run', async () => {
      const app = await appWith({ scopes: ['read', 'write'] });
      try {
        for (const type of DB_TYPES) {
          const res = await app.inject({ method: 'POST', url: '/api/v1/test/node', payload: { nodeType: type, config: { name: 'Q' } } });
          expect(res.statusCode).toBe(403);
          expect(res.json().message).toBe(`Node "Q" (${type}) needs the "host" scope`);
        }
        expect(nodeTests.calls).toHaveLength(0);
      } finally {
        await app.close();
      }
    });

    it('passes allowAppDatabase: true for an admin and false for a host key', async () => {
      const admin = await appWith({ scopes: ['admin'] });
      const host = await appWith({ scopes: ['host'] });
      try {
        expect((await admin.inject({ method: 'POST', url: '/api/v1/test/node', payload: { nodeType: 'jdbc-request', config: {} } })).statusCode).toBe(200);
        expect((await host.inject({ method: 'POST', url: '/api/v1/test/node', payload: { nodeType: 'jdbc-request', config: {} } })).statusCode).toBe(200);
        expect(nodeTests.calls.map((c) => c[4]?.allowAppDatabase)).toEqual([true, false]);
      } finally {
        await admin.close();
        await host.close();
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Plan routes: A-4, A-8, A-9, D-12
// ---------------------------------------------------------------------------
describe('plan routes', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await appWith({ email: 'alice@test', scopes: ['read', 'write', 'delete'] });
  });
  afterAll(() => app.close());

  const create = async (text: string) => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/plans', payload: { hoconContent: text } });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  };

  it('A-4: GET /plans/:id returns author, environments and connections', async () => {
    const id = await create(planText('Full', `author = "ann"
      environments { staging { variables { base = "http://staging" } } }
      connections { main { type = "postgresql", host = "db.test" } }`));
    const got = (await app.inject({ method: 'GET', url: `/api/v1/plans/${id}` })).json();
    expect(got.author).toBe('ann');
    expect(got.environments).toEqual({ staging: { variables: { base: 'http://staging' } } });
    expect(got.connections.main).toMatchObject({ type: 'postgresql', host: 'db.test' });
    expect(got).toMatchObject({ id, name: 'Full', version: 1 });
  });

  describe('A-8: PUT with expectedVersion', () => {
    it('a stale expectedVersion gets 409 with currentVersion, and the plan is unchanged', async () => {
      const id = await create(planText('V1'));
      const first = await app.inject({ method: 'PUT', url: `/api/v1/plans/${id}`, payload: { hoconContent: planText('V2'), expectedVersion: 1 } });
      expect(first.statusCode).toBe(200);
      expect(first.json().version).toBe(2);

      const stale = await app.inject({ method: 'PUT', url: `/api/v1/plans/${id}`, payload: { hoconContent: planText('Lost'), expectedVersion: 1 } });
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: 'The plan changed since you loaded it (now version 2)',
        currentVersion: 2,
      });
      const got = (await app.inject({ method: 'GET', url: `/api/v1/plans/${id}` })).json();
      expect(got).toMatchObject({ name: 'V2', version: 2 });
      expect(fake.versions.has(`${id}|3`)).toBe(false);
    });

    it('a metadata-only PUT with a stale version is refused too; without expectedVersion the last write wins', async () => {
      const id = await create(planText('Meta'));
      await app.inject({ method: 'PUT', url: `/api/v1/plans/${id}`, payload: { hoconContent: planText('Meta2') } });
      const stale = await app.inject({ method: 'PUT', url: `/api/v1/plans/${id}`, payload: { name: 'Renamed', expectedVersion: 1 } });
      expect(stale.statusCode).toBe(409);
      expect(fake.plans.get(id).name).toBe('Meta2');
      const free = await app.inject({ method: 'PUT', url: `/api/v1/plans/${id}`, payload: { name: 'Renamed' } });
      expect(free.statusCode).toBe(200);
    });

    it('expectedVersion that is not a positive integer gets 400', async () => {
      const id = await create(planText('Bad'));
      for (const expectedVersion of ['1', 0, 1.5, -2]) {
        const res = await app.inject({ method: 'PUT', url: `/api/v1/plans/${id}`, payload: { name: 'x', expectedVersion } });
        expect(res.statusCode).toBe(400);
        expect(res.json().message).toBe('expectedVersion must be a positive integer');
      }
    });
  });

  it('A-9: import with save: false returns the parsed plan and stores nothing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/plans/import',
      payload: { hoconContent: planText('Preview'), save: false, nameOverride: 'Renamed', tags: ['a'] },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ name: 'Renamed', nodeCount: 1 });
    expect(body.plan).toMatchObject({ name: 'Renamed', tags: ['a'] });
    expect(body.plan.nodes[0].children[0].name).toBe('hit');
    expect(body.id).toBeUndefined();
    expect(fake.plans.size).toBe(0);
  });

  it('D-12: a JSON plan nested deeper than 1000 levels gets 400', async () => {
    let node: any = http('leaf');
    for (let i = 0; i < 700; i++) node = { type: 'simple-controller', name: `c${i}`, children: [node] };
    const res = await app.inject({ method: 'POST', url: '/api/v1/plans/execute', payload: { plan: tgPlan([node]) } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('Plan is nested too deeply');
    expect(runner.started).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// C-7: cancel force and the teardown reply
// ---------------------------------------------------------------------------
describe('C-7: POST /executions/:id/cancel', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await appWith({ scopes: ['read', 'write'] });
  });
  afterAll(() => app.close());
  beforeEach(() => {
    runner.statuses.set('exec-c', { status: 'running' });
  });

  const cancel = (payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: '/api/v1/executions/exec-c/cancel', headers, ...(payload === undefined ? {} : { payload: payload as any }) });

  it('Content-Type: application/json with no body is a plain cancel, not 400', async () => {
    const res = await cancel(undefined, { 'content-type': 'application/json' });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ executionId: 'exec-c', status: 'cancelling' });
    expect(runner.cancels).toEqual([{ id: 'exec-c', options: { force: false } }]);
  });

  it('100 repeated cancels never pass force, so the teardown keeps running', async () => {
    runner.cancelResult = 'teardown';
    for (let i = 0; i < 100; i++) {
      const res = await cancel();
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({
        executionId: 'exec-c',
        status: 'teardown',
        message: 'Teardown is running; send {"force": true} to stop it',
      });
    }
    expect(runner.cancels).toHaveLength(100);
    expect(runner.cancels.every((c) => c.options.force === false)).toBe(true);
  });

  it('{"force": true} is passed to the runner; a non-boolean force gets 400', async () => {
    expect((await cancel({ force: true })).statusCode).toBe(202);
    expect(runner.cancels[0].options).toEqual({ force: true });
    const bad = await cancel({ force: 'yes' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().message).toBe('force must be true or false');
    expect(runner.cancels).toHaveLength(1);
  });

  it('a run that ended between the status check and the cancel gets 409', async () => {
    runner.cancelResult = false;
    expect((await cancel()).statusCode).toBe(409);
  });
});

// ---------------------------------------------------------------------------
// C-4: backpressure and keepalive of the event streams
// ---------------------------------------------------------------------------
describe('C-4: WebSocket helpers', () => {
  const fakeSocket = (bufferedAmount = 0) =>
    Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount,
      send: vi.fn(),
      close: vi.fn(),
      ping: vi.fn(),
      terminate: vi.fn(),
    }) as any;

  it('sendJson closes a consumer more than 8 MiB behind with 1013 and sends nothing', () => {
    const slow = fakeSocket(DEFAULT_MAX_BUFFERED + 1);
    expect(sendJson(slow, { type: 'x' })).toBe(false);
    expect(slow.close).toHaveBeenCalledWith(1013, 'Client too slow');
    expect(slow.send).not.toHaveBeenCalled();

    const ok = fakeSocket(DEFAULT_MAX_BUFFERED);
    expect(sendJson(ok, { type: 'x' })).toBe(true);
    expect(ok.send).toHaveBeenCalledWith('{"type":"x"}');
    expect(ok.close).not.toHaveBeenCalled();
  });

  it('keepAlive pings, and terminates a peer that did not answer the last ping', () => {
    vi.useFakeTimers();
    try {
      const answering = fakeSocket();
      const silent = fakeSocket();
      keepAlive(answering, 1000);
      keepAlive(silent, 1000);
      for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(1000);
        answering.emit('pong');
      }
      expect(answering.ping).toHaveBeenCalledTimes(3);
      expect(answering.terminate).not.toHaveBeenCalled();
      expect(silent.ping).toHaveBeenCalledTimes(1);
      expect(silent.terminate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the run stream sends execution:completed, then closes with 1000', async () => {
    const app = await appWith({ scopes: ['read'] }, { listen: true });
    try {
      runner.statuses.set('exec-s', { status: 'running' });
      const { port } = app.server.address() as { port: number };
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/executions/exec-s/stream`);
      const messages: string[] = [];
      ws.on('message', (data) => messages.push(String(data)));
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
      runner.listeners.get('exec-s')!({ type: 'execution:completed', executionId: 'exec-s' });
      expect(await closed).toBe(1000);
      expect(messages.map((m) => JSON.parse(m).type)).toEqual(['execution:completed']);
      // The listener was removed when the socket closed.
      await vi.waitFor(() => expect(runner.listeners.has('exec-s')).toBe(false));
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// C-8 / D-1: counting rule; D-2 Markdown metrics; D-5 XML-safe JUnit
// ---------------------------------------------------------------------------
describe('C-8/D-1: counting rule', () => {
  // Two samples, one transaction parent (generateParentSample = false), one skipped step and
  // the synthetic run step of a cancelled run.
  const cancelledSteps = () => [
    step({ id: 'a', name: 'a', status: 'passed', duration: 10, metrics: { responseTime: 10 } }),
    step({ id: 'b', name: 'b', status: 'failed', duration: 30, metrics: { responseTime: 30 }, error: { message: 'boom' } }),
    step({ id: 'tx', name: 'TX', type: 'transaction-controller', status: 'failed', duration: 40, transactionParent: true }),
    step({ id: 'c', name: 'c', status: 'skipped' }),
    step({ id: 'run', name: 'Run', type: 'run', status: 'error', error: { message: 'Run cancelled' } }),
  ];

  it('countSteps counts samples only; skipped and transactions are separate', () => {
    expect(countSteps(cancelledSteps())).toEqual({ totalTests: 2, passed: 1, failed: 1, errors: 0, skipped: 1, transactions: 1 });
  });

  it('the report summary follows the rule and adds a transactions block; status stays aborted', () => {
    const report = buildExecutionReport('e1', 'p', cancelledSteps(), { startTime: t0, endTime: new Date(t0.getTime() + 1000), status: 'aborted' });
    expect(report.status).toBe('aborted');
    expect(report.summary).toMatchObject({ totalTests: 2, passed: 1, failed: 1, errors: 0, skipped: 1, errorRate: 0.5 });
    expect(report.summary.transactions).toEqual({ total: 1, failed: 1, meanResponseTime: 40, p90ResponseTime: 40 });
  });

  it('a failed synthetic run step alone makes the derived status failed', () => {
    const report = buildExecutionReport('e2', 'p', [step({ id: 'run', type: 'run', status: 'error' })], { startTime: t0, endTime: t0 });
    expect(report.summary.totalTests).toBe(0);
    expect(report.status).toBe('failed');
  });

  it('JUnit leaves out the transaction parent and keeps the synthetic run testcase', () => {
    const report = buildExecutionReport('e3', 'p', cancelledSteps(), { startTime: t0, endTime: t0, status: 'aborted' });
    const xml = new JUnitReporter().generate(report);
    expect(xml).not.toContain('name="TX"');
    expect(xml).toContain('name="Run"');
    // samples (2) + skipped (1) + the run testcase (1)
    expect(xml).toMatch(/<testsuites [^>]*tests="4" failures="1" errors="1"/);
  });

  it('the list and the summary of a recorded run give the same totals', async () => {
    const app = await appWith({ scopes: ['read'] });
    try {
      recordPlanRun('exec-r7-count', {
        planName: 'Count', planId: 'plan-r7-count', steps: cancelledSteps(), startTime: t0, endTime: t0, environment: 'default', status: 'aborted',
      });
      const summary = (await app.inject({ method: 'GET', url: '/api/v1/reports/executions/exec-r7-count/summary' })).json();
      const list = (await app.inject({ method: 'GET', url: '/api/v1/reports/executions?planId=plan-r7-count' })).json();
      const expected = { totalTests: 2, passed: 1, failed: 1, errors: 0, skipped: 1, transactions: 1 };
      expect(summary).toMatchObject({ ...expected, status: 'aborted' });
      expect(list.executions[0]).toMatchObject(expected);
    } finally {
      await app.close();
    }
  });

  it('D-2: Markdown shows 0 ms values, min/max/P90, and the transactions table', () => {
    const report = buildExecutionReport('e4', 'p', [
      step({ id: 'a', status: 'passed', metrics: { responseTime: 0 } }),
      step({ id: 'b', status: 'passed', metrics: { responseTime: 0 } }),
      step({ id: 'tx', type: 'transaction-controller', status: 'passed', duration: 0, transactionParent: true }),
    ], { startTime: t0, endTime: new Date(t0.getTime() + 1000) });
    const md = new ReportGenerator().generate(report, 'markdown');
    expect(md).toContain('## Performance Metrics');
    for (const label of ['Avg', 'Min', 'Max', 'P50', 'P90', 'P95', 'P99']) {
      expect(md).toContain(`| ${label} Response Time | 0.00ms |`);
    }
    expect(md).toContain('| Error Rate | 0.00% |');
    expect(md).toContain('## Transactions');
    expect(md).toContain('| Total | 1 |');
  });

  it('D-5: JUnit with U+FFFE, U+FFFF, control characters and lone surrogates is well-formed XML', () => {
    const bad = 'n￾a￿m\u0001e\uD800x\uDC00y';
    const report = buildExecutionReport('e5', 'p', [
      step({ id: 'a', name: bad, status: 'failed', error: { message: bad }, output: bad }),
    ], { startTime: t0, endTime: t0 });
    const xml = new JUnitReporter().generate(report);
    expect(XMLValidator.validate(xml)).toBe(true);
    expect(xml).not.toMatch(/[￾￿\u0001]/);
    expect(xml).not.toMatch(/[\uD800-\uDFFF]/);
    expect(sanitizeXmlText(bad)).toBe('n�a�m�e�x�y');
    // A valid surrogate pair (an emoji) is kept.
    expect(sanitizeXmlText('ok \u{1F600}')).toBe('ok \u{1F600}');
  });
});

// ---------------------------------------------------------------------------
// A-17, A-18/D-3: the execution list
// ---------------------------------------------------------------------------
describe('GET /reports/executions', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await appWith({ scopes: ['read'] });
    const runs: Array<[string, 'success' | 'failed' | 'aborted', string]> = [
      ['exec-r7-l1', 'success', '2026-04-01T08:00:00Z'],
      ['exec-r7-l2', 'success', '2026-04-01T20:00:00Z'],
      ['exec-r7-l3', 'failed', '2026-04-02T10:00:00Z'],
      ['exec-r7-l4', 'aborted', '2026-04-03T10:00:00Z'],
    ];
    for (const [id, status, start] of runs) {
      recordPlanRun(id, {
        planName: 'List', planId: 'plan-r7-list', steps: [step({ id: 'a' })], startTime: new Date(start), endTime: new Date(start), environment: 'default', status,
      });
    }
  });
  afterAll(() => app.close());
  const list = (query: string) => app.inject({ method: 'GET', url: `/api/v1/reports/executions?planId=plan-r7-list&${query}` });

  it('A-17: counts cover every page of the filtered set', async () => {
    const body = (await list('pageSize=1')).json();
    expect(body.executions).toHaveLength(1);
    expect(body.counts).toEqual({ success: 2, failed: 1, aborted: 1, error: 0, empty: 0, running: 0 });
    expect((await list('status=aborted')).json().counts).toEqual({ success: 0, failed: 0, aborted: 1, error: 0, empty: 0, running: 0 });
  });

  it('D-3: invalid query values get 400 with the field name', async () => {
    const cases: Array<[string, string]> = [
      ['page=0', 'page'],
      ['page=abc', 'page'],
      ['pageSize=1000', 'pageSize'],
      ['pageSize=-1', 'pageSize'],
      ['status=bogus', 'status'],
      ['dateFrom=yesterday', 'dateFrom'],
      ['dateTo=2026-13-45', 'dateTo'],
      ['dateFrom=2026-04-03&dateTo=2026-04-01', 'dateFrom'],
    ];
    for (const [query, field] of cases) {
      const res = await list(query);
      expect(res.statusCode, query).toBe(400);
      expect(res.json()).toMatchObject({ statusCode: 400, error: 'Bad Request' });
      expect(res.json().message.startsWith(`${field}: `), query).toBe(true);
    }
  });

  it('A-18: a date-only dateTo includes the whole day', async () => {
    const body = (await list('dateFrom=2026-04-01&dateTo=2026-04-01')).json();
    expect(body.executions.map((e: any) => e.id).sort()).toEqual(['exec-r7-l1', 'exec-r7-l2']);
    expect(body.total).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// D-4: unknown report formats
// ---------------------------------------------------------------------------
describe('D-4: report formats', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await appWith({ scopes: ['read'] });
    recordPlanRun('exec-r7-fmt', { planName: 'F', steps: [step({ id: 'a' })], startTime: t0, endTime: t0, environment: 'default', status: 'success' });
  });
  afterAll(() => app.close());

  it('isReportFormat accepts the five formats only', () => {
    expect(['json', 'junit', 'html', 'markdown', 'csv'].every(isReportFormat)).toBe(true);
    for (const value of ['toString', 'constructor', '__proto__', 'pdf', '', undefined, ['json']]) expect(isReportFormat(value)).toBe(false);
  });

  it('"toString" gets 400 on every report route', async () => {
    runner.reports.set('exec-r7-fmt', 'report');
    const message = 'Unknown format "toString"; use one of json, junit, html, markdown, csv';
    const responses = [
      await app.inject({ method: 'GET', url: '/api/v1/executions/exec-r7-fmt/report?format=toString' }),
      await app.inject({ method: 'GET', url: '/api/v1/reports/executions/exec-r7-fmt/report?format=toString' }),
      await app.inject({ method: 'POST', url: '/api/v1/reports/executions/exec-r7-fmt/reports', payload: { formats: ['json', 'toString'] } }),
    ];
    for (const res of responses) {
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ statusCode: 400, error: 'Bad Request', message });
    }
    const notArray = await app.inject({ method: 'POST', url: '/api/v1/reports/executions/exec-r7-fmt/reports', payload: { formats: 'json' } });
    expect(notArray.statusCode).toBe(400);
    expect(notArray.json().message).toBe('formats must be a non-empty array');
  });
});

// ---------------------------------------------------------------------------
// D-13: the OpenAPI document lists every route
// ---------------------------------------------------------------------------
describe('D-13: OpenAPI coverage', () => {
  it('openapi.json lists the plan, run, report and node-test routes', async () => {
    const app = Fastify();
    try {
      collectRoutes(app);
      await app.register(hoconRoutes, { prefix: '/api/v1' });
      await app.register(testingRoutes, { prefix: '/api/v1' });
      await app.register(reportingRoutes, { prefix: '/api/v1/reports' });
      await app.register(docsRoutes, { prefix: '/api/v1/docs' });
      await app.ready();
      const spec = (await app.inject({ method: 'GET', url: '/api/v1/docs/openapi.json' })).json();
      const ops = Object.entries(spec.paths as Record<string, Record<string, any>>).flatMap(([path, item]) =>
        Object.keys(item).filter((k) => k !== 'servers').map((verb) => `${verb.toUpperCase()} ${path}`)
      );
      for (const op of [
        'GET /plans', 'POST /plans/import', 'PUT /plans/{id}', 'POST /plans/execute',
        'POST /executions/{executionId}/cancel', 'GET /executions/{executionId}/stream',
        'GET /reports/executions', 'POST /test/node', 'GET /docs/openapi.json',
      ]) {
        expect(ops, op).toContain(op);
      }
      const cancel = spec.paths['/executions/{executionId}/cancel'].post;
      expect(cancel).toMatchObject({ tags: ['Executions'], 'x-generated': true });
      expect(cancel.parameters).toEqual([{ name: 'executionId', in: 'path', required: true, schema: { type: 'string' } }]);
      // Hand-written entries are kept.
      expect(spec.paths['/health']).toBeDefined();
      expect(ops.some((op) => op.startsWith('HEAD '))).toBe(false);
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------
// D-14: one flat error shape
// ---------------------------------------------------------------------------
describe('D-14: flat error shape', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify();
    // As in main.ts: the handler first, the routes in a sibling plugin.
    await app.register(errorHandlerPlugin);
    await app.register(async (routes) => {
      routes.post('/echo', async (request) => request.body);
      routes.get('/boom', async () => {
        throw new Error('connect ECONNREFUSED db.internal:5433 password=hunter2');
      });
    }, { prefix: '/api/v1' });
    await app.ready();
  });
  afterAll(() => app.close());

  it('invalid JSON is a flat 400', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/echo', headers: { 'content-type': 'application/json' }, payload: '{"a": ' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ statusCode: 400, error: 'Bad Request', message: 'Unexpected end of JSON input', code: 'BAD_REQUEST' });
  });

  it('an unsupported content type is a flat 415', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/echo', headers: { 'content-type': 'application/x-unknown' }, payload: 'x' });
    expect(res.statusCode).toBe(415);
    expect(res.json()).toMatchObject({ statusCode: 415, error: 'Unsupported Media Type', code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE' });
  });

  it('a thrown error is a flat 500 that hides the raw message', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/boom' });
    expect(res.statusCode).toBe(500);
    const body = res.json();
    expect(body).toMatchObject({ statusCode: 500, error: 'Internal Server Error', code: 'INTERNAL_ERROR' });
    expect(body.message).toMatch(/^An unexpected error occurred \(request .+\)$/);
    expect(res.body).not.toContain('hunter2');
    expect(res.body).not.toContain('ECONNREFUSED');
  });

  it('an unknown route is a flat 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ statusCode: 404, error: 'Not Found', message: 'Route GET:/api/v1/nope not found', code: 'NOT_FOUND' });
  });
});

// ---------------------------------------------------------------------------
// D-15: the dev-mode user
// ---------------------------------------------------------------------------
describe('D-15: dev mode (AUTH_SKIP_IN_DEV)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify();
    await app.register(authPlugin);
    await app.register(authRoutes, { prefix: '/api/v1/auth' });
    await app.ready();
  });
  afterAll(() => app.close());

  it('the dev user id is a UUID', () => {
    expect(DEV_USER_ID).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('GET /auth/api-keys returns 200 with an empty list', async () => {
    config.auth.skipInDevelopment = true;
    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/api-keys' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ apiKeys: [] });
  });

  it('POST /auth/api-keys returns 400: dev mode has no real user', async () => {
    config.auth.skipInDevelopment = true;
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/api-keys', payload: { name: 'k' } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ statusCode: 400, error: 'Bad Request', message: 'API keys need a real user; dev mode has none' });
  });
});
