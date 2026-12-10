import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { hoconRoutes } from '../modules/hocon/routes.js';

describe('plan routes: bad input', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await app.register(hoconRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('execute rejects a JSON plan without nodes with a validation error', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/plans/execute', payload: { plan: { name: 'x' } } });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error).toBe('Validation failed');
    expect(body.errors.join(' ')).toContain('nodes');
    expect(JSON.stringify(body)).not.toContain('not iterable');
  });

  it('validate reports a JSON plan without nodes as invalid', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/plans/validate', payload: { plan: { name: 'x' } } });
    expect(res.statusCode).toBe(400);
    expect(res.json().valid).toBe(false);
  });
});
