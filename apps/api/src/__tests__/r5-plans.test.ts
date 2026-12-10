/**
 * Round 5 fixes in the validator, plan storage and plan routes:
 * A-7(a) array plan variables survive re-serialization, A-7(b) PUT description "" clears it,
 * B-10 validate warnings (HTTP defaults per scope, missing required fields, nested thread group,
 * unknown JDBC pool), B-11 alias node types, B-15 malformed plan ids are 404, C-5 concurrent PUTs
 * are serialized by a row lock, C-8(c) unknown shell-command keys, updatedBy is the caller,
 * and the host check in POST /plans/execute.
 * The database is an in-memory fake that understands the statements storage.ts sends. Its
 * transactions honour SELECT ... FOR UPDATE with a per-row lock, and every statement yields to
 * the event loop so concurrent requests interleave.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const fake = vi.hoisted(() => {
  const plans = new Map<string, any>();
  const versions = new Map<string, any>(); // key: planId|version
  const locks = new Map<string, Promise<void>>();
  const state = { abortLocks: 0, lockQueries: 0 };
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const checkId = (id: unknown) => {
    if (!uuid.test(String(id))) {
      throw Object.assign(new Error(`invalid input syntax for type uuid: "${id}"`), { code: '22P02' });
    }
  };
  const run = async (sql: string, p: any[] = []) => {
    await tick();
    const q = sql.replace(/\s+/g, ' ').trim();
    if (q.startsWith('INSERT INTO test_plans_hocon')) {
      plans.set(p[0], { id: p[0], name: p[1], description: p[2], hocon_content: p[3], version: p[4], tags: p[5], created_by: p[6], created_at: p[7], updated_at: p[8] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('INSERT INTO test_plan_versions')) {
      const key = `${p[0]}|${p[1]}`;
      if (versions.has(key)) {
        if (q.includes('DO NOTHING')) return { rows: [], rowCount: 0 };
        if (!q.includes('ON CONFLICT')) {
          throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
        }
      }
      versions.set(key, { plan_id: p[0], version: p[1], hocon_content: p[2], updated_by: p[3], updated_at: p[4] });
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
    if (q.startsWith('DELETE FROM test_plans_hocon')) {
      checkId(p[0]);
      return { rows: [], rowCount: plans.delete(p[0]) ? 1 : 0 };
    }
    if (q.includes('FROM test_plan_versions')) {
      checkId(p[0]);
      const rows = [...versions.values()].filter((v) => v.plan_id === p[0]).sort((a, b) => b.version - a.version);
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 }; // schema setup of other modules
  };
  const transaction = async (fn: (client: any) => Promise<unknown>) => {
    let release: (() => void) | undefined;
    const client = {
      query: async (sql: string, p: any[] = []) => {
        if (/FOR UPDATE/.test(sql)) {
          state.lockQueries++;
          while (locks.has(p[0])) await locks.get(p[0]);
          if (state.abortLocks > 0) {
            state.abortLocks--;
            throw Object.assign(new Error('could not serialize access due to concurrent update'), { code: '40001' });
          }
          let done!: () => void;
          locks.set(p[0], new Promise<void>((resolve) => (done = resolve)));
          release = () => {
            locks.delete(p[0]);
            done();
          };
        }
        return run(sql, p);
      },
    };
    try {
      return await fn(client);
    } finally {
      release?.();
    }
  };
  return { plans, versions, state, db: { query: vi.fn(run), transaction: vi.fn(transaction) } };
});

vi.mock('../modules/database/yugabyte-client.js', () => ({ db: fake.db }));
vi.mock('../modules/audit/audit.service.js', () => ({ auditLog: { log: async () => {} } }));

const runner = vi.hoisted(() => ({ started: [] as Array<{ id: string; plan: any }> }));
vi.mock('../modules/hocon/plan-runner.js', () => ({
  startPlanRun: (id: string, plan: any) => {
    runner.started.push({ id, plan });
  },
  subscribeToPlanRun: () => undefined,
  getPlanRunReport: () => undefined,
  cancelPlanRun: () => undefined,
  listPlanRuns: () => [],
  getPlanRunStatus: () => undefined,
  runningPlanCount: () => 0,
  MAX_CONCURRENT_RUNS: 20,
}));

const { hoconRoutes } = await import('../modules/hocon/routes.js');
const { parseHocon, serializeToHocon, validateTestPlan } = await import('../modules/hocon/parser.js');
const { EXECUTABLE_NODE_TYPES } = await import('../modules/testing/executor.js');
const { config } = await import('../config/index.js');
const { default: authPlugin } = await import('../modules/auth/auth.plugin.js');

const planText = (name: string, url = 'http://127.0.0.1:1/x', extra = '') => `testcraft { plan { name = "${name}"
  ${extra}
  nodes = [ { type = "thread-group", name = "U", config { threads = 1, loops = 1 }
    children = [ { type = "http-request", name = "hit", config { method = "GET", url = "${url}" } } ] } ] } }`;

const shellPlan = `testcraft { plan { name = "Shell"
  nodes = [ { type = "thread-group", name = "U", config { threads = 1, loops = 1 }
    children = [ { type = "shell-command", name = "List", config { command = "ls" } } ] } ] } }`;

/** The plan routes with a fixed caller (user and scopes), as the auth plugin would set them. */
async function appWith(caller: { email?: string; scopes: string[] }): Promise<FastifyInstance> {
  const app = Fastify();
  app.addHook('onRequest', async (request) => {
    if (caller.email) request.user = { id: 'u1', email: caller.email, name: 'U', role: 'user', createdAt: new Date() };
    request.scopes = caller.scopes;
  });
  await app.register(hoconRoutes, { prefix: '/api/v1' });
  await app.ready();
  return app;
}

const warningsOf = (nodes: unknown[]) => validateTestPlan({ name: 'p', version: '1.0', nodes }).warnings;
const tg = (children: unknown[], extra: Record<string, unknown> = {}) => ({ type: 'thread-group', name: 'TG', config: { threads: 1 }, children, ...extra });

describe('r5 plans', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await appWith({ email: 'alice@test', scopes: ['read', 'write', 'delete'] });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    fake.plans.clear();
    fake.versions.clear();
    fake.state.abortLocks = 0;
    fake.state.lockQueries = 0;
    runner.started.length = 0;
  });

  const create = async (text: string) => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/plans', payload: { hoconContent: text } });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  };
  const exported = async (id: string) =>
    parseHocon((await app.inject({ method: 'GET', url: `/api/v1/plans/${id}/export?format=hocon` })).body).testcraft.plan;

  describe('A-7(a): array plan variables', () => {
    it('the serializer writes an array variable as an array', () => {
      const text = serializeToHocon({ name: 'p', variables: { arr: [1, 'two', 3.5], names: ['a', 'b'] }, nodes: [] });
      expect(parseHocon(text).testcraft.plan.variables).toEqual({ arr: [1, 'two', 3.5], names: ['a', 'b'] });
    });

    it('import with nameOverride keeps an array variable', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/plans/import',
        payload: { hoconContent: planText('Arr', undefined, 'variables { arr = [1, "two", 3.5] }'), nameOverride: 'Renamed' },
      });
      expect(res.statusCode).toBe(201);
      const plan = await exported(res.json().id);
      expect(plan.name).toBe('Renamed');
      expect(plan.variables.arr).toEqual([1, 'two', 3.5]);
    });
  });

  describe('A-7(b): PUT description ""', () => {
    it('clears the description in the content and the metadata', async () => {
      const id = await create(planText('Desc', undefined, 'description = "original desc"'));
      const res = await app.inject({ method: 'PUT', url: `/api/v1/plans/${id}`, payload: { description: '' } });
      expect(res.statusCode).toBe(200);
      expect((await exported(id)).description).toBeUndefined();
      const got = (await app.inject({ method: 'GET', url: `/api/v1/plans/${id}` })).json();
      expect(got.description ?? '').toBe('');
    });

    it('with new content, "" also clears a description in that content', async () => {
      const id = await create(planText('Desc2'));
      await app.inject({
        method: 'PUT',
        url: `/api/v1/plans/${id}`,
        payload: { hoconContent: planText('Desc2', undefined, 'description = "in content"'), description: '' },
      });
      expect((await exported(id)).description).toBeUndefined();
    });
  });

  describe('B-15: a malformed plan id is 404', () => {
    it.each([
      ['GET', '/api/v1/plans/not-a-uuid'],
      ['DELETE', '/api/v1/plans/not-a-uuid'],
      ['GET', '/api/v1/plans/not-a-uuid/history'],
      ['GET', '/api/v1/plans/not-a-uuid/export'],
      ['PUT', '/api/v1/plans/not-a-uuid'],
    ])('%s %s', async (method, url) => {
      const res = await app.inject({ method: method as any, url, payload: method === 'PUT' ? { name: 'x' } : undefined });
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain('22P02');
    });

    it('execute and validate with a malformed planId are 404', async () => {
      for (const url of ['/api/v1/plans/execute', '/api/v1/plans/validate']) {
        const res = await app.inject({ method: 'POST', url, payload: { planId: 'p1' } });
        expect(res.statusCode).toBe(404);
      }
    });
  });

  describe('C-5: concurrent PUTs', () => {
    it('five concurrent content PUTs give five versions, each with its own content', async () => {
      const id = await create(planText('Race', 'http://127.0.0.1:1/v1'));
      const letters = ['A', 'B', 'C', 'D', 'E'];
      const results = await Promise.all(
        letters.map((l) => app.inject({ method: 'PUT', url: `/api/v1/plans/${id}`, payload: { hoconContent: planText('Race', `http://127.0.0.1:1/v${l}`) } }))
      );
      expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
      expect(results.map((r) => r.json().version).sort()).toEqual([2, 3, 4, 5, 6]);
      expect(fake.plans.get(id).version).toBe(6);

      const history = (await app.inject({ method: 'GET', url: `/api/v1/plans/${id}/history` })).json().versions;
      expect(history.map((v: any) => v.version)).toEqual([6, 5, 4, 3, 2, 1]);
      const urls = history.map((v: any) => /\/v(\w)"/.exec(v.hoconContent)?.[1]);
      expect(new Set(urls.slice(0, 5))).toEqual(new Set(letters));
      expect(history[0].hoconContent).toBe(fake.plans.get(id).hocon_content);
    });

    it('concurrent metadata-only PUTs keep both changes', async () => {
      const id = await create(planText('Meta'));
      const [a, b] = await Promise.all([
        app.inject({ method: 'PUT', url: `/api/v1/plans/${id}`, payload: { name: 'Renamed' } }),
        app.inject({ method: 'PUT', url: `/api/v1/plans/${id}`, payload: { tags: ['t9'] } }),
      ]);
      expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
      const plan = await exported(id);
      expect(plan.name).toBe('Renamed');
      expect(plan.tags).toEqual(['t9']);
      expect(fake.plans.get(id)).toMatchObject({ name: 'Renamed', tags: ['t9'], version: 1 });
    });

    it('an update aborted with 40001 is retried', async () => {
      const id = await create(planText('Retry'));
      fake.state.abortLocks = 2;
      const res = await app.inject({ method: 'PUT', url: `/api/v1/plans/${id}`, payload: { hoconContent: planText('Retry', 'http://127.0.0.1:1/new') } });
      expect(res.statusCode).toBe(200);
      expect(res.json().version).toBe(2);
      expect(fake.state.lockQueries).toBe(3);
    });
  });

  describe('updatedBy is the caller', () => {
    it('history names the email of the user who saved each version', async () => {
      const id = await create(planText('Who'));
      await app.inject({ method: 'PUT', url: `/api/v1/plans/${id}`, payload: { hoconContent: planText('Who', 'http://127.0.0.1:1/2') } });
      const history = (await app.inject({ method: 'GET', url: `/api/v1/plans/${id}/history` })).json().versions;
      expect(history.map((v: any) => v.updatedBy)).toEqual(['alice@test', 'alice@test']);
    });
  });

  describe('host check in POST /plans/execute', () => {
    it('a caller without the host scope gets 403 for an inline plan and a stored plan', async () => {
      const inline = await app.inject({ method: 'POST', url: '/api/v1/plans/execute', payload: { hoconContent: shellPlan } });
      expect(inline.statusCode).toBe(403);
      expect(inline.json()).toEqual({ error: 'Forbidden', message: 'Node "List" (shell-command) needs the "host" scope' });

      const id = await create(shellPlan);
      const stored = await app.inject({ method: 'POST', url: '/api/v1/plans/execute', payload: { planId: id } });
      expect(stored.statusCode).toBe(403);
      expect(runner.started).toHaveLength(0);
    });

    it('a plan without host nodes runs without the host scope', async () => {
      const res = await app.inject({ method: 'POST', url: '/api/v1/plans/execute', payload: { hoconContent: planText('Http') } });
      expect(res.statusCode).toBe(202);
      expect(runner.started).toHaveLength(1);
    });

    it('with auth skipped in development every scope is granted, so the plan runs', async () => {
      const saved = config.auth.skipInDevelopment;
      config.auth.skipInDevelopment = true;
      const dev = Fastify();
      try {
        await dev.register(authPlugin);
        await dev.register(hoconRoutes, { prefix: '/api/v1' });
        await dev.ready();
        const res = await dev.inject({ method: 'POST', url: '/api/v1/plans/execute', payload: { hoconContent: shellPlan } });
        expect(res.statusCode).toBe(202);
        expect(runner.started).toHaveLength(1);
      } finally {
        config.auth.skipInDevelopment = saved;
        await dev.close();
      }
    });
  });
});

describe('r5 validator', () => {
  const http = (name = 'hit', config: Record<string, unknown> = { path: '/x' }) => ({ type: 'http-request', name, config });
  const defaults = (extra: Record<string, unknown> = {}) => ({ type: 'http-request-defaults', name: 'D', config: { serverName: 'example.test' }, ...extra });
  const noUrl = (ws: string[]) => ws.filter((w) => w.includes('has no url or server name'));

  describe('B-10: HTTP defaults per scope', () => {
    it('defaults in another thread group do not cover a request', () => {
      expect(noUrl(warningsOf([tg([defaults(), http('a')]), tg([http('b')])]))).toEqual([
        'HTTP request "b" has no url or server name; the step will fail',
      ]);
    });

    it('disabled defaults do not count', () => {
      expect(noUrl(warningsOf([tg([defaults({ enabled: false }), http('a')])]))).toHaveLength(1);
    });

    it('defaults at the top level or in an enclosing controller cover nested requests', () => {
      expect(noUrl(warningsOf([defaults(), tg([{ type: 'loop-controller', name: 'L', children: [http('a')] }])]))).toEqual([]);
      expect(noUrl(warningsOf([tg([defaults(), { type: 'simple-controller', name: 'S', children: [http('a')] }])]))).toEqual([]);
    });

    it('defaults inside a sibling controller do not cover a request outside it', () => {
      expect(noUrl(warningsOf([tg([{ type: 'simple-controller', name: 'S', children: [defaults()] }, http('a')])]))).toHaveLength(1);
    });
  });

  describe('B-10: required fields and structure', () => {
    it('warns on missing command, imageName, endpoint and server', () => {
      const ws = warningsOf([
        tg([
          { type: 'shell-command', name: 'sh', config: {} },
          { type: 'docker-run', name: 'dk', config: { image: 'postgres' } },
          { type: 'graphql-request', name: 'gq', config: { query: '{ a }' } },
          { type: 'tcp-sampler', name: 'tcp', config: { port: 7 } },
        ]),
      ]);
      expect(ws).toEqual(expect.arrayContaining([
        'Shell command "sh" has no command; the step will fail',
        'Docker run "dk" has no imageName; the step will fail',
        'GraphQL request "gq" has no endpoint; the step will fail',
        'TCP sampler "tcp" has no server; the step will fail',
      ]));
    });

    it('no warning when the fields are set or the node is disabled', () => {
      expect(warningsOf([
        tg([
          { type: 'shell-command', name: 'sh', config: { command: 'ls' } },
          { type: 'docker-run', name: 'dk', config: { imageName: 'postgres' } },
          { type: 'graphql-request', name: 'gq', config: { endpoint: 'http://x/graphql' } },
          { type: 'tcp-sampler', name: 'tcp', config: { server: 'localhost', port: 7 } },
          { type: 'shell-command', name: 'off', enabled: false, config: {} },
        ]),
        tg([{ type: 'docker-run', name: 'dk2', config: {} }], { enabled: false }),
      ])).toEqual([]);
    });

    it('warns on a thread group below the top level', () => {
      expect(warningsOf([tg([tg([http('a', { url: 'http://x' })], { name: 'Inner' })])])).toEqual([
        'Thread group "Inner" is not at the top level of the plan; the run records it as a failure',
      ]);
    });

    it('warns on a jdbc-request whose connectionRef names no enabled jdbc-connection-config', () => {
      const jdbc = { type: 'jdbc-request', name: 'q', config: { connectionRef: 'pool', query: 'select 1' } };
      const pool = (extra: Record<string, unknown> = {}) => ({ type: 'jdbc-connection-config', name: 'C', config: { name: 'pool', url: 'jdbc:postgresql://h/db' }, ...extra });
      const msg = 'JDBC request "q": no enabled jdbc-connection-config is named "pool"; the step will fail';
      expect(warningsOf([tg([jdbc])])).toEqual([msg]);
      expect(warningsOf([tg([pool({ enabled: false }), jdbc])])).toEqual([msg]);
      expect(warningsOf([tg([jdbc]), tg([pool()])])).toEqual([]); // pools are bound plan-wide
      expect(warningsOf([tg([{ ...jdbc, config: { ...jdbc.config, host: 'db' } }])])).toEqual([]);
      expect(warningsOf([tg([{ type: 'context-setup', name: 'ctx', config: {} }, jdbc])])).toEqual([]);
    });
  });

  describe('B-11: alias node types', () => {
    it('yugabyte-request and database-request are accepted but not listed as node types', () => {
      const ws = warningsOf([tg([
        { type: 'yugabyte-request', name: 'y', config: { query: 'select 1' } },
        { type: 'database-request', name: 'd', config: { query: 'select 1' } },
      ])]);
      expect(ws.filter((w) => w.startsWith('Unknown node type'))).toEqual([]);
      const listed = (Object.values(EXECUTABLE_NODE_TYPES) as ReadonlyArray<readonly string[]>).flat();
      expect(listed).not.toContain('yugabyte-request');
      expect(listed).not.toContain('database-request');
    });
  });

  describe('C-8(c): unknown shell-command keys', () => {
    it('warns on a misspelled key and accepts the known ones', () => {
      expect(warningsOf([tg([{ type: 'shell-command', name: 'sh', config: { command: 'sh', args: ['-c', 'true'] } }])])).toEqual([
        'Shell command "sh": unknown config key "args" is ignored; known keys: command, arguments, environmentVariables, workingDirectory, timeout, checkReturnCode, expectedReturnCode',
      ]);
      expect(warningsOf([tg([{
        type: 'shell-command',
        name: 'sh',
        config: {
          command: 'sh', arguments: ['-c', 'true'], environmentVariables: {}, workingDirectory: '/tmp',
          timeout: 1000, checkReturnCode: true, expectedReturnCode: 0,
        },
      }])])).toEqual([]);
    });
  });
});
