import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { aiRoutes } from '../modules/ai/routes.js';
import { config } from '../config/index.js';

const original = { ...config.ai };

describe('AI routes', () => {
  let app: FastifyInstance;
  let provider: http.Server;
  let providerUrl = '';
  let lastBody: any = null;
  let failNext = false;

  beforeAll(async () => {
    provider = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        lastBody = JSON.parse(raw);
        if (failNext) {
          failNext = false;
          res.writeHead(500, { 'content-type': 'text/plain' }).end('boom');
          return;
        }
        const last = lastBody.messages[lastBody.messages.length - 1];
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: `echo: ${last.content}` } }] }),
        );
      });
    });
    await new Promise<void>((r) => provider.listen(0, '127.0.0.1', r));
    providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;

    app = Fastify();
    await app.register(aiRoutes, { prefix: '/api/v1/ai' });
    await app.ready();
  });

  afterEach(() => {
    Object.assign(config.ai, original);
  });

  afterAll(async () => {
    await app.close();
    await new Promise<void>((r) => provider.close(() => r()));
  });

  it('reports unconfigured and refuses chat with 503', async () => {
    Object.assign(config.ai, { provider: 'anthropic', apiKey: '', baseUrl: '' });
    const status = await app.inject({ method: 'GET', url: '/api/v1/ai/status' });
    expect(status.json()).toEqual({ configured: false });

    const chat = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/chat',
      payload: { messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(chat.statusCode).toBe(503);
  });

  it('round-trips through an OpenAI-compatible server', async () => {
    Object.assign(config.ai, { provider: 'openai', apiKey: '', baseUrl: providerUrl, model: 'local-model' });

    const status = await app.inject({ method: 'GET', url: '/api/v1/ai/status' });
    expect(status.json()).toEqual({ configured: true, provider: 'openai', model: 'local-model' });

    const chat = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/chat',
      payload: { system: 'be brief', messages: [{ role: 'user', content: 'ping' }], maxTokens: 50 },
    });
    expect(chat.statusCode).toBe(200);
    expect(chat.json()).toEqual({ content: 'echo: ping', model: 'local-model', provider: 'openai' });
    expect(lastBody.model).toBe('local-model');
    expect(lastBody.max_tokens).toBe(50);
    expect(lastBody.messages[0]).toEqual({ role: 'system', content: 'be brief' });
  });

  it('returns 400 for a bad body and 502 when the provider fails', async () => {
    Object.assign(config.ai, { provider: 'openai', apiKey: '', baseUrl: providerUrl, model: 'local-model' });

    const bad = await app.inject({ method: 'POST', url: '/api/v1/ai/chat', payload: { messages: [] } });
    expect(bad.statusCode).toBe(400);

    failNext = true;
    const failed = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/chat',
      payload: { messages: [{ role: 'user', content: 'ping' }] },
    });
    expect(failed.statusCode).toBe(502);
    expect(failed.json().error).toContain('HTTP 500');
  });
});
