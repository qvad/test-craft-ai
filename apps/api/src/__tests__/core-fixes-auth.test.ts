/**
 * Auth with auth enabled: WebSocket upgrade requests accept ?token= (JWT or API key),
 * every other request needs a header. Also: the DB pool reads its timeouts from config.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { WebSocket } from 'ws';

const mocks = vi.hoisted(() => {
  const user = { id: 'u1', email: 'u1@test', name: 'U1', role: 'admin', createdAt: new Date() };
  const poolOptions: any[] = [];
  return {
    poolOptions,
    authService: {
      initialize: async () => {},
      verifyJwt: async (token: string) =>
        token === 'good-jwt' ? { valid: true, user, scopes: ['read'] } : { valid: false, error: 'Invalid token' },
      verifyApiKey: async (key: string) =>
        key === 'tc_good-key' ? { valid: true, user, scopes: ['read'] } : { valid: false, error: 'Invalid API key' },
    },
  };
});

vi.mock('../modules/auth/auth.service.js', () => ({ authService: mocks.authService }));
vi.mock('pg', () => {
  class Pool {
    constructor(options: unknown) {
      mocks.poolOptions.push(options);
    }
    on() {}
    async connect() {
      return { query: async () => ({ rows: [] }), release: () => {} };
    }
  }
  return { default: { Pool } };
});

const { config } = await import('../config/index.js');
const { default: authPlugin } = await import('../modules/auth/auth.plugin.js');
const { db } = await import('../modules/database/yugabyte-client.js');

describe('auth plugin with auth enabled', () => {
  let app: FastifyInstance;
  let base: string;
  const skip = config.auth.skipInDevelopment;

  beforeAll(async () => {
    config.auth.skipInDevelopment = false;
    app = Fastify();
    await app.register(websocket);
    await app.register(authPlugin);
    app.get('/ws', { websocket: true }, (socket) => {
      socket.send('hello');
    });
    app.get('/api/v1/executions/:id/stream', { websocket: true }, (socket) => {
      socket.send('stream');
    });
    app.get('/api/v1/plans', async () => ({ items: [] }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    base = `127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });

  afterAll(async () => {
    config.auth.skipInDevelopment = skip;
    await app.close();
  });

  /** Resolves with the first message, or with "status <code>" when the upgrade is refused. */
  const connect = (path: string) =>
    new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://${base}${path}`);
      ws.on('message', (data) => {
        resolve(data.toString());
        ws.close();
      });
      ws.on('unexpected-response', (_req, res) => resolve(`status ${res.statusCode}`));
      ws.on('error', (err) => reject(err));
    });

  it('accepts a JWT in ?token= on /ws', async () => {
    expect(await connect('/ws?token=good-jwt')).toBe('hello');
  });

  it('accepts an API key in ?token= on the execution stream', async () => {
    expect(await connect('/api/v1/executions/exec-1/stream?token=tc_good-key')).toBe('stream');
  });

  it('refuses a WebSocket without a token or with a bad token', async () => {
    expect(await connect('/ws')).toBe('status 401');
    expect(await connect('/ws?token=bad')).toBe('status 401');
  });

  it('does not accept ?token= on plain HTTP requests', async () => {
    const withQuery = await app.inject({ method: 'GET', url: '/api/v1/plans?token=good-jwt' });
    expect(withQuery.statusCode).toBe(401);
    const upgradeElsewhere = await app.inject({
      method: 'GET',
      url: '/api/v1/plans?token=good-jwt',
      headers: { connection: 'upgrade', upgrade: 'websocket' },
    });
    expect(upgradeElsewhere.statusCode).toBe(401);
    const withHeader = await app.inject({
      method: 'GET',
      url: '/api/v1/plans',
      headers: { authorization: 'Bearer good-jwt' },
    });
    expect(withHeader.statusCode).toBe(200);
  });
});

describe('database pool settings', () => {
  it('uses DB_CONNECTION_TIMEOUT_MS and DB_IDLE_TIMEOUT_MS from config', async () => {
    const saved = { ...config.database };
    config.database.connectionTimeoutMs = 1234;
    config.database.idleTimeoutMs = 5678;
    try {
      await db.connect();
      expect(mocks.poolOptions[0]).toMatchObject({ connectionTimeoutMillis: 1234, idleTimeoutMillis: 5678 });
    } finally {
      Object.assign(config.database, saved);
    }
  });
});
