import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../server.js';

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  body: any;
}

const calls: Call[] = [];
let statusPolls = 0;
let failRunList = false;
let api: Server;
let apiUrl: string;

function send(res: ServerResponse, status: number, body: unknown, type = 'application/json') {
  res.writeHead(status, { 'content-type': type });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

const HOCON = 'testcraft { plan { name = "Demo", nodes = [] } }';

function handle(call: Call, res: ServerResponse) {
  const { method, path } = call;
  if (method === 'GET' && path === '/api/v1/health') return send(res, 200, { status: 'ok' });
  if (method === 'GET' && path === '/api/v1/plans')
    return send(res, 200, { items: [{ id: 'p1', name: 'Demo' }], total: 1, page: 1, limit: 20, totalPages: 1 });
  if (method === 'GET' && path === '/api/v1/plans/p1/export')
    return send(res, 200, { id: 'p1', name: 'Demo', version: '1', hoconContent: HOCON });
  if (method === 'GET' && path === '/api/v1/plans/missing') return send(res, 404, { error: 'Test plan not found', id: 'missing' });
  if (method === 'POST' && path === '/api/v1/plans/validate')
    return send(res, 400, { valid: false, errors: ['Parse error: bad'] });
  if (method === 'GET' && path === '/api/v1/plans/executions' && failRunList)
    return send(res, 500, { error: 'store down' });
  if (method === 'GET' && path === '/api/v1/plans/executions')
    return send(res, 200, { items: [{ executionId: 'exec-1', planId: 'p1', status: 'completed' }] });
  if (method === 'POST' && path === '/api/v1/plans/execute')
    return send(res, 202, { executionId: 'exec-1', status: 'running', planName: 'Demo', nodeCount: 2 });
  if (method === 'GET' && path === '/api/v1/executions/exec-1') {
    statusPolls++;
    if (statusPolls < 3) {
      return send(res, 200, { executionId: 'exec-1', planName: 'Demo', status: 'running', results: [] });
    }
    return send(res, 200, {
      executionId: 'exec-1',
      planName: 'Demo',
      status: 'completed',
      result: 'failed',
      totalTests: 2,
      passed: 1,
      failed: 1,
      skipped: 0,
      duration: 12,
      results: [
        { nodeId: 'step-1', nodeName: 'ok', nodeType: 'http-request', status: 'passed', assertions: [] },
        {
          nodeId: 'step-2',
          nodeName: 'bad',
          nodeType: 'http-request',
          status: 'failed',
          error: 'status = 200: expected 200',
          assertions: [{ name: 'status = 200', passed: false, message: 'expected 200' }],
        },
      ],
    });
  }
  if (method === 'GET' && path === '/api/v1/executions/exec-1/report')
    return send(res, 200, '# Report', 'text/markdown; charset=utf-8');
  return send(res, 404, { error: `no fake route for ${method} ${path}` });
}

beforeAll(async () => {
  api = createHttpServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fake');
      const call: Call = {
        method: req.method ?? 'GET',
        path: url.pathname,
        query: url.searchParams,
        headers: req.headers,
        body: raw ? JSON.parse(raw) : undefined,
      };
      calls.push(call);
      handle(call, res);
    });
  });
  await new Promise<void>((done) => api.listen(0, '127.0.0.1', done));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((done) => api.close(done));
});

afterEach(() => {
  calls.length = 0;
  statusPolls = 0;
  failRunList = false;
});

async function connect(url = apiUrl) {
  const server = createServer({ apiUrl: url, apiKey: 'secret-key', pollIntervalMs: 10 });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

function textOf(result: any): string {
  return result.content[0].text;
}

describe('testcraft MCP server', () => {
  it('lists every tool', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [
        'cancel_run',
        'get_plan',
        'get_run_report',
        'get_run_status',
        'import_hocon',
        'import_jmx',
        'list_node_types',
        'list_plans',
        'list_runs',
        'run_plan',
        'test_node',
        'testcraft_health',
        'validate_plan',
      ].sort(),
    );
  });

  it('run_plan with wait polls the status until the run ends', async () => {
    const client = await connect();
    const result: any = await client.callTool({ name: 'run_plan', arguments: { planId: 'p1', variables: { a: '1' } } });
    expect(result.isError).toBeFalsy();
    const summary = JSON.parse(textOf(result));
    expect(statusPolls).toBe(3);
    expect(summary).toMatchObject({ executionId: 'exec-1', status: 'completed', result: 'failed', failed: 1 });
    expect(summary.failedSteps).toEqual([
      {
        nodeName: 'bad',
        nodeType: 'http-request',
        error: 'status = 200: expected 200',
        failedAssertions: [{ name: 'status = 200', message: 'expected 200' }],
        count: 1,
        firstNodeId: 'step-2',
      },
    ]);
    const execute = calls.find((call) => call.path === '/api/v1/plans/execute');
    expect(execute?.body).toEqual({ planId: 'p1', variables: { a: '1' } });
    expect(execute?.headers['x-api-key']).toBe('secret-key');

    const runs: any = await client.callTool({ name: 'list_runs', arguments: {} });
    const listed = JSON.parse(textOf(runs));
    expect(listed.runsStartedThisSession[0].executionId).toBe('exec-1');
    expect(listed.runs).toEqual([{ executionId: 'exec-1', planId: 'p1', status: 'completed' }]);
  });

  it('run_plan with wait=false returns the executionId without polling', async () => {
    const client = await connect();
    const result: any = await client.callTool({
      name: 'run_plan',
      arguments: { hoconContent: HOCON, wait: false },
    });
    expect(JSON.parse(textOf(result)).executionId).toBe('exec-1');
    expect(statusPolls).toBe(0);
  });

  it('returns API errors as isError with status and body', async () => {
    const client = await connect();
    const result: any = await client.callTool({ name: 'get_plan', arguments: { id: 'missing' } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('HTTP 404');
    expect(textOf(result)).toContain('Test plan not found');
  });

  it('reports an unreachable API with its URL', async () => {
    const client = await connect('http://127.0.0.1:1');
    const result: any = await client.callTool({ name: 'testcraft_health', arguments: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('unreachable at http://127.0.0.1:1');
  });

  it('list_runs is an error when the API fails and this session started no runs', async () => {
    const client = await connect('http://127.0.0.1:1');
    const result: any = await client.callTool({ name: 'list_runs', arguments: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('unreachable at http://127.0.0.1:1');
  });

  it('list_runs keeps session runs and says the server list failed', async () => {
    failRunList = true;
    const client = await connect();
    await client.callTool({ name: 'run_plan', arguments: { planId: 'p1', wait: false } });
    const result: any = await client.callTool({ name: 'list_runs', arguments: {} });
    expect(result.isError).toBeFalsy();
    const listed = JSON.parse(textOf(result));
    expect(listed.runsStartedThisSession[0].executionId).toBe('exec-1');
    expect(listed.runs).toBeNull();
    expect(listed.serverRunsError).toMatch(/only runs started in this session are shown: .*HTTP 500/);
  });

  it('treats a 400 validation response as a result, not an error', async () => {
    const client = await connect();
    const result: any = await client.callTool({ name: 'validate_plan', arguments: { hoconContent: 'x' } });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(textOf(result)).valid).toBe(false);
  });

  it('returns a text report', async () => {
    const client = await connect();
    const result: any = await client.callTool({
      name: 'get_run_report',
      arguments: { executionId: 'exec-1', format: 'markdown' },
    });
    expect(textOf(result)).toBe('# Report');
    expect(calls.at(-1)?.query.get('format')).toBe('markdown');
  });

  it('serves plan HOCON as a resource', async () => {
    const client = await connect();
    const { resources } = await client.listResources();
    expect(resources.map((resource) => resource.uri)).toContain('testcraft://plans/p1');
    const read = await client.readResource({ uri: 'testcraft://plans/p1' });
    expect((read.contents[0] as { text: string }).text).toBe(HOCON);
  });
});
