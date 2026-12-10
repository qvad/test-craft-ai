/**
 * Round 7 MCP fixes: the -32002 message without a doubled "MCP error" prefix, and the D-11/D-12
 * protocol edges of SDK 1.32 McpServer: unknown tool as -32602, invalid params without a zod
 * dump, cursors refused, listChanged false, -32700/-32600 for malformed frames, and the close
 * line for an oversized message.
 */
import { spawn } from 'node:child_process';
import { createServer as createHttpServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { createServer, protocolError } from '../server.js';

let route: (path: string, res: ServerResponse) => void = () => undefined;
/** Every request the fake API received in the current test. */
let requests: Array<{ method: string; path: string; body: string }> = [];
let api: Server;
let apiUrl: string;

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  api = createHttpServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://fake').pathname;
      requests.push({ method: req.method ?? 'GET', path, body });
      route(path, res);
      if (!res.headersSent) send(res, 404, { error: 'no fake route' });
    });
  });
  await new Promise<void>((done) => api.listen(0, '127.0.0.1', done));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((done) => api.close(done));
});

afterEach(() => {
  route = () => undefined;
  requests = [];
});

async function connect() {
  const server = createServer({ apiUrl, apiKey: 'k', pollIntervalMs: 10 });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

/** A connected server and a raw client side: send JSON-RPC frames, read the replies. */
async function raw() {
  const server = createServer({ apiUrl, apiKey: 'k' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const replies: any[] = [];
  clientTransport.onmessage = (message) => void replies.push(message);
  await clientTransport.start();
  const request = async (message: object) => {
    const before = replies.length;
    await clientTransport.send({ jsonrpc: '2.0', ...message } as JSONRPCMessage);
    const deadline = Date.now() + 2000;
    while (replies.length === before && Date.now() < deadline) await new Promise((done) => setTimeout(done, 5));
    return replies[before];
  };
  await request({ id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  return request;
}

describe('MCP error -32002 prefix', () => {
  it('the client sees the prefix once', async () => {
    route = (path, res) => {
      if (path === '/api/v1/plans/nope/export') send(res, 404, { error: 'Test plan not found' });
    };
    const client = await connect();
    const error: any = await client.readResource({ uri: 'testcraft://plans/nope' }).catch((err) => err);
    expect(error.code).toBe(-32002);
    expect(error.message).toBe('MCP error -32002: Resource not found: testcraft://plans/nope');
  });

  it('protocolError keeps the plain message and the code', () => {
    const error = protocolError(-32002, 'Resource not found: x');
    expect(error.message).toBe('Resource not found: x');
    expect(error.code).toBe(-32002);
  });

  it('an SDK error (resource URI that matches no template) also has the prefix once', async () => {
    const client = await connect();
    const error: any = await client.readResource({ uri: 'other://thing' }).catch((err) => err);
    expect(error.code).toBe(-32602);
    expect(error.message).toBe('MCP error -32602: Resource other://thing not found');
  });
});

describe('D-11: protocol edges', () => {
  it('an unknown tool is JSON-RPC -32602, not a tool result', async () => {
    const client = await connect();
    const error: any = await client.callTool({ name: 'no_such_tool', arguments: {} }).catch((err) => err);
    expect(error.code).toBe(-32602);
    expect(error.message).toBe('MCP error -32602: Unknown tool: no_such_tool. Call tools/list for the tool names.');
  });

  it('a known tool still runs', async () => {
    route = (path, res) => {
      if (path === '/api/v1/test/node-types') send(res, 200, { samplers: ['http-request'] });
    };
    const client = await connect();
    const result: any = await client.callTool({ name: 'list_node_types', arguments: {} });
    expect(result.isError).toBeFalsy();
  });

  it('initialize without protocolVersion is -32602 with one short line', async () => {
    const server = createServer({ apiUrl });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const replies: any[] = [];
    clientTransport.onmessage = (message) => void replies.push(message);
    await clientTransport.start();
    await clientTransport.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities: {}, clientInfo: { name: 't', version: '0' } } } as JSONRPCMessage);
    await new Promise((done) => setTimeout(done, 50));
    expect(replies).toHaveLength(1);
    expect(replies[0].id).toBe(1);
    expect(replies[0].error.code).toBe(-32602);
    expect(replies[0].error.message).toMatch(/^Invalid params for initialize: params\.protocolVersion: /);
    expect(replies[0].error.message).not.toContain('\n');
  });

  it('tools/call without a name is -32602 without a zod dump', async () => {
    const request = await raw();
    const reply = await request({ id: 2, method: 'tools/call', params: { arguments: {} } });
    expect(reply.error.code).toBe(-32602);
    expect(reply.error.message).toMatch(/^Invalid params for tools\/call: params\.name: /);
    expect(reply.error.message).not.toContain('\n');
  });

  it('a cursor on a list method is -32602', async () => {
    const request = await raw();
    for (const method of ['tools/list', 'resources/list', 'resources/templates/list']) {
      const reply = await request({ id: 3, method, params: { cursor: 'x' } });
      expect(reply.error?.code, method).toBe(-32602);
      expect(reply.error.message).toContain('issues no cursors');
    }
    const plain = await request({ id: 4, method: 'tools/list', params: {} });
    expect(plain.result.tools.length).toBeGreaterThan(0);
  });

  it('capabilities say listChanged false', async () => {
    const client = await connect();
    expect(client.getServerCapabilities()?.tools).toEqual({ listChanged: false });
    expect(client.getServerCapabilities()?.resources).toEqual({ listChanged: false });
  });
});

describe('D-11, D-12: the stdio process', () => {
  const indexTs = fileURLToPath(new URL('../index.ts', import.meta.url));
  const appDir = fileURLToPath(new URL('../..', import.meta.url));

  function start() {
    const child = spawn(process.execPath, ['--import', 'tsx', indexTs], {
      cwd: appDir,
      env: { ...process.env, TESTCRAFT_API_URL: apiUrl, TESTCRAFT_API_KEY: 'k' },
    });
    let stderr = '';
    let stdout = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stdin.on('error', () => undefined);
    const exited = new Promise<number | null>((done) => child.on('exit', (code) => done(code)));
    const lines = () => stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    return { child, stderr: () => stderr, lines, exited };
  }

  const initialize = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } })}\n`;

  it('answers malformed frames with -32700 or -32600 and keeps working', async () => {
    const { child, stderr, lines, exited } = start();
    child.stdin.write(initialize);
    child.stdin.write('this is not json\n');
    child.stdin.write('[{"jsonrpc":"2.0","id":5,"method":"ping"}]\n');
    child.stdin.write('{"jsonrpc":"2.0","id":null,"method":"ping"}\n');
    child.stdin.write('{"id":6,"method":"ping"}\n');
    child.stdin.write('{"jsonrpc":"2.0","id":7,"method":"ping"}\n');
    const deadline = Date.now() + 15_000;
    while (!lines().some((line) => line.id === 7) && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
    child.stdin.end();
    await exited;
    const replies = lines();
    const errors = replies.filter((line) => line.error).map((line) => line.error.code);
    expect(errors).toEqual([-32700, -32600, -32600, -32600]);
    for (const line of replies.filter((reply) => reply.error)) expect(line.id).toBeUndefined();
    expect(replies.find((line) => line.id === 7)?.result).toEqual({});
    // stderr gets one line per bad frame, not a zod dump
    expect(stderr()).toContain('testcraft-mcp: Invalid Request: the frame is not one JSON-RPC 2.0 request');
    expect(stderr()).not.toContain('invalid_union');
  }, 20_000);

  it('an oversized message closes the transport with an explicit reason', async () => {
    const { child, stderr, exited } = start();
    child.stdin.write(initialize);
    child.stdin.write(Buffer.alloc(11 * 1024 * 1024, 'a'));
    expect(await exited).toBe(0);
    expect(stderr()).toContain(
      'testcraft-mcp: transport closed (a message is over the 10 MB limit: ReadBuffer exceeded maximum size of 10485760 bytes; pass large plans with filePath)',
    );
  }, 20_000);
});

// ---------------------------------------------------------------- round 7 part 2

describe('C-7: cancel_run and the teardown', () => {
  it('sends an empty body by default and passes the teardown reply through', async () => {
    const reply = {
      executionId: 'exec-1',
      status: 'teardown',
      message: 'Teardown is running; send {"force": true} to stop it',
    };
    route = (path, res) => {
      if (path === '/api/v1/executions/exec-1/cancel') send(res, 202, reply);
    };
    const client = await connect();
    const result: any = await client.callTool({ name: 'cancel_run', arguments: { executionId: 'exec-1' } });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text)).toEqual(reply);
    expect(requests.map((r) => [r.method, r.path, JSON.parse(r.body)])).toEqual([['POST', '/api/v1/executions/exec-1/cancel', {}]]);
  });

  it('force=true sends {"force": true}', async () => {
    route = (path, res) => {
      if (path === '/api/v1/executions/exec-1/cancel') send(res, 202, { executionId: 'exec-1', status: 'cancelling' });
    };
    const client = await connect();
    const result: any = await client.callTool({ name: 'cancel_run', arguments: { executionId: 'exec-1', force: true } });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(requests[0].body)).toEqual({ force: true });
  });

  it('the tool description explains the teardown reply and force', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const cancel = tools.find((tool) => tool.name === 'cancel_run');
    expect(cancel?.description).toContain('a repeated cancel does not stop the teardown');
    expect(cancel?.description).toContain('force=true stops the teardown too');
    expect(Object.keys((cancel?.inputSchema as any).properties)).toEqual(['executionId', 'force']);
  });
});

describe('counting rule: skipped and transactions in the run summary', () => {
  const status = {
    executionId: 'exec-tc',
    status: 'completed',
    result: 'success',
    totalTests: 4,
    passed: 4,
    failed: 0,
    skipped: 2,
    transactions: 1,
    duration: 12,
    results: [],
  };

  it('get_run_status gives skipped and transactions next to totalTests', async () => {
    route = (path, res) => {
      if (path === '/api/v1/executions/exec-tc') send(res, 200, status);
    };
    const client = await connect();
    const result: any = await client.callTool({ name: 'get_run_status', arguments: { executionId: 'exec-tc' } });
    expect(JSON.parse(result.content[0].text)).toMatchObject({ totalTests: 4, passed: 4, skipped: 2, transactions: 1 });
  });

  it('run_plan gives them too, and leaves transactions out when the run has none', async () => {
    const { transactions: _omit, ...noTransactions } = status;
    route = (path, res) => {
      if (path === '/api/v1/plans/execute') send(res, 202, { executionId: 'exec-tc' });
      if (path === '/api/v1/executions/exec-tc') send(res, 200, noTransactions);
    };
    const client = await connect();
    const result: any = await client.callTool({ name: 'run_plan', arguments: { hoconContent: 'x' } });
    const summary = JSON.parse(result.content[0].text);
    expect(summary).toMatchObject({ totalTests: 4, skipped: 2 });
    expect('transactions' in summary).toBe(false);
  });

  it('the status text says what totalTests counts', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const description = tools.find((tool) => tool.name === 'get_run_status')?.description ?? '';
    expect(description).toContain('totalTests counts samples: skipped steps and transaction-controller parents are not in it');
  });
});

describe('D-14: the flat API error shape reaches the agent', () => {
  it('error, message and code are in the tool error text', async () => {
    route = (path, res) => {
      if (path === '/api/v1/plans/validate') {
        send(res, 415, {
          statusCode: 415,
          error: 'Unsupported Media Type',
          message: 'Unsupported Media Type: text/plain',
          code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE',
        });
      }
    };
    const client = await connect();
    const result: any = await client.callTool({ name: 'validate_plan', arguments: { hoconContent: 'x' } });
    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text).toContain('HTTP 415 POST /api/v1/plans/validate');
    expect(text).toContain('"message":"Unsupported Media Type: text/plain"');
    expect(text).toContain('"code":"FST_ERR_CTP_INVALID_MEDIA_TYPE"');
  });

  it('a 403 in the flat shape still gets the scope hint', async () => {
    route = (path, res) => {
      if (path === '/api/v1/executions/exec-1/cancel') {
        send(res, 403, { statusCode: 403, error: 'Forbidden', message: 'Insufficient permissions. Required scope: execute', code: 'FORBIDDEN' });
      }
    };
    const client = await connect();
    const result: any = await client.callTool({ name: 'cancel_run', arguments: { executionId: 'exec-1' } });
    expect(result.content[0].text).toContain('lacks the "execute" scope');
  });
});
