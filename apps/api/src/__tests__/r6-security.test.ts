/**
 * Round 6 security and report-store fixes:
 * C-1 (auth-skip mode answers only local callers; bind address and CORS defaults),
 * C-2..C-5 (report store: read-only plan runs, reserved exec- ids, body schema, limits),
 * C-10 (open streams re-check their credential), C-11 (logout with a key), C-12 (key management scopes),
 * A-5 (forgetRecordedRun) and B-14 (planVersion in the store).
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { WebSocket } from 'ws';

const store = vi.hoisted(() => {
  const users = new Map<string, { id: string; email: string; name: string; role: string; created_at: Date; active: boolean }>();
  const keys: Array<{ id: string; user_id: string; key_hash: string; scopes: string[]; active: boolean }> = [];
  const revoked = new Set<string>();
  const runner = { running: new Set<string>(), forgotten: [] as string[], dbDown: false };
  return { users, keys, revoked, runner };
});

vi.mock('../modules/database/yugabyte-client.js', () => ({
  db: {
    query: async (sql: string, params: any[] = []) => {
      if (store.runner.dbDown) throw new Error('database down');
      if (sql.includes('FROM users WHERE id = $1')) {
        const user = store.users.get(params[0]);
        return { rows: user && user.active ? [user] : [], rowCount: user ? 1 : 0 };
      }
      if (sql.includes('FROM api_keys ak')) {
        const key = store.keys.find((k) => k.key_hash === params[1] && k.active);
        return { rows: key ? [{ id: key.id, user_id: key.user_id, scopes: key.scopes, expires_at: null }] : [] };
      }
      if (sql.includes('INSERT INTO api_keys')) {
        const id = `key-${store.keys.length + 1}`;
        store.keys.push({ id, user_id: params[3], key_hash: params[2], scopes: params[4], active: true });
        return { rows: [{ id }] };
      }
      if (sql.includes('UPDATE api_keys SET is_active = false')) {
        const key = store.keys.find((k) => k.id === params[0] && k.user_id === params[1] && k.active);
        if (key) key.active = false;
        return { rows: [], rowCount: key ? 1 : 0 };
      }
      if (sql.includes('INSERT INTO revoked_tokens')) {
        store.revoked.add(params[0]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM revoked_tokens WHERE jti')) {
        return { rows: store.revoked.has(params[0]) ? [{ jti: params[0] }] : [] };
      }
      return { rows: [], rowCount: 0 };
    },
  },
}));
vi.mock('../modules/audit/audit.service.js', () => ({ auditLog: { log: async () => {} } }));
vi.mock('../modules/hocon/plan-runner.js', () => ({
  isPlanRunRunning: (id: string) => store.runner.running.has(id),
  forgetPlanRun: (id: string) => {
    store.runner.forgotten.push(id);
    return !store.runner.running.has(id);
  },
  subscribeToPlanRun: () => undefined,
}));

const { config } = await import('../config/index.js');
const { default: authPlugin, watchCredential, authSkipError } = await import('../modules/auth/auth.plugin.js');
const { authRoutes } = await import('../modules/auth/routes.js');
const { authService } = await import('../modules/auth/auth.service.js');
const { websocketRoutes } = await import('../modules/websocket/routes.js');
const reporting = await import('../modules/reporting/routes.js');

const admin = { id: 'u-admin', email: 'admin@test', name: 'Admin', role: 'admin' as const, createdAt: new Date() };
const user = { id: 'u-user', email: 'user@test', name: 'User', role: 'user' as const, createdAt: new Date() };
for (const u of [admin, user]) {
  store.users.set(u.id, { id: u.id, email: u.email, name: u.name, role: u.role, created_at: u.createdAt, active: true });
}
const bearer = (u: typeof admin | typeof user) => ({ authorization: `Bearer ${authService.generateJwt(u).accessToken}` });

const savedAuth = { ...config.auth };
const savedCors = config.corsOrigins;
afterEach(() => {
  Object.assign(config.auth, savedAuth);
  config.corsOrigins = savedCors;
  store.runner.dbDown = false;
});

// ---------------------------------------------------------------------------
// C-1: dev-mode exposure
// ---------------------------------------------------------------------------
describe('C-1: auth-skip mode answers only local callers', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify();
    await app.register(authPlugin);
    app.post('/api/v1/test/node', async () => ({ ran: true }));
  });
  afterAll(() => app.close());

  const post = (headers: Record<string, string>) =>
    app.inject({ method: 'POST', url: '/api/v1/test/node', headers, payload: {} });

  it('refuses a foreign Origin and a foreign Host, and allows local tools and the web UI', async () => {
    config.auth.skipInDevelopment = true;
    config.corsOrigins = ['http://localhost:4200', 'http://127.0.0.1:4200'];

    const evilOrigin = await post({ host: 'localhost:3000', origin: 'https://evil.example' });
    expect(evilOrigin.statusCode).toBe(403);
    expect(evilOrigin.json()).toEqual({
      error: 'Forbidden',
      message: 'Origin https://evil.example is not allowed while AUTH_SKIP_IN_DEV is on',
    });
    const rebinding = await post({ host: 'evil.example' });
    expect(rebinding.statusCode).toBe(403);
    expect(rebinding.json().message).toBe(
      'AUTH_SKIP_IN_DEV accepts only requests to localhost (Host: evil.example); set AUTH_SKIP_ALLOWED_HOSTS to allow another name'
    );
    expect((await post({ host: '192.168.1.20:3000' })).statusCode).toBe(403);
    expect((await post({ host: 'localhost:3000', origin: 'null' })).statusCode).toBe(403);

    // CLI, MCP, curl: no Origin
    expect((await post({ host: 'localhost:3000' })).statusCode).toBe(200);
    expect((await post({ host: '127.0.0.1:3000' })).statusCode).toBe(200);
    expect((await post({ host: '[::1]:3000' })).statusCode).toBe(200);
    // The web UI (listed) and any loopback page
    expect((await post({ host: 'localhost:3000', origin: 'http://localhost:4200' })).statusCode).toBe(200);
    expect((await post({ host: 'localhost:3000', origin: 'http://127.0.0.1:5173' })).statusCode).toBe(200);
  });

  it('AUTH_SKIP_ALLOWED_HOSTS admits another host name, and CORS_ORIGIN=* does not admit every origin', async () => {
    config.auth.skipInDevelopment = true;
    config.auth.skipAllowedHosts = ['api'];
    expect((await post({ host: 'api:3000' })).statusCode).toBe(200);
    config.corsOrigins = '*';
    expect((await post({ host: 'localhost:3000', origin: 'https://evil.example' })).statusCode).toBe(403);
    expect((await post({ host: 'localhost:3000', origin: 'http://localhost:4200' })).statusCode).toBe(200);
  });

  it('the check also runs on WebSocket upgrades', () => {
    config.auth.skipInDevelopment = true;
    const req = { headers: { host: 'localhost:3000', origin: 'https://evil.example', upgrade: 'websocket' } } as any;
    expect(authSkipError(req)).toBe('Origin https://evil.example is not allowed while AUTH_SKIP_IN_DEV is on');
  });

  it('with auth on, no Origin check is added', async () => {
    config.auth.skipInDevelopment = false;
    const res = await post({ host: 'localhost:3000', origin: 'https://evil.example', ...bearer(admin) });
    expect(res.statusCode).toBe(200);
  });

  it('defaults: loopback bind with auth skipped, the web UI as CORS origin, no credentials with *', async () => {
    const env = { ...process.env };
    const load = async (vars: Record<string, string | undefined>) => {
      vi.resetModules();
      vi.doMock('dotenv', () => ({ config: () => ({}) })); // ignore apps/api/.env
      for (const key of ['CORS_ORIGIN', 'HOST', 'AUTH_SKIP_IN_DEV', 'NODE_ENV']) delete process.env[key];
      Object.assign(process.env, vars);
      return (await import('../config/index.js')).config;
    };
    try {
      const skipped = await load({ AUTH_SKIP_IN_DEV: 'true' });
      expect(skipped.host).toBe('127.0.0.1');
      expect(skipped.corsOrigins).toEqual(['http://localhost:4200', 'http://127.0.0.1:4200']);
      expect(skipped.corsCredentials).toBe(true);
      expect((await load({})).host).toBe('0.0.0.0');
      expect((await load({ AUTH_SKIP_IN_DEV: 'true', HOST: '0.0.0.0' })).host).toBe('0.0.0.0');
      const star = await load({ CORS_ORIGIN: '*' });
      expect(star.corsOrigins).toBe('*');
      expect(star.corsCredentials).toBe(false);
    } finally {
      process.env = env;
      vi.doUnmock('dotenv');
      vi.resetModules();
    }
  });
});

// ---------------------------------------------------------------------------
// C-2 .. C-5, A-5, B-14: report store
// ---------------------------------------------------------------------------
describe('C-2..C-5: report store', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify();
    await app.register(reporting.reportingRoutes);
  });
  afterAll(() => app.close());

  const step = (id: string, status = 'passed') => ({
    id, name: id, type: 'http-request', status, startTime: new Date(), endTime: new Date(),
    duration: 1, assertions: [], metrics: { startTime: new Date() }, logs: [],
  });
  const planRun = (id: string, steps: any[] = [step('s1')], extra: Record<string, unknown> = {}) =>
    reporting.recordPlanRun(id, {
      planName: 'p', steps, startTime: new Date(), endTime: new Date(), environment: 'default', status: 'success', ...extra,
    });

  it('C-2: the store keeps its own step array, and plan-run records are read-only', async () => {
    const steps = [step('s1')];
    planRun('exec-c2', steps);
    steps.push(step('forged', 'failed'));
    expect(reporting.getExecutionData('exec-c2')?.steps).toHaveLength(1);

    const forged = await app.inject({
      method: 'POST', url: '/executions/exec-c2/steps', payload: { id: 'x', name: 'x', status: 'failed' },
    });
    expect(forged.statusCode).toBe(409);
    expect(forged.json()).toEqual({ error: 'Conflict', message: 'Execution exec-c2 is a plan run; its results are read-only' });
    expect((await app.inject({ method: 'POST', url: '/executions/exec-c2/complete' })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/executions/exec-c2/start', payload: { planName: 'x' } })).statusCode).toBe(409);
    const summary = (await app.inject({ method: 'GET', url: '/executions/exec-c2/summary' })).json();
    expect(summary).toMatchObject({ totalTests: 1, failed: 0, status: 'success' });
  });

  it('C-3: exec- ids are reserved, so a deleted plan run cannot come back', async () => {
    const steps = await app.inject({
      method: 'POST', url: '/executions/exec-new/steps', payload: { id: 'x', name: 'x', status: 'passed' },
    });
    expect(steps.statusCode).toBe(400);
    expect(steps.json()).toEqual({ error: 'Bad Request', message: 'Execution ids starting with exec- are reserved for plan runs' });
    expect((await app.inject({ method: 'POST', url: '/executions/exec-new/start', payload: { planName: 'x' } })).statusCode).toBe(400);
    expect(reporting.getExecutionData('exec-new')).toBeUndefined();
  });

  it('C-3: external records never evict plan runs; the oldest external record goes at 200', async () => {
    planRun('exec-keep');
    for (let i = 0; i <= reporting.MAX_EXTERNAL_RECORDS; i++) {
      const res = await app.inject({ method: 'POST', url: `/executions/ext-${i}/start`, payload: { planName: 'x' } });
      expect(res.statusCode).toBe(201);
    }
    expect(reporting.getExecutionData('exec-keep')).toBeDefined();
    expect(reporting.getExecutionData('ext-0')).toBeUndefined();
    expect(reporting.getExecutionData(`ext-${reporting.MAX_EXTERNAL_RECORDS}`)).toBeDefined();
  });

  it('C-3: DELETE of a finished plan run removes it from both stores; a running one gets 409', async () => {
    planRun('exec-del');
    const del = await app.inject({ method: 'DELETE', url: '/executions/exec-del' });
    expect(del.statusCode).toBe(204);
    expect(store.runner.forgotten).toContain('exec-del');
    expect(reporting.getExecutionData('exec-del')).toBeUndefined();

    store.runner.running.add('exec-live');
    const live = await app.inject({ method: 'DELETE', url: '/executions/exec-live' });
    expect(live.statusCode).toBe(409);
    store.runner.running.delete('exec-live');

    await app.inject({ method: 'POST', url: '/executions/ext-del/start', payload: { planName: 'x' } });
    expect((await app.inject({ method: 'DELETE', url: '/executions/ext-del' })).statusCode).toBe(204);
  });

  it('C-4: the minimal body gets defaults and every report format works; a wrong type is 400', async () => {
    const res = await app.inject({
      method: 'POST', url: '/executions/ext-c4/steps', payload: { id: 'injected', name: 'forged-ok', status: 'passed' },
    });
    expect(res.statusCode).toBe(201);
    for (const format of ['json', 'html', 'junit', 'markdown', 'csv']) {
      const report = await app.inject({ method: 'GET', url: `/executions/ext-c4/report?format=${format}` });
      expect(report.statusCode, format).toBe(200);
    }
    const bad = await app.inject({
      method: 'POST', url: '/executions/ext-c4/steps', payload: { id: 'x', name: 'x', status: 'passed', assertions: 'no' },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().message).toContain('assertions');
    const badStatus = await app.inject({
      method: 'POST', url: '/executions/ext-c4/steps', payload: { id: 'x', name: 'x', status: 'green' },
    });
    expect(badStatus.statusCode).toBe(400);
    expect(badStatus.json().message).toContain('status');
  });

  it('C-5: 10 000 steps per external record (409) and output up to 65 536 characters (413)', async () => {
    for (let i = 0; i < reporting.MAX_EXTERNAL_STEPS; i++) reporting.recordStepResult('ext-c5', step(`s${i}`) as never);
    const full = await app.inject({
      method: 'POST', url: '/executions/ext-c5/steps', payload: { id: 'x', name: 'x', status: 'passed' },
    });
    expect(full.statusCode).toBe(409);
    expect(full.json()).toEqual({ error: 'Conflict', message: 'Execution ext-c5 already has 10000 steps (the limit)' });

    const big = await app.inject({
      method: 'POST', url: '/executions/ext-c5b/steps',
      payload: { id: 'x', name: 'x', status: 'passed', output: 'a'.repeat(65_537) },
    });
    expect(big.statusCode).toBe(413);
    const ok = await app.inject({
      method: 'POST', url: '/executions/ext-c5b/steps',
      payload: { id: 'x', name: 'x', status: 'passed', output: 'a'.repeat(65_536) },
    });
    expect(ok.statusCode).toBe(201);
  });

  it('A-5: forgetRecordedRun removes a plan run; B-14: planVersion is kept and listed', async () => {
    planRun('exec-a5');
    reporting.forgetRecordedRun('exec-a5');
    expect(reporting.getExecutionData('exec-a5')).toBeUndefined();

    planRun('exec-b14', [step('s1')], { planId: 'plan-1', planVersion: 3 });
    const list = (await app.inject({ method: 'GET', url: '/executions?search=exec-b14' })).json();
    expect(list.executions[0]).toMatchObject({ id: 'exec-b14', planId: 'plan-1', planVersion: 3 });
  });
});

// ---------------------------------------------------------------------------
// C-10, C-11, C-12: credentials and API keys (auth on)
// ---------------------------------------------------------------------------
describe('C-10..C-12: credentials with auth on', () => {
  let app: FastifyInstance;
  let base: string;
  beforeAll(async () => {
    config.auth.skipInDevelopment = false;
    app = Fastify();
    await app.register(websocket);
    await app.register(authPlugin);
    await app.register(authRoutes, { prefix: '/api/v1/auth' });
    await app.register(websocketRoutes);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address() as { port: number };
    base = `127.0.0.1:${address.port}`;
  });
  afterAll(() => app.close());
  beforeEach(() => {
    config.auth.skipInDevelopment = false;
  });

  const mint = async (headers: Record<string, string>, scopes?: string[]) =>
    app.inject({ method: 'POST', url: '/api/v1/auth/api-keys', headers, payload: { name: 'k', ...(scopes ? { scopes } : {}) } });
  const keyOf = async (scopes: string[]) => {
    const res = await mint(bearer(admin), scopes);
    expect(res.statusCode).toBe(201);
    return res.json() as { id: string; key: string };
  };

  it('C-11: logout with an API key is 400 and revokes nothing; with a JWT it succeeds', async () => {
    config.auth.skipInDevelopment = false;
    const { key } = await keyOf(['read', 'write']);
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { 'x-api-key': key } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: 'Bad Request',
      message: 'logout ends JWT sessions; revoke an API key with DELETE /auth/api-keys/{id}',
    });
    expect((await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { 'x-api-key': key } })).statusCode).toBe(200);
    const jwt = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: bearer(user) });
    expect(jwt.json()).toEqual({ success: true });
  });

  it('C-12: a read key can list keys but cannot mint or revoke another key; it can revoke itself', async () => {
    config.auth.skipInDevelopment = false;
    const other = await keyOf(['read']);
    const read = await keyOf(['read']);
    const headers = { 'x-api-key': read.key };
    expect((await app.inject({ method: 'GET', url: '/api/v1/auth/api-keys', headers })).statusCode).toBe(200);

    const minted = await mint(headers);
    expect(minted.statusCode).toBe(403);
    expect(minted.json().message).toBe('Create API keys with a login session (JWT) or an admin key');
    const revokeOther = await app.inject({ method: 'DELETE', url: `/api/v1/auth/api-keys/${other.id}`, headers });
    expect(revokeOther.statusCode).toBe(403);
    expect(revokeOther.json().message).toBe('An API key can revoke only itself');
    const revokeSelf = await app.inject({ method: 'DELETE', url: `/api/v1/auth/api-keys/${read.id}`, headers });
    expect(revokeSelf.statusCode).toBe(200);
  });

  it('C-12: a key without read cannot list keys; an admin key can mint and revoke any key', async () => {
    config.auth.skipInDevelopment = false;
    const writeOnly = await keyOf(['write']);
    const list = await app.inject({ method: 'GET', url: '/api/v1/auth/api-keys', headers: { 'x-api-key': writeOnly.key } });
    expect(list.statusCode).toBe(403);
    const adminKey = await keyOf(['admin']);
    expect((await mint({ 'x-api-key': adminKey.key }, ['read'])).statusCode).toBe(201);
    const revoke = await app.inject({ method: 'DELETE', url: `/api/v1/auth/api-keys/${writeOnly.id}`, headers: { 'x-api-key': adminKey.key } });
    expect(revoke.statusCode).toBe(200);
  });

  it('C-12: an empty scope list is 400', async () => {
    config.auth.skipInDevelopment = false;
    const res = await mint(bearer(admin), []);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'Bad Request', message: 'scopes must name at least one scope' });
  });

  /** A socket stand-in for watchCredential. */
  const fakeSocket = () => {
    const closed: Array<[number, string]> = [];
    const handlers: Array<() => void> = [];
    return {
      closed,
      readyState: 1,
      close(code: number, reason: string) { closed.push([code, reason]); },
      once(_event: string, handler: () => void) { handlers.push(handler); },
    };
  };
  const waitFor = async (check: () => boolean, ms = 1000) => {
    const until = Date.now() + ms;
    while (!check() && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    return check();
  };

  it('C-10: watchCredential closes the socket with 4401 after an API key is revoked', async () => {
    const { id, key } = await keyOf(['read']);
    const socket = fakeSocket();
    const stop = watchCredential({ credential: { method: 'api-key', token: key } } as any, socket as any, 20);
    await new Promise((r) => setTimeout(r, 60));
    expect(socket.closed).toEqual([]);
    await authService.revokeApiKey(id, admin.id);
    expect(await waitFor(() => socket.closed.length > 0)).toBe(true);
    expect(socket.closed[0]).toEqual([4401, 'Credential revoked']);
    stop();
  });

  it('C-10: a JWT stream closes after logout or deactivation; a database failure keeps it open', async () => {
    const token = authService.generateJwt(user).accessToken;
    const socket = fakeSocket();
    const stop = watchCredential({ credential: { method: 'jwt', token } } as any, socket as any, 20);
    store.runner.dbDown = true;
    await new Promise((r) => setTimeout(r, 60));
    expect(socket.closed).toEqual([]);
    store.runner.dbDown = false;
    store.users.get(user.id)!.active = false;
    expect(await waitFor(() => socket.closed.length > 0)).toBe(true);
    expect(socket.closed[0]).toEqual([4401, 'Credential revoked']);
    store.users.get(user.id)!.active = true;
    stop();
  });

  it('C-10: no-op without a credential (auth skip)', async () => {
    const socket = fakeSocket();
    const stop = watchCredential({} as any, socket as any, 5);
    await new Promise((r) => setTimeout(r, 30));
    expect(socket.closed).toEqual([]);
    stop();
  });

  it('C-10: the /ws route re-checks its key every 30 s and closes after revocation', async () => {
    config.auth.skipInDevelopment = false;
    const { id, key } = await keyOf(['read']);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const ws = new WebSocket(`ws://${base}/ws?token=${key}`);
      const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
      await new Promise((resolve, reject) => { ws.once('message', resolve); ws.once('error', reject); });
      await authService.revokeApiKey(id, admin.id);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await closed).toBe(4401);
    } finally {
      vi.useRealTimers();
    }
  });
});
