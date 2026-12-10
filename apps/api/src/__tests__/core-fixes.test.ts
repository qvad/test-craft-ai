/**
 * Core fixes: plans never read the server environment, 4xx errors keep their status,
 * storage failures are 500, name/tags overrides are written into the HOCON text,
 * single-pass conditions, and log message masking.
 * The database is an in-memory fake that understands the statements storage.ts sends.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { Writable } from 'node:stream';
import { pino } from 'pino';

const fake = vi.hoisted(() => {
  const plans = new Map<string, any>();
  const versions = new Map<string, any>();
  const state = { failNext: false };
  const run = async (sql: string, p: any[] = []) => {
    if (state.failNext) {
      state.failNext = false;
      throw new Error('connection terminated unexpectedly');
    }
    const q = sql.replace(/\s+/g, ' ').trim();
    if (q.startsWith('INSERT INTO test_plans_hocon')) {
      plans.set(p[0], { id: p[0], name: p[1], description: p[2], hocon_content: p[3], version: p[4], tags: p[5], created_by: p[6], created_at: p[7], updated_at: p[8] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('INSERT INTO test_plan_versions')) {
      const key = `${p[0]}|${p[1]}`;
      if (versions.has(key) && q.includes('DO NOTHING')) return { rows: [], rowCount: 0 };
      versions.set(key, { plan_id: p[0], version: p[1], hocon_content: p[2], updated_by: p[3], updated_at: p[4] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('UPDATE test_plans_hocon')) {
      Object.assign(plans.get(p[0]), { name: p[1], description: p[2], hocon_content: p[3], version: p[4], tags: p[5], updated_at: p[6] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('SELECT version FROM test_plan_versions WHERE plan_id')) {
      const rows = [...versions.values()].filter((v) => v.plan_id === p[0]).sort((a, b) => b.version - a.version).slice(0, 1);
      return { rows, rowCount: rows.length };
    }
    if (q.startsWith('INSERT INTO api_keys')) {
      return { rows: [{ id: 'key-1' }], rowCount: 1 };
    }
    if (q.startsWith('SELECT * FROM test_plans_hocon WHERE id')) {
      const row = plans.get(p[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    throw new Error(`fake db: unexpected SQL ${q}`);
  };
  return {
    plans,
    versions,
    state,
    db: {
      query: vi.fn(run),
      transaction: vi.fn(async (fn: (client: any) => Promise<unknown>) => fn({ query: run })),
    },
  };
});

vi.mock('../modules/database/yugabyte-client.js', () => ({ db: fake.db }));

const { hoconRoutes } = await import('../modules/hocon/routes.js');
const { errorHandlerPlugin } = await import('../common/error-handler.js');
const { parseHocon } = await import('../modules/hocon/parser.js');
const { evaluateCondition } = await import('../common/condition.js');
const { loggerOptions } = await import('../common/logger.js');
const { config } = await import('../config/index.js');

const planText = (name: string, extra = '') => `testcraft { plan { name = "${name}"
  ${extra}
  nodes = [ { type = "thread-group", name = "U", config { threads = 1, loops = 1 }
    children = [ { type = "http-request", name = "hit", config { method = "GET", url = "http://127.0.0.1:1/x" } } ] } ] } }`;

describe('core fixes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await app.register(errorHandlerPlugin);
    await app.register(hoconRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    fake.plans.clear();
    fake.versions.clear();
    fake.state.failNext = false;
  });

  const exportText = async (id: string) =>
    (await app.inject({ method: 'GET', url: `/api/v1/plans/${id}/export?format=hocon` })).body;

  describe('${?NAME} never reads the server environment', () => {
    const secretName = 'TC_CORE_FIXES_SECRET';

    beforeAll(() => {
      process.env[secretName] = 'server-secret-value';
    });
    afterAll(() => {
      delete process.env[secretName];
    });

    it('parseHocon treats ${?JWT_SECRET}, ${?PATH} and a set variable as not set', () => {
      const text = `a = \${?${secretName}} "fallback"\nb = \${?PATH}\nc = \${?JWT_SECRET}\nd = \${?DB_PASSWORD} "x"`;
      expect(parseHocon(text)).toEqual({ a: 'fallback', d: 'x' });
    });

    it('a stored plan returns the fallback, not the server value, through GET /plans/:id', async () => {
      const vars = `variables { secret = \${?${secretName}} "none", path = \${?PATH}, jwt = \${?JWT_SECRET} }`;
      const created = await app.inject({ method: 'POST', url: '/api/v1/plans', payload: { hoconContent: planText('Env', vars) } });
      expect(created.statusCode).toBe(201);
      const res = await app.inject({ method: 'GET', url: `/api/v1/plans/${created.json().id}` });
      expect(res.json().variables).toEqual({ secret: 'none' });
      expect(res.body).not.toContain('server-secret-value');
    });

    it('${env.NAME} in name, description and tags is stored as written, not as the server value', async () => {
      const text = `testcraft { plan { name = "Env-\${env.${secretName}}", description = "d=\${env.${secretName}}", tags = ["t-\${env.${secretName}}"], nodes = [] } }`;
      const created = await app.inject({ method: 'POST', url: '/api/v1/plans', payload: { hoconContent: text } });
      expect(created.statusCode).toBe(201);
      expect(created.body).not.toContain('server-secret-value');
      const res = await app.inject({ method: 'GET', url: `/api/v1/plans/${created.json().id}` });
      expect(res.body).not.toContain('server-secret-value');
      expect(res.json().description).toBe(`d=\${env.${secretName}}`);
    });

    it('validate does not report server values', async () => {
      const vars = `variables { secret = \${?${secretName}} "none", path = \${?PATH} }`;
      const res = await app.inject({ method: 'POST', url: '/api/v1/plans/validate', payload: { hoconContent: planText('Env', vars) } });
      expect(res.statusCode).toBe(200);
      expect(res.json().executionPlan.variables.defined).toEqual(['secret']);
      expect(res.body).not.toContain('server-secret-value');
    });
  });

  describe('error status codes', () => {
    it('a malformed JSON body returns 400, not 500', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/plans',
        headers: { 'content-type': 'application/json' },
        payload: '{"hoconContent": ',
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ statusCode: 400, error: 'Bad Request' });
      expect(res.json().code).not.toBe('INTERNAL_ERROR');
    });

    it('an unsupported content type returns 415', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/plans',
        headers: { 'content-type': 'application/x-unknown' },
        payload: 'x',
      });
      expect(res.statusCode).toBe(415);
    });

    it('a database failure on save is a 500, invalid HOCON is a 400', async () => {
      fake.state.failNext = true;
      const failed = await app.inject({ method: 'POST', url: '/api/v1/plans', payload: { hoconContent: planText('Db') } });
      expect(failed.statusCode).toBe(500);
      expect(failed.json().details).toContain('connection terminated');

      const invalid = await app.inject({ method: 'POST', url: '/api/v1/plans', payload: { hoconContent: 'testcraft { plan {' } });
      expect(invalid.statusCode).toBe(400);
    });

    it('a database failure while validating a stored plan is a 500', async () => {
      fake.state.failNext = true;
      const res = await app.inject({ method: 'POST', url: '/api/v1/plans/validate', payload: { planId: '00000000-0000-4000-8000-000000000001' } });
      expect(res.statusCode).toBe(500);
      expect(res.json().valid).toBe(false);
    });
  });

  describe('name and tags overrides are written into the HOCON text', () => {
    it('import with nameOverride and tags', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/plans/import',
        payload: { hoconContent: planText('Original'), nameOverride: 'Renamed', tags: ['smoke', 'api'] },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ name: 'Renamed', tags: ['smoke', 'api'] });
      const plan = parseHocon(await exportText(res.json().id)).testcraft.plan;
      expect(plan.name).toBe('Renamed');
      expect(plan.tags).toEqual(['smoke', 'api']);
    });

    it('PUT with name, description and tags only, keeping the version', async () => {
      const id = (await app.inject({ method: 'POST', url: '/api/v1/plans', payload: { hoconContent: planText('Before') } })).json().id;
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/plans/${id}`,
        payload: { name: 'After', description: 'New text', tags: ['t1'] },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ name: 'After', version: 1, tags: ['t1'] });
      const plan = parseHocon(await exportText(id)).testcraft.plan;
      expect(plan).toMatchObject({ name: 'After', description: 'New text', tags: ['t1'] });
    });

    it('PUT with new content and a name override stores the override in the new version', async () => {
      const id = (await app.inject({ method: 'POST', url: '/api/v1/plans', payload: { hoconContent: planText('V1') } })).json().id;
      const res = await app.inject({
        method: 'PUT',
        url: `/api/v1/plans/${id}`,
        payload: { hoconContent: planText('V2'), name: 'Chosen' },
      });
      expect(res.json()).toMatchObject({ name: 'Chosen', version: 2 });
      expect(parseHocon(await exportText(id)).testcraft.plan.name).toBe('Chosen');
    });

    it('PUT without changes does not rewrite the content', async () => {
      const text = planText('Same');
      const id = (await app.inject({ method: 'POST', url: '/api/v1/plans', payload: { hoconContent: text } })).json().id;
      await app.inject({ method: 'PUT', url: `/api/v1/plans/${id}`, payload: { name: 'Same' } });
      expect(await exportText(id)).toBe(text);
    });

    it('clone keeps tags and description that exist only in the stored metadata', async () => {
      const id = (await app.inject({ method: 'POST', url: '/api/v1/plans', payload: { hoconContent: planText('Legacy') } })).json().id;
      // A plan saved before overrides were written into the content.
      Object.assign(fake.plans.get(id), { tags: ['legacy-tag'], description: 'Legacy description' });
      const res = await app.inject({ method: 'POST', url: `/api/v1/plans/${id}/clone`, payload: {} });
      expect(res.statusCode).toBe(201);
      const cloned = fake.plans.get(res.json().id);
      expect(cloned.tags).toEqual(['legacy-tag']);
      expect(cloned.description).toBe('Legacy description');
      expect(parseHocon(cloned.hocon_content).testcraft.plan.tags).toEqual(['legacy-tag']);
    });
  });

  describe('conditions', () => {
    it('text a caller already resolved is compared literally when no context is passed', () => {
      // plan-runner resolves ${a} to its value "${other}" first; that text must not be resolved again.
      expect(evaluateCondition('"${other}" == "x"')).toBe(false);
      expect(evaluateCondition('"${other}" == "${other}"')).toBe(true);
    });

    it('substitution from context is one pass: an inserted ${name} is kept as text', () => {
      expect(evaluateCondition('"${a}" == "x"', { a: '${other}', other: 'x' })).toBe(false);
      expect(evaluateCondition('"${a}" == "${other}"', { a: '${other}', other: 'x' })).toBe(false);
    });
  });

  describe('API key prefix', () => {
    it('generateApiKey and verifyApiKey use API_KEY_PREFIX from config', async () => {
      const { authService } = await import('../modules/auth/auth.service.js');
      const saved = config.auth.apiKeyPrefix;
      config.auth.apiKeyPrefix = 'acme_';
      try {
        const { key } = await authService.generateApiKey('u1', 'ci', ['read']);
        expect(key.startsWith('acme_')).toBe(true);
        expect(await authService.verifyApiKey('tc_0123456789abcdef')).toMatchObject({
          valid: false,
          error: 'Invalid API key format',
        });
      } finally {
        config.auth.apiKeyPrefix = saved;
      }
    });
  });

  describe('logger', () => {
    const capture = () => {
      const lines: string[] = [];
      const stream = new Writable({
        write(chunk, _enc, done) {
          lines.push(chunk.toString());
          done();
        },
      });
      const { level: _level, ...options } = loggerOptions;
      return { lines, log: pino({ ...options, level: 'info' }, stream) };
    };

    it('masks secrets inside the message string', () => {
      const { lines, log } = capture();
      log.info('connecting with password=hunter2 and Bearer abc.def');
      log.info({ step: 1 }, 'api_key=sk-12345 used');
      const output = lines.join('');
      expect(output).not.toContain('hunter2');
      expect(output).not.toContain('abc.def');
      expect(output).not.toContain('sk-12345');
      expect(output).toContain('***MASKED***');
    });

    it('keeps the message and stack of a logged error', () => {
      const { lines, log } = capture();
      log.error({ err: new Error('boom token=xyz') }, 'failed');
      const entry = JSON.parse(lines[0]);
      expect(entry.err.message).toContain('boom');
      expect(entry.err.message).not.toContain('xyz');
      expect(entry.err.stack).toContain('Error');
    });

    it('uses the configured log level, the same as the Fastify logger', () => {
      expect(loggerOptions.level).toBe(config.logging.level);
    });
  });
});
