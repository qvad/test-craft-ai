/**
 * Plan history and clone routes. The database is an in-memory fake that understands
 * the statements storage.ts sends, so the tests run without YugabyteDB.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const fake = vi.hoisted(() => {
  const plans = new Map<string, any>();
  const versions = new Map<string, any>(); // key: planId|version
  const run = async (sql: string, p: any[] = []) => {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (q.startsWith('INSERT INTO test_plans_hocon')) {
      plans.set(p[0], { id: p[0], name: p[1], description: p[2], hocon_content: p[3], version: p[4], tags: p[5], created_by: p[6], created_at: p[7], updated_at: p[8] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('INSERT INTO test_plan_versions')) {
      const key = `${p[0]}|${p[1]}`;
      if (!plans.has(p[0])) throw new Error('foreign key violation');
      if (versions.has(key) && q.includes('DO NOTHING')) return { rows: [], rowCount: 0 };
      versions.set(key, { plan_id: p[0], version: p[1], hocon_content: p[2], updated_by: p[3], updated_at: p[4] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('UPDATE test_plans_hocon')) {
      const row = plans.get(p[0]);
      Object.assign(row, { name: p[1], description: p[2], hocon_content: p[3], version: p[4], tags: p[5], updated_at: p[6] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('SELECT * FROM test_plans_hocon WHERE id')) {
      const row = plans.get(p[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('FROM test_plan_versions')) {
      const rows = [...versions.values()].filter((v) => v.plan_id === p[0]).sort((a, b) => b.version - a.version);
      return { rows, rowCount: rows.length };
    }
    throw new Error(`fake db: unexpected SQL ${q}`);
  };
  return {
    plans,
    versions,
    db: {
      query: vi.fn(run),
      transaction: vi.fn(async (fn: (client: any) => Promise<unknown>) => fn({ query: run })),
    },
  };
});

vi.mock('../modules/database/yugabyte-client.js', () => ({ db: fake.db }));

const { hoconRoutes } = await import('../modules/hocon/routes.js');

const hocon = (name: string, v: number) => `testcraft { plan { name = "${name}"
  nodes = [ { type = "thread-group", name = "U", config { threads = 1, loops = 1 }
    children = [ { type = "http-request", name = "hit", config { method = "GET", url = "http://127.0.0.1:1/echo?v=${v}" } } ] } ] } }`;

describe('plan history and clone', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await app.register(hoconRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    fake.plans.clear();
    fake.versions.clear();
  });

  const create = async (name: string) => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/plans', payload: { hoconContent: hocon(name, 1) } });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  };

  it('history has one entry per version with that version\'s content', async () => {
    const id = await create('p');
    const put = await app.inject({ method: 'PUT', url: `/api/v1/plans/${id}`, payload: { hoconContent: hocon('p', 2) } });
    expect(put.json().version).toBe(2);

    const res = await app.inject({ method: 'GET', url: `/api/v1/plans/${id}/history` });
    expect(res.statusCode).toBe(200);
    const versions = res.json().versions;
    expect(versions.map((v: any) => v.version)).toEqual([2, 1]);
    expect(versions[0].hoconContent).toContain('echo?v=2');
    expect(versions[1].hoconContent).toContain('echo?v=1');
  });

  it('first update of a plan stored without version rows keeps the old content as its version', async () => {
    const id = await create('legacy');
    fake.versions.clear();
    await app.inject({ method: 'PUT', url: `/api/v1/plans/${id}`, payload: { hoconContent: hocon('legacy', 2) } });
    const versions = (await app.inject({ method: 'GET', url: `/api/v1/plans/${id}/history` })).json().versions;
    expect(versions.map((v: any) => v.version)).toEqual([2, 1]);
    expect(versions[1].hoconContent).toContain('echo?v=1');
  });

  it('history of an unknown plan is 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/plans/00000000-0000-0000-0000-000000000000/history' });
    expect(res.statusCode).toBe(404);
  });

  it('clone with a name writes the name into the plan content', async () => {
    const id = await create('orig');
    const res = await app.inject({ method: 'POST', url: `/api/v1/plans/${id}/clone`, payload: { name: 'the clone' } });
    expect(res.statusCode).toBe(201);
    const cid = res.json().id;
    expect(res.json().name).toBe('the clone');

    const exported = await app.inject({ method: 'GET', url: `/api/v1/plans/${cid}/export?format=hocon` });
    expect(exported.body).toContain('name = "the clone"');
    expect(exported.body).not.toContain('"orig"');
    expect(exported.body).toContain('echo?v=1');
    expect(exported.headers['content-disposition']).toContain('the_clone.conf');
  });

  it('clone without a body is 201 with the default name "<name> (copy)"', async () => {
    const id = await create('orig');
    const res = await app.inject({ method: 'POST', url: `/api/v1/plans/${id}/clone` });
    expect(res.statusCode).toBe(201);
    expect(res.json().name).toBe('orig (copy)');
    const plan = (await app.inject({ method: 'GET', url: `/api/v1/plans/${res.json().id}` })).json();
    expect(plan.name).toBe('orig (copy)');
    expect(plan.nodes[0].children[0].name).toBe('hit');
  });
});
