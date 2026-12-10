/**
 * Round 5 auth fixes (C-1, C-2): central scope check, the `host` scope, scopes from the
 * database role, API key scopes trimmed to the owner's role, the key-minting subset rule,
 * and AUTH_ALLOW_REGISTRATION. Runs with auth enabled (skipInDevelopment = false) against
 * the real auth plugin, auth service and auth routes, with an in-memory database.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const store = vi.hoisted(() => {
  const users = new Map<string, { id: string; email: string; name: string; role: string; created_at: Date }>();
  const keys: Array<{ id: string; user_id: string; key_hash: string; scopes: string[] }> = [];
  return { users, keys };
});

vi.mock('../modules/database/yugabyte-client.js', () => ({
  db: {
    query: async (sql: string, params: any[] = []) => {
      if (sql.includes('FROM users WHERE id = $1')) {
        const user = store.users.get(params[0]);
        return { rows: user ? [user] : [], rowCount: user ? 1 : 0 };
      }
      if (sql.includes('FROM api_keys ak')) {
        const key = store.keys.find((k) => k.key_hash === params[1]);
        return { rows: key ? [{ id: key.id, user_id: key.user_id, scopes: key.scopes, expires_at: null }] : [] };
      }
      if (sql.includes('INSERT INTO api_keys')) {
        const id = `key-${store.keys.length + 1}`;
        store.keys.push({ id, user_id: params[3], key_hash: params[2], scopes: params[4] });
        return { rows: [{ id }] };
      }
      if (sql.includes('INSERT INTO users')) {
        const user = { id: `new-${store.users.size}`, email: params[0], name: params[1], role: params[3], created_at: new Date() };
        store.users.set(user.id, user);
        return { rows: [user] };
      }
      return { rows: [], rowCount: 0 };
    },
  },
}));
vi.mock('../modules/audit/audit.service.js', () => ({ auditLog: { log: async () => {} } }));
vi.mock('../modules/testing/executor.js', () => ({
  EXECUTABLE_NODE_TYPES: {},
  PLAN_ONLY_NODE_TYPES: {},
  executeNodeTest: async () => ({ status: 'success', output: 'ran' }),
}));

const { config } = await import('../config/index.js');
const { default: authPlugin } = await import('../modules/auth/auth.plugin.js');
const { authRoutes } = await import('../modules/auth/routes.js');
const { testingRoutes } = await import('../modules/testing/routes.js');
const { authService } = await import('../modules/auth/auth.service.js');
const { hostAccessError } = await import('../modules/auth/host-access.js');

const admin = { id: 'u-admin', email: 'admin@test', name: 'Admin', role: 'admin' as const, createdAt: new Date() };
const user = { id: 'u-user', email: 'user@test', name: 'User', role: 'user' as const, createdAt: new Date() };
const viewer = { id: 'u-viewer', email: 'viewer@test', name: 'Viewer', role: 'viewer' as const, createdAt: new Date() };

const bearer = (u: { id: string; email: string; name: string; role: any; createdAt: Date }) => ({
  authorization: `Bearer ${authService.generateJwt(u).accessToken}`,
});

const shellNode = { nodeType: 'shell-command', config: { name: 'List files', command: 'ls' } };

describe('r5 auth: scopes with auth enabled', () => {
  let app: FastifyInstance;
  const saved = { ...config.auth };

  beforeAll(async () => {
    config.auth.skipInDevelopment = false;
    for (const u of [admin, user, viewer]) {
      store.users.set(u.id, { id: u.id, email: u.email, name: u.name, role: u.role, created_at: u.createdAt });
    }
    app = Fastify();
    await app.register(authPlugin);
    await app.register(authRoutes, { prefix: '/api/v1/auth' });
    await app.register(testingRoutes, { prefix: '/api/v1' });
    await app.register(
      async (plans) => {
        plans.get('/plans', async () => ({ items: [] }));
        plans.post('/plans', async () => ({ id: 'p1' }));
        plans.post('/plans/validate', async () => ({ valid: true }));
        plans.delete('/plans/:id', async () => ({ deleted: true }));
      },
      { prefix: '/api/v1' }
    );
    await app.register(
      async (audit) => {
        audit.get('/', async () => ({ entries: [] }));
        audit.get('/my-activity', async () => ({ entries: [] }));
      },
      { prefix: '/api/v1/audit' }
    );
  });

  afterEach(() => {
    config.auth.skipInDevelopment = false;
    config.auth.allowRegistration = saved.allowRegistration;
    config.auth.userHostAccess = false;
  });

  afterAll(async () => {
    Object.assign(config.auth, saved);
    await app.close();
  });

  /** Mints a key through POST /auth/api-keys as `owner`; returns the response. */
  const mint = (owner: typeof admin | typeof user | typeof viewer | { 'x-api-key': string }, scopes?: string[]) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-keys',
      headers: 'x-api-key' in owner ? owner : bearer(owner),
      payload: { name: 'k', ...(scopes ? { scopes } : {}) },
    });

  it('a read-only key cannot POST or DELETE plans, but can GET and validate', async () => {
    const res = await mint(admin, ['read']);
    expect(res.statusCode).toBe(201);
    const headers = { 'x-api-key': res.json().key };
    expect((await app.inject({ method: 'GET', url: '/api/v1/plans', headers })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/v1/plans/validate', headers, payload: {} })).statusCode).toBe(200);
    const post = await app.inject({ method: 'POST', url: '/api/v1/plans', headers, payload: {} });
    expect(post.statusCode).toBe(403);
    expect(post.json().message).toBe('Required scope: write');
    const del = await app.inject({ method: 'DELETE', url: '/api/v1/plans/p1', headers });
    expect(del.statusCode).toBe(403);
    expect(del.json().message).toBe('Required scope: delete');
  });

  it('a read key cannot mint an admin key, and unknown scope names are rejected', async () => {
    const readKey = { 'x-api-key': (await mint(admin, ['read'])).json().key };
    const escalate = await mint(readKey, ['read', 'admin']);
    expect(escalate.statusCode).toBe(403);
    expect(escalate.json()).toEqual({ error: 'Forbidden', message: 'Create API keys with a login session (JWT) or an admin key' });
    expect((await mint(user, ['host'])).json().message).toBe('Cannot grant scope host');
    expect((await mint(admin, ['superuser'])).statusCode).toBe(400);
    // Default scopes are read and write limited to the caller's scopes
    expect((await mint(readKey)).statusCode).toBe(403);
    expect((await mint(viewer)).json().scopes).toEqual(['read']);
    expect((await mint(user)).json().scopes).toEqual(['read', 'write']);
    // An admin may grant any scope
    expect((await mint(admin, ['read', 'host'])).json().scopes).toEqual(['read', 'host']);
  });

  it('a viewer cannot create plans', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/plans', headers: bearer(viewer), payload: {} });
    expect(res.statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/v1/plans', headers: bearer(viewer) })).statusCode).toBe(200);
  });

  it('JWT scopes come from the database role, not the token claim', async () => {
    // A token that claims admin for a user whose database role is viewer
    const forged = bearer({ ...viewer, role: 'admin' });
    const res = await app.inject({ method: 'POST', url: '/api/v1/plans', headers: forged, payload: {} });
    expect(res.statusCode).toBe(403);
  });

  it("an API key's scopes are trimmed to the owner's current role", async () => {
    // A key minted before the fix with admin scope for a plain user
    const res = await mint(admin, ['read', 'write', 'delete', 'admin']);
    const row = store.keys[store.keys.length - 1];
    row.user_id = user.id;
    const headers = { 'x-api-key': res.json().key };
    const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers });
    expect(me.json().scopes).toEqual(['read', 'write', 'delete']);
    const shell = await app.inject({ method: 'POST', url: '/api/v1/test/node', headers, payload: shellNode });
    expect(shell.statusCode).toBe(403);
  });

  it('a user without host cannot run shell-command on /test/node; an admin can', async () => {
    const denied = await app.inject({ method: 'POST', url: '/api/v1/test/node', headers: bearer(user), payload: shellNode });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().message).toBe('Node "List files" (shell-command) needs the "host" scope');
    const http = await app.inject({
      method: 'POST',
      url: '/api/v1/test/node',
      headers: bearer(user),
      payload: { nodeType: 'http-request', config: { url: 'http://localhost' } },
    });
    expect(http.statusCode).toBe(200);
    const allowed = await app.inject({ method: 'POST', url: '/api/v1/test/node', headers: bearer(admin), payload: shellNode });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json().status).toBe('success');
  });

  it('AUTH_USER_HOST_ACCESS=true gives role user the host scope', async () => {
    config.auth.userHostAccess = true;
    const res = await app.inject({ method: 'POST', url: '/api/v1/test/node', headers: bearer(user), payload: shellNode });
    expect(res.statusCode).toBe(200);
  });

  it('/audit needs role admin and the admin scope; /audit/my-activity needs read', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/v1/audit', headers: bearer(admin) })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/v1/audit', headers: bearer(user) })).statusCode).toBe(403);
    const adminReadKey = { 'x-api-key': (await mint(admin, ['read'])).json().key };
    expect((await app.inject({ method: 'GET', url: '/api/v1/audit', headers: adminReadKey })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/v1/auth/users', headers: adminReadKey })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/v1/audit/my-activity', headers: bearer(user) })).statusCode).toBe(200);
  });

  it('registration returns 403 when closed and 201 when open', async () => {
    const payload = { email: 'new@test.dev', name: 'New User', password: 'password123' };
    config.auth.allowRegistration = false;
    const closed = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload });
    expect(closed.statusCode).toBe(403);
    config.auth.allowRegistration = true;
    const open = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload });
    expect(open.statusCode).toBe(201);
    expect(open.json().user.role).toBe('user');
  });

  it('dev-mode skip still allows everything', async () => {
    config.auth.skipInDevelopment = true;
    expect((await app.inject({ method: 'POST', url: '/api/v1/plans', payload: {} })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/plans/p1' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/v1/audit' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/v1/test/node', payload: shellNode })).statusCode).toBe(200);
    const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me' });
    expect(me.json().scopes).toEqual(['read', 'write', 'delete', 'admin', 'host']);
  });
});

describe('hostAccessError', () => {
  const req = (scopes: string[]) => ({ scopes }) as any;
  const plan = [
    {
      type: 'thread-group',
      name: 'Users',
      children: [
        { type: 'http-request', name: 'Home' },
        { type: 'script-sampler', name: 'Off', enabled: false },
        { type: 'loop-controller', name: 'Loop', children: [{ type: 'docker-run', name: 'DB' }] },
      ],
    },
  ];

  it('finds a nested enabled host node and skips disabled ones', () => {
    expect(hostAccessError(req(['read', 'write']), plan)).toBe('Node "DB" (docker-run) needs the "host" scope');
    expect(hostAccessError(req(['read', 'write']), [plan[0].children[1]])).toBeUndefined();
    expect(hostAccessError(req(['read', 'write']), [{ type: 'http-request', name: 'Home' }])).toBeUndefined();
  });

  it('allows callers with host or admin', () => {
    expect(hostAccessError(req(['write', 'host']), plan)).toBeUndefined();
    expect(hostAccessError(req(['admin']), plan)).toBeUndefined();
  });
});
