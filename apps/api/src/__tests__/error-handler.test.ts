import { describe, it, expect, vi } from 'vitest';
import fastify from 'fastify';
import { errorHandlerPlugin, AppError } from '../common/error-handler.js';
import { z } from 'zod';

describe('ErrorHandlerPlugin', () => {
  const createApp = async () => {
    const app = fastify();
    await errorHandlerPlugin(app);
    
    app.get('/error/app', async () => {
      throw new AppError(400, 'Bad request message', 'CUSTOM_CODE', { detail: 'some-detail' });
    });

    app.get('/error/zod', async () => {
      throw new z.ZodError([
        { path: ['email'], message: 'Invalid email', code: 'invalid_string', validation: 'email' }
      ]);
    });

    app.get('/error/unknown', async () => {
      throw new Error('Unknown error');
    });

    app.get('/error/429', async (request, reply) => {
      const err = new Error('Rate limit exceeded') as any;
      err.statusCode = 429;
      throw err;
    });

    return app;
  };

  it('should handle AppError correctly', async () => {
    const app = await createApp();
    const response = await app.inject({
      method: 'GET',
      url: '/error/app'
    });

    expect(response.statusCode).toBe(400);
    const body = JSON.parse(response.body);
    expect(body.code).toBe('CUSTOM_CODE');
    expect(body.message).toBe('Bad request message');
    expect(body.details).toEqual({ detail: 'some-detail' });
  });

  it('should handle ZodError correctly', async () => {
    const app = await createApp();
    const response = await app.inject({
      method: 'GET',
      url: '/error/zod'
    });

    expect(response.statusCode).toBe(400);
    const body = JSON.parse(response.body);
    expect(body.code).toBe('VALIDATION_ERROR');
    expect(body.message).toBe('Validation failed');
    expect(body.details).toBeInstanceOf(Array);
  });

  it('should handle unknown errors as 500', async () => {
    const app = await createApp();
    const response = await app.inject({
      method: 'GET',
      url: '/error/unknown'
    });

    expect(response.statusCode).toBe(500);
    const body = JSON.parse(response.body);
    expect(body.code).toBe('INTERNAL_ERROR');
    expect(body.message).toMatch(/^An unexpected error occurred \(request .+\)$/);
    expect(body.message).not.toContain('Unknown error');
    expect(body).toMatchObject({ statusCode: 500, error: 'Internal Server Error' });
  });

  it('should handle 429 status code', async () => {
    const app = await createApp();
    const response = await app.inject({
      method: 'GET',
      url: '/error/429'
    });

    expect(response.statusCode).toBe(429);
    const body = JSON.parse(response.body);
    expect(body.code).toBe('RATE_LIMIT_EXCEEDED');
  });

  it('should handle non-existent routes with 404', async () => {
    const app = await createApp();
    const response = await app.inject({
      method: 'GET',
      url: '/non-existent'
    });

    expect(response.statusCode).toBe(404);
    const body = JSON.parse(response.body);
    expect(body.code).toBe('NOT_FOUND');
    expect(body.message).toContain('not found');
  });
});
