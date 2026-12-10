/**
 * POST /executions: a missing body is a 400, and an orchestrator error leaves the
 * stored execution failed (not running).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../modules/containers/orchestrator.js', () => ({
  orchestrator: {
    executeWithWarmPool: vi.fn().mockRejectedValue(new Error('No active cluster!')),
    executeWithNewPod: vi.fn().mockRejectedValue(new Error('No active cluster!')),
  },
}));

const { executionRoutes } = await import('../modules/execution/routes.js');

describe('execution routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await app.register(executionRoutes, { prefix: '/api/v1/executions' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('POST without a body is a 400 validation error', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/executions' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('Validation error');
  });

  it('an orchestrator error marks the stored execution failed with completedAt', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/executions',
      payload: { language: 'python', code: 'raise SystemExit(3)', timeout: 10 },
    });
    expect(res.statusCode).toBe(500);

    const list = (await app.inject({ method: 'GET', url: '/api/v1/executions' })).json().executions;
    expect(list).toHaveLength(1);
    const status = (await app.inject({ method: 'GET', url: `/api/v1/executions/${list[0].executionId}` })).json();
    expect(status.status).toBe('failed');
    expect(status.completedAt).toBeTruthy();
    expect(status.result.error).toBe('No active cluster!');
  });
});
