/**
 * Round 7 engine fixes (agent 1): useEquals = false sends no "=" (1), overlapping timers in
 * parallel branches (A-3, 2), compressed outputs of finished runs (A-5, 3), tcp-sampler eolByte,
 * idle end and connection re-use (4), PUT with a stale version row (5), plan version and git
 * fields of recorded executions (6).
 * The database is an in-memory fake that understands the statements storage.ts sends.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';

const fake = vi.hoisted(() => {
  const plans = new Map<string, any>();
  const versions = new Map<string, any>(); // key: planId|version
  const run = async (sql: string, p: any[] = []) => {
    await new Promise((resolve) => setImmediate(resolve));
    const q = sql.replace(/\s+/g, ' ').trim();
    if (q.startsWith('INSERT INTO test_plans_hocon')) {
      plans.set(p[0], { id: p[0], name: p[1], description: p[2], hocon_content: p[3], version: p[4], tags: p[5], created_by: p[6], created_at: p[7], updated_at: p[8] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('INSERT INTO test_plan_versions')) {
      const key = `${p[0]}|${p[1]}`;
      if (versions.has(key)) {
        if (q.includes('DO NOTHING')) return { rows: [], rowCount: 0 };
        if (!q.includes('ON CONFLICT')) {
          throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
        }
      }
      versions.set(key, { plan_id: p[0], version: p[1], hocon_content: p[2], updated_by: p[3], updated_at: p[4] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('UPDATE test_plans_hocon')) {
      Object.assign(plans.get(p[0]), { name: p[1], description: p[2], hocon_content: p[3], version: p[4], tags: p[5], updated_at: p[6] });
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('SELECT * FROM test_plans_hocon WHERE id')) {
      const row = plans.get(p[0]);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.includes('FROM test_plan_versions')) {
      const rows = [...versions.values()].filter((v) => v.plan_id === p[0]).sort((a, b) => b.version - a.version);
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  };
  const transaction = async (fn: (client: any) => Promise<unknown>) => fn({ query: run });
  return { plans, versions, db: { query: run, transaction } };
});

vi.mock('../modules/database/yugabyte-client.js', () => ({ db: fake.db }));
vi.mock('../modules/audit/audit.service.js', () => ({ auditLog: { log: async () => {} } }));

const { startPlanRun, subscribeToPlanRun, getPlanRunStatus, pausedTime } = await import('../modules/hocon/plan-runner.js');
const { getExecutionData, reportingRoutes } = await import('../modules/reporting/routes.js');
const { executeNodeTest, TCP_IDLE_MS } = await import('../modules/testing/executor.js');
const { importJmx } = await import('../modules/jmeter/jmx-importer.js');
const { validateTestPlan } = await import('../modules/hocon/parser.js');
const { hoconRoutes } = await import('../modules/hocon/routes.js');

const noLog = () => {};
let seq = 0;

async function runPlan(plan: Record<string, unknown>) {
  const executionId = `r7e-${Date.now()}-${seq++}`;
  await new Promise<void>((resolve) => {
    startPlanRun(executionId, plan as never);
    subscribeToPlanRun(executionId, (event) => {
      if (event.type === 'execution:completed') resolve();
    });
  });
  const status = getPlanRunStatus(executionId) as any;
  return { executionId, status, steps: status.results as any[] };
}

const tg = (children: unknown[], config: Record<string, unknown> = {}) => ({
  type: 'thread-group', name: 'TG', config: { threads: 1, loops: 1, ...config }, children,
});

/** HTTP mock: /size?n=N answers N times "x", /slow/MS waits; every request is recorded. */
let server: http.Server;
let base = '';
const requests: Array<{ url: string; body: string }> = [];

/** TCP mock: answers "PONG\n" to "EOL", "PONG" to anything else, and never closes a connection. */
let tcp: net.Server;
let tcpPort = 0;
const tcpSockets: net.Socket[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push({ url: req.url ?? '', body });
      const url = new URL(req.url ?? '/', 'http://x');
      const parts = url.pathname.split('/');
      if (parts[1] === 'size') {
        res.end('x'.repeat(Number(url.searchParams.get('n')) || 0));
      } else if (parts[1] === 'slow') {
        setTimeout(() => res.end('slow'), Number(parts[2]) || 100);
      } else {
        res.end('ok');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  tcp = net.createServer((socket) => {
    tcpSockets.push(socket);
    socket.on('error', () => undefined);
    socket.on('data', (data) => {
      socket.write(data.toString().startsWith('EOL') ? 'PONG\n' : 'PONG');
    });
  });
  await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', () => resolve()));
  tcpPort = (tcp.address() as AddressInfo).port;
});

afterAll(async () => {
  server.close();
  for (const s of tcpSockets) s.destroy();
  tcp.close();
});

const get = (name: string, p: string, extra: Record<string, unknown> = {}) => ({
  type: 'http-request', name, config: { method: 'GET', url: `${base}${p}` }, ...extra,
});

function jmx(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3"><hashTree>
  <TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="r7"/>
  <hashTree>
    <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="TG"><intProp name="ThreadGroup.num_threads">1</intProp></ThreadGroup>
    <hashTree>${body}</hashTree>
  </hashTree>
</hashTree></jmeterTestPlan>`;
}

const importedNodes = (body: string) =>
  ((importJmx(jmx(body)).plan.nodes[0] as any).children ?? []) as Array<{ type: string; config: Record<string, unknown> }>;

const httpArg = (name: string, value: string, metadata?: string) =>
  `<elementProp name="${name}" elementType="HTTPArgument"><boolProp name="HTTPArgument.always_encode">false</boolProp>` +
  `<stringProp name="Argument.name">${name}</stringProp><stringProp name="Argument.value">${value}</stringProp>` +
  (metadata === undefined ? '' : `<stringProp name="Argument.metadata">${metadata}</stringProp>`) +
  `<boolProp name="HTTPArgument.use_equals">${metadata === '='}</boolProp></elementProp>`;

const httpSampler = (method: string, args: string) => `
  <HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="s">
    <elementProp name="HTTPsampler.Arguments" elementType="Arguments"><collectionProp name="Arguments.arguments">${args}</collectionProp></elementProp>
    <stringProp name="HTTPSampler.domain">127.0.0.1</stringProp><stringProp name="HTTPSampler.method">${method}</stringProp>
  </HTTPSamplerProxy><hashTree/>`;

describe('r7 item 1: useEquals = false sends no "="', () => {
  it('JMX import: an argument whose Argument.metadata is not "=" gets useEquals = false (GET)', () => {
    const [node] = importedNodes(httpSampler('GET', httpArg('a', '1', '=') + httpArg('d', '', '') + httpArg('h', '')));
    expect(node.config.parameters).toEqual([
      { name: 'a', value: '1', encode: false },
      { name: 'd', value: '', encode: false, useEquals: false },
      { name: 'h', value: '', encode: false, useEquals: false },
    ]);
  });

  it('JMX import: a POST form body keeps name=value (JMeter always writes "=" in a form body)', () => {
    const [node] = importedNodes(httpSampler('POST', httpArg('a', '1', '=') + httpArg('d', '', '')));
    const params = (node.config.formParameters ?? node.config.parameters) as Array<Record<string, unknown>>;
    expect(params.map((p) => p.useEquals)).toEqual([undefined, undefined]);
  });

  it('GET query: useEquals = false gives "d" and "cx"; an empty name is skipped', async () => {
    const marker = `ue${seq++}`;
    const result = await executeNodeTest('http-request', {
      method: 'GET',
      url: `${base}/q-${marker}`,
      parameters: [
        { name: 'a', value: '1' },
        { name: 'd', value: '', useEquals: false },
        { name: 'c', value: 'x', useEquals: 'false' },
        { name: '', value: 'skip' },
      ],
    }, {}, noLog, { resolved: true });
    expect(result.status).toBe('success');
    expect(requests.find((r) => r.url.includes(marker))?.url).toBe(`/q-${marker}?a=1&d&cx`);
  });

  it('POST form body: useEquals = false still sends name=value (as JMeter does)', async () => {
    const marker = `uep${seq++}`;
    await executeNodeTest('http-request', {
      method: 'POST',
      url: `${base}/p-${marker}`,
      parameters: [{ name: 'a', value: '1' }, { name: 'd', value: '', useEquals: false }, { name: '', value: 'skip' }],
    }, {}, noLog, { resolved: true });
    expect(requests.find((r) => r.url.includes(marker))?.body).toBe('a=1&d=');
  });
});

describe('r7 item 2 (A-3): overlapping timers are subtracted once', () => {
  it('pausedTime is the union of the timer intervals', () => {
    expect(pausedTime([{ timerStart: 1000, timerTime: 300 }, { timerStart: 1010, timerTime: 300 }])).toBe(310);
    expect(pausedTime([{ timerStart: 1000, timerTime: 100 }, { timerStart: 2000, timerTime: 100 }])).toBe(200);
    expect(pausedTime([{ timerStart: 1000, timerTime: 300 }, { timerStart: 1100, timerTime: 50 }, { timerTime: 40 }])).toBe(340);
    expect(pausedTime([{ timerStart: 1000, timerTime: 0 }])).toBe(0);
  });

  it('two parallel branches with 300 ms timers and 200 ms requests: the transaction is about 200 ms, not 0', async () => {
    const timer = { type: 'constant-timer', name: 'wait', config: { delay: 300 } };
    const { steps } = await runPlan({
      name: 'r7-a3',
      nodes: [tg([{ type: 'transaction-controller', name: 'T', config: { includeTimers: false }, children: [
        { type: 'parallel-controller', name: 'P', children: [
          get('a', '/slow/200?a3', { children: [timer] }),
          get('b', '/slow/200?a3', { children: [timer] }),
        ] },
      ] }])],
    });
    const tx = steps.find((s) => s.nodeType === 'transaction-controller');
    // Wall clock about 500 ms; the old sum of timers (600 ms) made it 0.
    expect(tx.duration).toBeGreaterThanOrEqual(150);
    expect(tx.duration).toBeLessThan(450);
  });
});

describe('r7 item 3 (A-5): long outputs of a finished run are stored compressed', () => {
  it('the recorded steps read back the same text through an enumerable getter', async () => {
    const { executionId, steps } = await runPlan({
      name: 'r7-a5',
      nodes: [tg([get('big', '/size?n=2000'), get('small', '/size?n=10')], { loops: 3 })],
    });
    expect(steps).toHaveLength(6);
    const recorded = getExecutionData(executionId)!.steps;
    const big = recorded[0] as any;
    const small = recorded[1] as any;
    expect(Object.getOwnPropertyDescriptor(big, 'output')?.get).toBeTypeOf('function');
    expect(Object.getOwnPropertyDescriptor(small, 'output')?.get).toBeUndefined();
    expect(big.output).toBe('x'.repeat(2000));
    expect(JSON.parse(JSON.stringify(big)).output).toBe('x'.repeat(2000));
    expect({ ...big }.output).toBe('x'.repeat(2000));
    expect(Object.keys(big)).toContain('output');
    // The status endpoint (the runner's own list) reads the same text.
    const status = getPlanRunStatus(executionId) as any;
    expect(status.results[0].output).toBe('x'.repeat(2000));
    // Writing the field still works.
    big.output = 'changed';
    expect(big.output).toBe('changed');
  });
});

describe('r7 item 4: tcp-sampler', () => {
  const tcpConfig = (extra: Record<string, unknown> = {}) => ({ server: '127.0.0.1', port: tcpPort, timeout: 3000, ...extra });

  it('eolByte ends the read at the EOL byte, not at the timeout', async () => {
    const started = Date.now();
    const result = await executeNodeTest('tcp-sampler', tcpConfig({ requestData: 'EOL', eolByte: 10 }), {}, noLog, { resolved: true });
    expect(result.status).toBe('success');
    expect(result.output).toMatchObject({ responseData: 'PONG\n', endedBy: 'eol' });
    expect(Date.now() - started).toBeLessThan(TCP_IDLE_MS);
  });

  it(`without eolByte the read ends ${TCP_IDLE_MS} ms after the last data, not at the timeout`, async () => {
    const started = Date.now();
    const result = await executeNodeTest('tcp-sampler', tcpConfig({ requestData: 'IDLE' }), {}, noLog, { resolved: true });
    const elapsed = Date.now() - started;
    expect(result.status).toBe('success');
    expect(result.output).toMatchObject({ responseData: 'PONG', endedBy: 'idle' });
    expect(elapsed).toBeGreaterThanOrEqual(TCP_IDLE_MS - 50);
    expect(elapsed).toBeLessThan(2000);
  });

  it('eolByte that never arrives is a timeout that names the byte', async () => {
    const result = await executeNodeTest('tcp-sampler', tcpConfig({ requestData: 'IDLE', eolByte: 10, timeout: 700 }), {}, noLog, { resolved: true });
    expect(result.status).toBe('timeout');
    expect(result.error).toBe('TCP read timed out after 700ms waiting for eolByte 10');
  });

  it('closeConnection = false re-uses one connection per thread and closes it when the thread ends', async () => {
    const before = tcpSockets.length;
    const sampler = (name: string) => ({ type: 'tcp-sampler', name, config: tcpConfig({ requestData: 'EOL', eolByte: 10, closeConnection: false }) });
    const { status, steps } = await runPlan({ name: 'r7-tcp', nodes: [tg([sampler('one'), sampler('two')], { loops: 2 })] });
    expect(status.result).toBe('success');
    expect(steps.map((s) => s.status)).toEqual(['passed', 'passed', 'passed', 'passed']);
    expect(tcpSockets.length - before).toBe(1);
    const socket = tcpSockets[tcpSockets.length - 1];
    await new Promise<void>((resolve) => (socket.closed || socket.readableEnded ? resolve() : socket.once('close', () => resolve())));
  });

  it('closeConnection = true and reUseConnection = false open a connection per sample', async () => {
    for (const extra of [{ closeConnection: true }, { reUseConnection: false }]) {
      const before = tcpSockets.length;
      const sampler = (name: string) => ({ type: 'tcp-sampler', name, config: tcpConfig({ requestData: 'EOL', eolByte: 10, ...extra }) });
      const { status } = await runPlan({ name: 'r7-tcp-close', nodes: [tg([sampler('one'), sampler('two')])] });
      expect(status.result).toBe('success');
      expect(tcpSockets.length - before).toBe(2);
    }
  });

  it('JMX import reads TCPSampler.EolByte and TCPSampler.reUseConnection', () => {
    const [node] = importedNodes(`
      <TCPSampler guiclass="TCPSamplerGui" testclass="TCPSampler" testname="tcp">
        <stringProp name="TCPSampler.server">127.0.0.2</stringProp>
        <stringProp name="TCPSampler.port">18112</stringProp>
        <stringProp name="TCPSampler.EolByte">10</stringProp>
        <boolProp name="TCPSampler.reUseConnection">false</boolProp>
        <boolProp name="TCPSampler.closeConnection">false</boolProp>
      </TCPSampler><hashTree/>`);
    expect(node.config).toMatchObject({ eolByte: 10, reUseConnection: false, closeConnection: false });
  });

  it('the validator warns about an eolByte outside -128..127', () => {
    const warnings = (eolByte: unknown) => validateTestPlan({ name: 'p', version: '1.0', nodes: [tg([
      { type: 'tcp-sampler', name: 'tcp', config: { server: '127.0.0.1', port: 1, eolByte } },
    ])] } as never).warnings;
    expect(warnings(300)).toContain('TCP sampler "tcp": eolByte 300 is not a byte value from -128 to 127; it is ignored');
    expect(warnings(10).filter((w: string) => w.includes('eolByte'))).toEqual([]);
    expect(warnings(-1).filter((w: string) => w.includes('eolByte'))).toEqual([]);
  });
});

const planText = (name: string, url: string) => `testcraft { plan { name = "${name}"
  nodes = [ { type = "thread-group", name = "U", config { threads = 1, loops = 1 }
    children = [ { type = "http-request", name = "hit", config { method = "GET", url = "${url}" } } ] } ] } }`;

describe('r7 item 5: PUT /plans/:id with a stale version row', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify();
    app.addHook('onRequest', async (request) => {
      request.user = { id: 'u1', email: 'alice@test', name: 'U', role: 'user', createdAt: new Date() } as never;
      request.scopes = ['read', 'write', 'delete'];
    });
    await app.register(hoconRoutes, { prefix: '/api/v1' });
    await app.ready();
  });
  afterAll(() => app.close());

  it('a version row above the plan version does not make PUT fail: the new version is max + 1', async () => {
    const created = await app.inject({ method: 'POST', url: '/api/v1/plans', payload: { hoconContent: planText('Dup', 'http://127.0.0.1:1/a') } });
    expect(created.statusCode).toBe(201);
    const id = created.json().id;
    expect(fake.plans.get(id).version).toBe(1);
    // A row for version 2 left behind (an earlier write or an import), while the plan says 1.
    fake.versions.set(`${id}|2`, { plan_id: id, version: 2, hocon_content: 'stale', updated_by: 'x', updated_at: new Date() });

    const res = await app.inject({ method: 'PUT', url: `/api/v1/plans/${id}`, payload: { hoconContent: planText('Dup', 'http://127.0.0.1:1/b') } });
    expect(res.statusCode).toBe(200);
    expect(res.json().version).toBe(3);
    expect(fake.plans.get(id).version).toBe(3);
    expect(fake.versions.get(`${id}|3`).hocon_content).toContain('/b');
    expect(fake.versions.get(`${id}|2`).hocon_content).toBe('stale');

    // A metadata-only PUT keeps the version.
    const renamed = await app.inject({ method: 'PUT', url: `/api/v1/plans/${id}`, payload: { tags: ['t'] } });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().version).toBe(3);
  });
});

describe('r7 item 6: recorded executions keep the plan version and git fields', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify();
    await app.register(reportingRoutes);
    await app.ready();
  });
  afterAll(() => app.close());

  it('start stores planVersion, gitCommit, gitBranch and buildNumber; summary, list and reports return them', async () => {
    const start = await app.inject({
      method: 'POST',
      url: '/executions/r7-meta/start',
      payload: { planName: 'API', planId: 'plan-1', planVersion: '1.0', gitCommit: 'abc123', gitBranch: 'main', buildNumber: 42 },
    });
    expect(start.statusCode).toBe(201);
    await app.inject({ method: 'POST', url: '/executions/r7-meta/steps', payload: { id: 's1', name: 's1', status: 'passed' } });

    const meta = { planId: 'plan-1', planVersion: '1.0', gitCommit: 'abc123', gitBranch: 'main', buildNumber: '42' };
    expect(getExecutionData('r7-meta')).toMatchObject(meta);
    const summary = (await app.inject({ method: 'GET', url: '/executions/r7-meta/summary' })).json();
    expect(summary).toMatchObject(meta);
    const list = (await app.inject({ method: 'GET', url: '/executions' })).json();
    const row = (list.executions ?? list.data ?? list.items ?? []).find((e: any) => e.id === 'r7-meta');
    expect(row).toMatchObject(meta);
    const report = JSON.parse((await app.inject({ method: 'GET', url: '/executions/r7-meta/report?format=json' })).body);
    expect(report).toMatchObject(meta);
  });

  it('a wrong type is 400 and names the field; a missing body gets the defaults', async () => {
    const bad = await app.inject({ method: 'POST', url: '/executions/r7-bad/start', payload: { planName: 'x', gitCommit: 7 } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().message).toContain('gitCommit');
    expect(getExecutionData('r7-bad')).toBeUndefined();

    const empty = await app.inject({ method: 'POST', url: '/executions/r7-empty/start' });
    expect(empty.statusCode).toBe(201);
    expect(getExecutionData('r7-empty')).toMatchObject({ planName: 'Unknown', environment: 'default' });
  });
});
