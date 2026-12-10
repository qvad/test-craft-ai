/**
 * Round 6 MCP fixes: D-1 CSV files keyed by path, D-2 status/result vocabulary and the result
 * filter, D-3 progress, cancellation and the 50 s default wait, D-4 exit on stdin EOF, D-5 output
 * size, D-6 health checks the key, D-9 strict arguments, D-10 resource errors, D-11/D-12 stderr
 * logging, D-13 test_node errors, D-14 annotations.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer, csvFileKey } from '../server.js';

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  body: any;
}

type Route = (call: Call, res: ServerResponse) => boolean | void;

const calls: Call[] = [];
let route: Route = () => false;
let api: Server;
let apiUrl: string;
let dir: string;

function send(res: ServerResponse, status: number, body: unknown, type = 'application/json') {
  res.writeHead(status, { 'content-type': type });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tc-mcp-r6-'));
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
      if (route(call, res) !== false && res.headersSent) return;
      if (!res.headersSent) send(res, 404, { error: `no fake route for ${call.method} ${call.path}` });
    });
  });
  await new Promise<void>((done) => api.listen(0, '127.0.0.1', done));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((done) => api.close(done));
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  calls.length = 0;
  route = () => false;
});

async function connect(options: { apiKey?: string | null; pollIntervalMs?: number } = {}) {
  const server = createServer({
    apiUrl,
    apiKey: options.apiKey === null ? undefined : (options.apiKey ?? 'k'),
    pollIntervalMs: options.pollIntervalMs ?? 10,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

const json = (result: any) => JSON.parse(result.content[0].text);
const started = { executionId: 'exec-r6', status: 'running', planName: 'P', nodeCount: 1 };
const HOCON = 'testcraft { plan { name = "P", nodes = [] } }';

describe('D-1: CSV files are keyed by the path as given', () => {
  it('sends both files with the same basename under their own paths', async () => {
    mkdirSync(join(dir, 'data/a'), { recursive: true });
    mkdirSync(join(dir, 'data/b'), { recursive: true });
    writeFileSync(join(dir, 'data/a/users.csv'), 'alice\n');
    writeFileSync(join(dir, 'data/b/users.csv'), 'bob\n');
    route = (call, res) => {
      if (call.path === '/api/v1/plans/import-jmx') send(res, 201, { id: 'p1', warnings: [] });
    };
    const client = await connect();
    const a = join(dir, 'data/a/users.csv');
    const b = join(dir, 'data/b/users.csv');
    const result: any = await client.callTool({ name: 'import_jmx', arguments: { jmxContent: '<x/>', csvFiles: [a, b] } });
    expect(result.isError).toBeFalsy();
    const body = calls.find((call) => call.path === '/api/v1/plans/import-jmx')?.body;
    expect(body.files).toEqual({ [a]: 'alice\n', [b]: 'bob\n' });
  });

  it('writes \\ as / and refuses a path listed twice', async () => {
    expect(csvFileKey('data\\a\\users.csv')).toBe('data/a/users.csv');
    const client = await connect();
    const a = join(dir, 'data/a/users.csv');
    const result: any = await client.callTool({ name: 'import_jmx', arguments: { jmxContent: '<x/>', csvFiles: [a, a] } });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(`csvFiles lists ${a} twice.`);
    expect(calls.some((call) => call.path === '/api/v1/plans/import-jmx')).toBe(false);
  });
});

describe('D-2: status, result and reason', () => {
  const items = [
    { executionId: 'r1', status: 'completed', result: 'success' },
    { executionId: 'r2', status: 'completed', result: 'failed', reason: '1 of 1 steps failed' },
    { executionId: 'r3', status: 'failed', result: 'error', reason: 'too many threads' },
  ];

  it('list_runs result=failed returns runs whose tests failed', async () => {
    route = (call, res) => {
      if (call.path === '/api/v1/plans/executions') send(res, 200, { items });
    };
    const client = await connect();
    const failedTests = json(await client.callTool({ name: 'list_runs', arguments: { result: 'failed' } }));
    expect(failedTests.runs.map((run: any) => run.executionId)).toEqual(['r2']);
    const lifecycle = json(await client.callTool({ name: 'list_runs', arguments: { status: 'failed' } }));
    expect(lifecycle.runs.map((run: any) => run.executionId)).toEqual(['r3']);
  });

  it('list_runs returns 20 runs by default, limit changes it, totalMatching counts all', async () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ executionId: `m${i}`, status: 'completed', result: 'success' }));
    route = (call, res) => {
      if (call.path === '/api/v1/plans/executions') send(res, 200, { items: many });
    };
    const client = await connect();
    const byDefault = json(await client.callTool({ name: 'list_runs', arguments: {} }));
    expect(byDefault.runs).toHaveLength(20);
    expect(byDefault.runs[0].executionId).toBe('m0');
    expect(byDefault.totalMatching).toBe(150);
    const five = json(await client.callTool({ name: 'list_runs', arguments: { limit: 5 } }));
    expect(five.runs.map((run: any) => run.executionId)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4']);
    const bad: any = await client.callTool({ name: 'list_runs', arguments: { limit: 0 } });
    expect(bad.isError).toBe(true);
  });

  it('every tool that returns status explains status and result', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    for (const name of ['list_runs', 'get_run_status', 'run_plan']) {
      const description = tools.find((tool) => tool.name === name)?.description ?? '';
      expect(description, name).toContain('To find runs with failing tests, filter result=failed.');
      expect(description, name).toContain('reason explains any result other than success');
    }
  });

  it('run_plan passes reason and is an error only when result is error', async () => {
    let result = 'failed';
    route = (call, res) => {
      if (call.path === '/api/v1/plans/execute') send(res, 202, started);
      if (call.path === '/api/v1/executions/exec-r6') {
        send(res, 200, { executionId: 'exec-r6', status: result === 'error' ? 'failed' : 'completed', result, reason: `why ${result}`, planVersion: 3, results: [] });
      }
    };
    const client = await connect();
    const failed: any = await client.callTool({ name: 'run_plan', arguments: { hoconContent: HOCON } });
    expect(failed.isError).toBeFalsy();
    expect(json(failed)).toMatchObject({ result: 'failed', reason: 'why failed', planVersion: 3 });
    result = 'error';
    const error: any = await client.callTool({ name: 'run_plan', arguments: { hoconContent: HOCON } });
    expect(error.isError).toBe(true);
    expect(json(error)).toMatchObject({ result: 'error', reason: 'why error' });
  });
});

describe('D-3: run_plan progress, cancellation and default wait', () => {
  it('sends progress notifications when the request has a progress token', async () => {
    let polls = 0;
    route = (call, res) => {
      if (call.path === '/api/v1/plans/execute') send(res, 202, started);
      if (call.path === '/api/v1/executions/exec-r6') {
        polls++;
        send(res, 200, polls < 4
          ? { executionId: 'exec-r6', status: 'running', passed: polls, failed: 0, skipped: 0, results: [] }
          : { executionId: 'exec-r6', status: 'completed', result: 'success', results: [] });
      }
    };
    const client = await connect();
    const progress: any[] = [];
    await client.callTool({ name: 'run_plan', arguments: { hoconContent: HOCON } }, undefined, {
      onprogress: (p) => progress.push(p),
    });
    expect(progress).toEqual([
      { progress: 1, message: 'running: 1 steps done' },
      { progress: 2, message: 'running: 2 steps done' },
      { progress: 3, message: 'running: 3 steps done' },
    ]);
  });

  it('a cancelled request stops polling and cancels the run', async () => {
    let polls = 0;
    route = (call, res) => {
      if (call.path === '/api/v1/plans/execute') send(res, 202, started);
      if (call.path === '/api/v1/executions/exec-r6') {
        polls++;
        send(res, 200, { executionId: 'exec-r6', status: 'running', results: [] });
      }
      if (call.path === '/api/v1/executions/exec-r6/cancel') send(res, 202, { executionId: 'exec-r6', status: 'cancelling' });
    };
    const client = await connect({ pollIntervalMs: 50 });
    const controller = new AbortController();
    const call = client.callTool({ name: 'run_plan', arguments: { hoconContent: HOCON } }, undefined, { signal: controller.signal });
    await new Promise((done) => setTimeout(done, 200));
    controller.abort();
    await expect(call).rejects.toThrow();
    await new Promise((done) => setTimeout(done, 300));
    expect(calls.filter((c) => c.path === '/api/v1/executions/exec-r6/cancel')).toHaveLength(1);
    const pollsAfterCancel = polls;
    await new Promise((done) => setTimeout(done, 300));
    expect(polls).toBe(pollsAfterCancel);
  });

  it('the default wait is 50 s and the timeout note keeps the executionId', async () => {
    route = (call, res) => {
      if (call.path === '/api/v1/plans/execute') send(res, 202, started);
      if (call.path === '/api/v1/executions/exec-r6') send(res, 200, { executionId: 'exec-r6', status: 'running', results: [] });
    };
    const client = await connect();
    const { tools } = await client.listTools();
    const runPlan = tools.find((tool) => tool.name === 'run_plan') as any;
    expect(runPlan.inputSchema.properties.timeoutSec.description).toContain('default 50');
    const result = json(await client.callTool({ name: 'run_plan', arguments: { hoconContent: HOCON, timeoutSec: 1 } }));
    expect(result).toMatchObject({ executionId: 'exec-r6', timedOut: true });
    expect(result.note).toBe('Still running after 1 s. Call get_run_status with this executionId; run_plan again would start a second run');
  });
});

describe('D-5: output size', () => {
  it('get_run_report defaults to markdown and cuts text at maxChars', async () => {
    route = (call, res) => {
      if (call.path === '/api/v1/executions/exec-r6/report') send(res, 200, 'x'.repeat(500), 'text/markdown');
    };
    const client = await connect();
    const result: any = await client.callTool({ name: 'get_run_report', arguments: { executionId: 'exec-r6', maxChars: 100 } });
    expect(calls.at(-1)?.query.get('format')).toBe('markdown');
    expect(result.content[0].text).toBe('x'.repeat(100));
    expect(result.content[1].text).toBe(
      'Truncated: the output is 500 characters; showing the first 100. Use format=markdown or csv, or raise maxChars.',
    );
  });

  it('get_run_status full=true is cut at maxChars', async () => {
    route = (call, res) => {
      if (call.path === '/api/v1/executions/exec-r6') send(res, 200, { executionId: 'exec-r6', status: 'completed', results: [{ nodeId: 'n', nodeName: 'n'.repeat(300), status: 'passed' }] });
    };
    const client = await connect();
    const result: any = await client.callTool({ name: 'get_run_status', arguments: { executionId: 'exec-r6', full: true, maxChars: 50 } });
    expect(result.content[0].text).toHaveLength(50);
    expect(result.content[1].text).toMatch(/^Truncated: the output is \d+ characters; showing the first 50\./);
  });

  it('groups failed steps by node name and error, at most 20 groups', async () => {
    const results = [
      ...Array.from({ length: 500 }, (_, i) => ({ nodeId: `a~${i}`, nodeName: 'GET a', nodeType: 'http-request', status: 'failed', error: 'HTTP 500' })),
      ...Array.from({ length: 25 }, (_, i) => ({ nodeId: `b${i}`, nodeName: `b${i}`, nodeType: 'http-request', status: 'failed', error: 'boom' })),
      { nodeId: 'ok', nodeName: 'ok', nodeType: 'http-request', status: 'passed' },
    ];
    route = (call, res) => {
      if (call.path === '/api/v1/executions/exec-r6') send(res, 200, { executionId: 'exec-r6', status: 'completed', result: 'failed', failed: 525, results });
    };
    const client = await connect();
    const summary = json(await client.callTool({ name: 'get_run_status', arguments: { executionId: 'exec-r6' } }));
    expect(summary.failed).toBe(525);
    expect(summary.failedSteps).toHaveLength(20);
    expect(summary.failedSteps[0]).toEqual({ nodeName: 'GET a', nodeType: 'http-request', error: 'HTTP 500', failedAssertions: [], count: 500, firstNodeId: 'a~0' });
    expect(summary.failedStepGroupsOmitted).toBe(6);
  });
});

describe('D-6: health checks the API key', () => {
  const health = (status: number, body: unknown): Route => (call, res) => {
    if (call.path === '/api/v1/health') send(res, 200, { status: 'ok' });
    if (call.path === '/api/v1/auth/me') send(res, status, body);
  };

  it('a key the API refuses is an error with auth.status invalid', async () => {
    route = health(401, { error: 'Unauthorized', message: 'Invalid API key format' });
    const client = await connect({ apiKey: 'bogus' });
    const result: any = await client.callTool({ name: 'testcraft_health', arguments: {} });
    expect(result.isError).toBe(true);
    const body = json(result);
    expect(body.auth.status).toBe('invalid');
    expect(body.problem).toBe('The API is reachable, but every other tool will fail with HTTP 401: set TESTCRAFT_API_KEY to a valid API key');
  });

  it('no key and a 401 is auth.status missing', async () => {
    route = health(401, { error: 'Unauthorized' });
    const client = await connect({ apiKey: null });
    const result: any = await client.callTool({ name: 'testcraft_health', arguments: {} });
    expect(result.isError).toBe(true);
    expect(json(result).auth.status).toBe('missing');
  });

  it('a working key reports the user and scopes', async () => {
    route = health(200, { email: 'a@b.c', scopes: ['read'], authMethod: 'api-key' });
    const client = await connect();
    const result: any = await client.callTool({ name: 'testcraft_health', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(json(result).auth).toEqual({ status: 'ok', user: 'a@b.c', scopes: ['read'], authMethod: 'api-key' });
  });

  it('401 and 403 errors say what to do about the key', async () => {
    route = (call, res) => {
      if (call.path === '/api/v1/plans') send(res, 401, { error: 'Unauthorized' });
      if (call.path === '/api/v1/executions/x/cancel') send(res, 403, { error: 'Forbidden', message: 'Required scope: write' });
    };
    const client = await connect();
    const unauthorized: any = await client.callTool({ name: 'list_plans', arguments: {} });
    expect(unauthorized.content[0].text).toContain(' Set TESTCRAFT_API_KEY to a valid API key (create one with POST /api/v1/auth/api-keys).');
    const forbidden: any = await client.callTool({ name: 'cancel_run', arguments: { executionId: 'x' } });
    expect(forbidden.content[0].text).toContain(' The key in TESTCRAFT_API_KEY lacks the "write" scope; use a key that has it.');
  });
});

describe('D-9: unknown arguments are rejected', () => {
  it('tools/list schemas forbid additional properties', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    for (const tool of tools) expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
  });

  it('a misspelled argument is an error that names it', async () => {
    const client = await connect();
    const result: any = await client.callTool({ name: 'run_plan', arguments: { hoconContent: HOCON, timeout: 5 } });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('-32602');
    expect(result.content[0].text).toContain('timeout');
    expect(calls.some((call) => call.path === '/api/v1/plans/execute')).toBe(false);
  });
});

describe('D-10: resource errors', () => {
  it('resources/list fails when the plan list fails', async () => {
    route = (call, res) => {
      if (call.path === '/api/v1/plans') send(res, 401, { error: 'Unauthorized' });
    };
    const client = await connect();
    await expect(client.listResources()).rejects.toThrow(/Cannot list plans: HTTP 401/);
  });

  it('reading a missing plan is -32002', async () => {
    route = (call, res) => {
      if (call.path === '/api/v1/plans/nope/export') send(res, 404, { error: 'Test plan not found' });
    };
    const client = await connect();
    await expect(client.readResource({ uri: 'testcraft://plans/nope' })).rejects.toMatchObject({
      code: -32002,
      message: expect.stringContaining('Resource not found: testcraft://plans/nope'),
    });
  });
});

describe('D-13 and D-14', () => {
  it('test_node with status error is an error result', async () => {
    route = (call, res) => {
      if (call.path === '/api/v1/test/node') send(res, 200, { status: 'error', error: 'Node type "x" is not supported by TestCraft' });
    };
    const client = await connect();
    const result: any = await client.callTool({ name: 'test_node', arguments: { nodeType: 'x', config: {} } });
    expect(result.isError).toBe(true);
  });

  it('annotations describe what each tool does', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const annotations = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
    expect(annotations.import_hocon).toEqual({ destructiveHint: false, idempotentHint: false });
    expect(annotations.import_jmx).toEqual({ destructiveHint: false, idempotentHint: false });
    expect(annotations.run_plan).toEqual({ destructiveHint: false, openWorldHint: true });
    expect(annotations.test_node).toEqual({ destructiveHint: false, openWorldHint: true });
    expect(annotations.cancel_run).toEqual({ destructiveHint: true });
    for (const name of ['testcraft_health', 'list_plans', 'get_plan', 'validate_plan', 'get_run_status', 'get_run_report', 'list_runs', 'list_node_types']) {
      expect(annotations[name], name).toEqual({ readOnlyHint: true, idempotentHint: true });
    }
  });

  it('import and run descriptions say to pass large plans with filePath', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    for (const name of ['import_hocon', 'import_jmx', 'validate_plan', 'run_plan']) {
      expect(tools.find((tool) => tool.name === name)?.description, name).toContain('Pass large plans with filePath');
    }
  });
});

describe('D-4, D-11, D-12: the stdio process', () => {
  const indexTs = fileURLToPath(new URL('../index.ts', import.meta.url));
  const appDir = fileURLToPath(new URL('../..', import.meta.url));

  function start(): { child: ChildProcessWithoutNullStreams; stderr: () => string; exited: Promise<{ code: number | null; at: number }> } {
    const child = spawn(process.execPath, ['--import', 'tsx', indexTs], {
      cwd: appDir,
      env: { ...process.env, TESTCRAFT_API_URL: apiUrl, TESTCRAFT_API_KEY: 'k' },
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.stdout.on('data', () => undefined);
    // Writes after the child exited fail with EPIPE in this process
    child.stdin.on('error', () => undefined);
    const exited = new Promise<{ code: number | null; at: number }>((done) => child.on('exit', (code) => done({ code, at: Date.now() })));
    return { child, stderr: () => stderr, exited };
  }

  const frame = (message: object) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`;
  const initialize = frame({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });

  it('stdin EOF during a run_plan poll exits within 1 s and logs the close', async () => {
    let polls = 0;
    route = (call, res) => {
      if (call.path === '/api/v1/plans/execute') send(res, 202, started);
      if (call.path === '/api/v1/executions/exec-r6') {
        polls++;
        send(res, 200, { executionId: 'exec-r6', status: 'running', results: [] });
      }
    };
    const { child, stderr, exited } = start();
    child.stdin.write(initialize);
    child.stdin.write(frame({ method: 'notifications/initialized' }));
    child.stdin.write(frame({ id: 2, method: 'tools/call', params: { name: 'run_plan', arguments: { hoconContent: HOCON, timeoutSec: 120 } } }));
    const deadline = Date.now() + 15_000;
    while (polls === 0 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
    expect(polls).toBeGreaterThan(0);
    const eof = Date.now();
    child.stdin.end();
    const { code, at } = await exited;
    expect(code).toBe(0);
    expect(at - eof).toBeLessThan(1500);
    expect(stderr()).toContain('testcraft-mcp: transport closed (stdin ended)');
    // The run is left on the API: no cancel request
    expect(calls.some((call) => call.path.endsWith('/cancel'))).toBe(false);
  }, 20_000);

  it('logs a malformed frame and an oversized message to stderr', async () => {
    const { child, stderr, exited } = start();
    child.stdin.write(initialize);
    child.stdin.write('this is not json\n');
    await new Promise((done) => setTimeout(done, 300));
    child.stdin.write(Buffer.alloc(11 * 1024 * 1024, 'a'));
    const { code } = await exited;
    expect(code).toBe(0);
    expect(stderr()).toMatch(/testcraft-mcp: .*JSON/);
    expect(stderr()).toContain('testcraft-mcp: transport closed (a message is over the 10 MB limit: ReadBuffer exceeded maximum size of 10485760 bytes');
  }, 20_000);
});
