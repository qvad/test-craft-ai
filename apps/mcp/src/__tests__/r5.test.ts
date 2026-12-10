/**
 * Round 5 MCP fixes: B-5 resources/list with a null plan description,
 * B-14 run_plan waits until the deadline instead of stopping one poll interval early.
 */
import { createServer as createHttpServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../server.js';

let api: Server;
let apiUrl: string;
let statusPolls = 0;

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  api = createHttpServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://fake').pathname;
      if (req.method === 'GET' && path === '/api/v1/plans') {
        // The database returns null for a plan without a description
        return send(res, 200, { items: [{ id: 'p1', name: 'Demo', description: null }, { id: 'p2', name: null, description: 'D' }] });
      }
      if (req.method === 'POST' && path === '/api/v1/plans/execute') {
        return send(res, 202, { executionId: 'exec-slow', status: 'running', planName: 'Slow', nodeCount: 1 });
      }
      if (req.method === 'GET' && path === '/api/v1/executions/exec-slow') {
        statusPolls++;
        return send(res, 200, { executionId: 'exec-slow', planName: 'Slow', status: 'running', results: [] });
      }
      return send(res, 404, { error: `no fake route for ${req.method} ${path}` });
    });
  });
  await new Promise<void>((done) => api.listen(0, '127.0.0.1', done));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((done) => api.close(done));
});

async function connect(pollIntervalMs: number) {
  const server = createServer({ apiUrl, apiKey: 'k', pollIntervalMs });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

describe('r5 MCP fixes', () => {
  it('B-5: resources/list works when a plan has a null description or name', async () => {
    const client = await connect(10);
    const { resources } = await client.listResources();
    const p1 = resources.find((resource) => resource.uri === 'testcraft://plans/p1');
    const p2 = resources.find((resource) => resource.uri === 'testcraft://plans/p2');
    expect(p1).toMatchObject({ name: 'Demo' });
    expect(p1?.description).toBeUndefined();
    expect(p2).toMatchObject({ name: 'p2', description: 'D' });
  });

  it('B-14: run_plan polls until timeoutSec has passed, with a shortened last sleep', async () => {
    statusPolls = 0;
    const client = await connect(700);
    const started = Date.now();
    const result: any = await client.callTool({ name: 'run_plan', arguments: { hoconContent: 'testcraft { plan { name = "Slow", nodes = [] } }', timeoutSec: 1 },
    });
    const elapsed = Date.now() - started;
    const summary = JSON.parse(result.content[0].text);
    expect(summary.timedOut).toBe(true);
    // Polls at about 0 ms, 700 ms and 1000 ms (the last sleep is 300 ms, not 700 ms)
    expect(elapsed).toBeGreaterThanOrEqual(990);
    expect(elapsed).toBeLessThan(1500);
    expect(statusPolls).toBe(3);
  });
});
