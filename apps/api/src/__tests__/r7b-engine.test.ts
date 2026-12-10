/**
 * Round 7 part 2 engine fixes (agent 1): duration strings (D-8), cancel contract and teardown
 * (C-7, D4), sampler cancel and timeout (C-1), retries that never overlap (C-2), counting rule
 * (D-1, C-8), HOCON syntax (D-9, D-10, D-11, D-12), DB sampler helpers (B-1, B-4, B-5, B-6, B-7),
 * JMX JDBC import (B-4), lossless serializer (A-4).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

/** A sampler with config.stubbornMs ignores the abort signal for that long (C-2). */
const stub = vi.hoisted(() => ({ spans: [] as Array<{ start: number; end?: number }> }));
vi.mock('../modules/testing/executor.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../modules/testing/executor.js')>();
  return {
    ...real,
    executeNodeTest: async (...args: Parameters<typeof real.executeNodeTest>) => {
      const ms = Number(args[1]?.stubbornMs);
      if (!ms) return real.executeNodeTest(...args);
      const span: { start: number; end?: number } = { start: Date.now() };
      stub.spans.push(span);
      await new Promise((resolve) => setTimeout(resolve, ms));
      span.end = Date.now();
      return { status: 'success' as const, output: 'late' };
    },
  };
});
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { parseDurationMs } from '../common/durations.js';
import { parseHoconText, checkNestingDepth, HoconSyntaxError, MAX_NESTING_DEPTH } from '../modules/hocon/hocon-syntax.js';
import { parseHocon, serializeToHocon, validateTestPlan } from '../modules/hocon/parser.js';
import {
  startPlanRun, subscribeToPlanRun, getPlanRunStatus, cancelPlanRun,
} from '../modules/hocon/plan-runner.js';
import {
  executeNodeTest, uniqueColumnNames, jdbcPlaceholders, jdbcQueryKind, jdbcParameters, dbOutput,
  dbSslOption, jdbcUrlSslMode,
} from '../modules/testing/executor.js';
import { resolveDbTarget, AppDatabaseError } from '../modules/testing/db-target.js';
import { importJmx, JmxImportError } from '../modules/jmeter/jmx-importer.js';
import { config } from '../config/index.js';

const noLog = () => {};
let seq = 0;

type Event = { type: string; nodeName?: string; message?: string; status?: string };

/** Start a plan; `onEvent` may act on the run while it runs. */
async function runPlan(plan: Record<string, unknown>, onEvent: (event: Event, id: string) => void = () => {}) {
  const executionId = `r7b-${Date.now()}-${seq++}`;
  const events: Event[] = [];
  const started = Date.now();
  await new Promise<void>((resolve) => {
    startPlanRun(executionId, plan as never);
    subscribeToPlanRun(executionId, (event) => {
      events.push(event as Event);
      onEvent(event as Event, executionId);
      if (event.type === 'execution:completed') resolve();
    });
  });
  const status = getPlanRunStatus(executionId) as any;
  return { executionId, status, steps: status.results as any[], events, elapsed: Date.now() - started };
}

const tg = (children: unknown[], type = 'thread-group') => ({ type, name: type, config: { threads: 1, loops: 1 }, children });

/** HTTP mock: /slow/MS answers after MS ms. Tracks requests in flight and when each one closed. */
let server: http.Server;
let base = '';
const closed: number[] = [];
/** One entry per request: when it arrived and when its response closed. */
const spans: Array<{ start: number; end?: number }> = [];

/** WebSocket mock that never answers; records when each connection closed. */
let wss: WebSocketServer;
let wsUrl = '';
const wsClosed: number[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const span: { start: number; end?: number } = { start: Date.now() };
    spans.push(span);
    res.on('close', () => { span.end = Date.now(); closed.push(span.end); });
    const ms = Number((req.url ?? '').split('/')[2] ?? 0);
    const timer = setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); }, ms);
    res.on('close', () => clearTimeout(timer));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.on('listening', resolve));
  wsUrl = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  wss.on('connection', (socket) => socket.on('close', () => wsClosed.push(Date.now())));
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  for (const client of wss.clients) client.terminate();
  await new Promise((resolve) => wss.close(resolve));
});

const slow = (name: string, ms: number, extra: Record<string, unknown> = {}) => ({
  type: 'http-request', name, config: { method: 'GET', url: `${base}/slow/${ms}` }, ...extra,
});

describe('D-8: duration strings', () => {
  it('parseDurationMs reads numbers, digit strings and HOCON units', () => {
    expect(parseDurationMs(1500)).toBe(1500);
    expect(parseDurationMs('3000')).toBe(3000);
    expect(parseDurationMs('1 s')).toBe(1000);
    expect(parseDurationMs('5s')).toBe(5000);
    expect(parseDurationMs('500ms')).toBe(500);
    expect(parseDurationMs('2 minutes')).toBe(120000);
    expect(parseDurationMs('1h')).toBe(3600000);
    expect(parseDurationMs('1d')).toBe(86400000);
    expect(parseDurationMs('1500us')).toBe(2);
    expect(parseDurationMs('10ns')).toBe(1);
    expect(parseDurationMs('0.5s')).toBe(500);
    expect(parseDurationMs(0)).toBeUndefined();
    expect(parseDurationMs(-5)).toBeUndefined();
    expect(parseDurationMs('abc')).toBeUndefined();
    expect(parseDurationMs('5 parsecs')).toBeUndefined();
    expect(parseDurationMs('${t}')).toBeUndefined();
  });

  it('timeout = "1 s" fails the step at about 1 s and closes the request', async () => {
    const before = closed.length;
    const t0 = Date.now();
    const { steps } = await runPlan({ name: 'd8', nodes: [tg([slow('slow', 5000, { timeout: '1 s' })])] });
    const step = steps.find((s) => s.nodeName === 'slow');
    expect(step.status).toBe('failed');
    expect(step.error).toContain('Node timed out after 1000 ms');
    expect(step.duration).toBeGreaterThanOrEqual(900);
    expect(step.duration).toBeLessThan(2000);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(closed.length).toBeGreaterThan(before);
    expect(closed[closed.length - 1] - t0).toBeLessThan(2500);
  });

  it('validate warns for a timeout, retryDelay or retries value the runner cannot read', () => {
    const { warnings } = validateTestPlan({
      name: 'p', version: '1.0', nodes: [tg([
        slow('a', 0, { timeout: 'soon' }),
        slow('b', 0, { timeout: '5s', retryDelay: 'later' }),
        slow('c', 0, { retries: 1.5 }),
        slow('d', 0, { timeout: '${t}', retries: '2', retryDelay: 0 }),
      ])],
    });
    expect(warnings).toContain('Node "a": timeout "soon" is not a duration (use 5000, "5s" or "500ms"); the node runs without a time limit');
    expect(warnings.some((w) => w.startsWith('Node "b": retryDelay "later" is not a duration'))).toBe(true);
    expect(warnings.some((w) => w.startsWith('Node "c": retries 1.5 is not a whole number'))).toBe(true);
    expect(warnings.some((w) => w.startsWith('Node "d"'))).toBe(false);
  });
});

describe('C-1: samplers stop on cancel and on their own timeout', () => {
  it('http-request: an abort closes the connection within 1 s', async () => {
    const controller = new AbortController();
    const before = closed.length;
    setTimeout(() => controller.abort(), 200);
    const t0 = Date.now();
    const result = await executeNodeTest('http-request', { method: 'GET', url: `${base}/slow/5000` }, {}, noLog, { signal: controller.signal });
    expect(result.status).not.toBe('success');
    expect(result.error).toContain('Stopped');
    expect(Date.now() - t0).toBeLessThan(1500);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(closed.length).toBeGreaterThan(before);
  });

  it('graphql-request: responseTimeout ends the request', async () => {
    const t0 = Date.now();
    const result = await executeNodeTest('graphql-request', { endpoint: `${base}/slow/5000`, query: '{ a }', responseTimeout: 300 }, {}, noLog, {});
    expect(result.status).toBe('timeout');
    expect(result.error).toContain('No response within 300 ms');
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it('graphql-request: an abort ends the request', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const t0 = Date.now();
    const result = await executeNodeTest('graphql-request', { endpoint: `${base}/slow/5000`, query: '{ a }' }, {}, noLog, { signal: controller.signal });
    expect(result.status).not.toBe('success');
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it('websocket-request: an abort terminates the socket', async () => {
    const controller = new AbortController();
    const before = wsClosed.length;
    setTimeout(() => controller.abort(), 300);
    const t0 = Date.now();
    const result = await executeNodeTest('websocket-request', { serverUrl: wsUrl, message: 'hi' }, {}, noLog, { signal: controller.signal });
    expect(result.status).not.toBe('success');
    expect(result.error).toContain('Stopped');
    expect(Date.now() - t0).toBeLessThan(1500);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(wsClosed.length).toBeGreaterThan(before);
  });
});

describe('C-2: retries after a timeout', () => {
  it('a retry starts only after the timed-out attempt stopped', async () => {
    const from = spans.length;
    const { steps } = await runPlan({ name: 'c2', nodes: [tg([slow('retry', 3000, { timeout: '300ms', retries: 2 })])] });
    const step = steps.find((s) => s.nodeName === 'retry');
    expect(step.status).toBe('failed');
    expect(step.error).toContain('(after 3 attempts)');
    await new Promise((resolve) => setTimeout(resolve, 200));
    const attempts = spans.slice(from);
    expect(attempts).toHaveLength(3);
    // 20 ms: the mock sees the client's close a few ms after the client closed it.
    for (let i = 1; i < attempts.length; i++) expect(attempts[i].start).toBeGreaterThanOrEqual(attempts[i - 1].end! - 20);
  });

  it('a sampler that is slow to stop is awaited before the retry', async () => {
    stub.spans = [];
    const { steps } = await runPlan({ name: 'c2s', nodes: [tg([{ type: 'script-sampler', name: 'stubborn', timeout: 200, retries: 1, config: { stubbornMs: 800 } }])] });
    expect(steps.find((s) => s.nodeName === 'stubborn')?.status).toBe('failed');
    expect(stub.spans).toHaveLength(2);
    expect(stub.spans[1].start).toBeGreaterThanOrEqual(stub.spans[0].end!);
  });

  it('a sampler that does not stop within 5 s gets no retry', async () => {
    stub.spans = [];
    const { steps } = await runPlan({ name: 'c2n', nodes: [tg([{ type: 'script-sampler', name: 'stuck', timeout: 100, retries: 2, config: { stubbornMs: 6000 } }])] });
    const step = steps.find((s) => s.nodeName === 'stuck');
    expect(step.error).toContain('Node timed out after 100 ms; the request did not stop within 5 s, so no retry was made');
    expect(stub.spans).toHaveLength(1);
  }, 15000);

  it('retryDelay as a duration string waits between attempts', async () => {
    const { steps } = await runPlan({ name: 'c2d', nodes: [tg([slow('retry', 3000, { timeout: 100, retries: 1, retryDelay: '400ms' })])] });
    const step = steps.find((s) => s.nodeName === 'retry');
    expect(step.duration).toBeGreaterThanOrEqual(550);
  });
});

describe('C-7 / D4: cancel contract', () => {
  const plan = (mainMs: number) => ({
    name: 'cancel',
    nodes: [tg([slow('main', mainMs)]), tg([slow('cleanup', 800)], 'teardown-thread-group')],
  });

  it('the first cancel stops the main phase; teardown still runs; a later cancel only logs', async () => {
    let first: unknown;
    let second: unknown;
    const { status, steps } = await runPlan(plan(5000), (event, id) => {
      if (event.type === 'node:started' && event.nodeName === 'main') setTimeout(() => { first = cancelPlanRun(id); }, 200);
      if (event.type === 'node:started' && event.nodeName === 'cleanup') second = cancelPlanRun(id);
    });
    expect(first).toBe('cancelling');
    expect(second).toBe('teardown');
    expect(status.status).toBe('cancelled');
    expect(steps.find((s) => s.nodeName === 'cleanup')?.status).toBe('passed');
  });

  it('a first cancel that arrives during teardown does not stop the teardown', async () => {
    let answer: unknown;
    const { status, steps } = await runPlan(plan(10), (event, id) => {
      if (event.type === 'node:started' && event.nodeName === 'cleanup') setTimeout(() => { answer = cancelPlanRun(id); }, 100);
    });
    expect(answer).toBe('teardown');
    expect(status.status).toBe('cancelled');
    expect(steps.find((s) => s.nodeName === 'cleanup')?.status).toBe('passed');
  });

  it('force: true stops the teardown too', async () => {
    let answer: unknown;
    const { steps, events, elapsed } = await runPlan(plan(5000), (event, id) => {
      if (event.type === 'node:started' && event.nodeName === 'main') setTimeout(() => { answer = cancelPlanRun(id, { force: true }); }, 200);
    });
    expect(answer).toBe('cancelling');
    expect(steps.some((s) => s.nodeName === 'cleanup')).toBe(false);
    expect(events.some((e) => e.message === 'Teardown thread groups were not run (force cancel)')).toBe(true);
    expect(elapsed).toBeLessThan(2000);
  });

  it('force during teardown stops the running teardown step', async () => {
    const { steps } = await runPlan(plan(10), (event, id) => {
      if (event.type === 'node:started' && event.nodeName === 'cleanup') setTimeout(() => cancelPlanRun(id, { force: true }), 100);
    });
    expect(steps.find((s) => s.nodeName === 'cleanup')?.status).not.toBe('passed');
  });
});

describe('D-1 / C-8: counting rule', () => {
  it('transaction-controller parents and skipped nodes are not samples', async () => {
    const script = (name: string, extra: Record<string, unknown> = {}) => ({ type: 'script-sampler', name, config: { script: 'return 1;' }, ...extra });
    const { status, steps } = await runPlan({
      name: 'count',
      nodes: [tg([
        { type: 'transaction-controller', name: 'TX', config: {}, children: [script('a'), script('b')] },
        script('off', { enabled: false }),
      ])],
    });
    expect(status.totalTests).toBe(2);
    expect(status.passed).toBe(2);
    expect(status.skipped).toBe(1);
    expect(status.transactions).toBe(1);
    expect(steps.find((s) => s.nodeName === 'TX')?.transactionParent).toBe(true);
  });
});

describe('D-9, D-10, D-11, D-12: HOCON syntax', () => {
  it('+= needs an array (D-9)', () => {
    expect(() => parseHoconText('a = 1\na += 2')).toThrow('"a" += needs an array, but "a" is a number');
    expect(parseHoconText('b += 1')).toEqual({ b: [1] });
    expect(parseHoconText('c = [1]\nc += 2')).toEqual({ c: [1, 2] });
  });

  it('an empty path element is an error; a quoted empty key is allowed (D-10)', () => {
    expect(() => parseHoconText('a..b = 1')).toThrow('Empty path element in key "a..b"');
    expect(() => parseHoconText('.a = 1')).toThrow('Empty path element');
    expect(parseHoconText('"" = 1')).toEqual({ '': 1 });
  });

  it('a bad \\u escape is kept and gives a warning that validate shows (D-11)', () => {
    const warnings: string[] = [];
    expect(parseHoconText('a = "x\\u12"', { warnings })).toEqual({ a: 'x\\u12' });
    expect(warnings).toEqual(['\\u not followed by 4 hex digits at line 1; kept as written']);
    const plan = parseHocon('testcraft { plan { name = "p"\n nodes = []\n re = "\\uZZ" } }').testcraft.plan;
    expect(validateTestPlan(plan).warnings).toContain('\\u not followed by 4 hex digits at line 3; kept as written');
  });

  it('nesting is limited to 1000 levels (D-12)', () => {
    const nested = (levels: number) => `${'a { '.repeat(levels)}b = 1${' }'.repeat(levels)}`;
    // Root object is level 1; the plan limit is counted from the plan, the text allows the wrapper.
    expect(() => parseHoconText(nested(1001))).not.toThrow();
    expect(() => parseHoconText(nested(1002))).toThrow(HoconSyntaxError);
    expect(() => parseHoconText(nested(1002))).toThrow(/Nesting deeper than 1000 levels/);
    expect(() => parseHoconText(`x = ${'['.repeat(5000)}${']'.repeat(5000)}`)).toThrow(/Nesting deeper than 1000 levels/);
    let deep: unknown = {};
    for (let i = 0; i < 5000; i++) deep = { a: deep };
    expect(() => checkNestingDepth(deep)).toThrow('Nesting deeper than 1000 levels');
  });

  it('a plan at depth 1000 validates, serializes, parses back, imports and executes', async () => {
    // Node level k sits at JSON level 2k+1; its config at 2k+2. Leaf at k = 499 gives 1000.
    const build = (k: number): Record<string, unknown> => k === 499
      ? { type: 'script-sampler', name: 'leaf', config: { script: 'return 1;' } }
      : { type: 'simple-controller', name: `c${k}`, children: [build(k + 1)] };
    const plan = { name: 'deep', version: '1.0', nodes: [{ type: 'thread-group', name: 'tg', config: { threads: 1, loops: 1 }, children: [build(2)] }] };
    expect(() => checkNestingDepth(plan)).not.toThrow();
    expect(() => checkNestingDepth({ wrap: [plan] })).toThrow();
    expect(validateTestPlan(plan).valid).toBe(true);
    const text = serializeToHocon(plan);
    expect(parseHocon(text).testcraft.plan).toEqual(plan);
    const { steps } = await runPlan(plan);
    expect(steps.find((s) => s.nodeName === 'leaf')?.status).toBe('passed');

    const jmx = (levels: number) => `<?xml version="1.0"?><jmeterTestPlan><hashTree>
<TestPlan testclass="TestPlan" testname="deep"/><hashTree>
<ThreadGroup testclass="ThreadGroup" testname="tg"/><hashTree>
${'<GenericController testclass="GenericController" testname="c"/><hashTree>'.repeat(levels)}
${'</hashTree>'.repeat(levels)}</hashTree></hashTree></hashTree></jmeterTestPlan>`;
    expect(() => importJmx(jmx(400))).not.toThrow();
    expect(() => importJmx(jmx(600))).toThrow(JmxImportError);
    expect(MAX_NESTING_DEPTH).toBe(1000);
  });
});

describe('B-1, B-4 to B-7: database samplers', () => {
  it('needs host, database and user: no built-in credentials (B-1)', async () => {
    const result = await executeNodeTest('postgresql-request', { query: 'select 1' }, {}, noLog, {});
    expect(result.status).toBe('error');
    expect(result.error).toBe('postgresql-request needs "host"');
    const jdbc = await executeNodeTest('jdbc-request', { url: 'jdbc:postgresql://127.0.0.1:1/db', query: 'select 1' }, {}, noLog, {});
    expect(jdbc.error).toContain('jdbc-request needs "username"');
  });

  it('refuses the TestCraft database address unless the caller may query it (B-1)', async () => {
    const appHost = config.database.host === 'localhost' ? '127.0.0.1' : config.database.host;
    await expect(resolveDbTarget(appHost, config.database.port, { allowAppDatabase: false })).rejects.toBeInstanceOf(AppDatabaseError);
    await expect(resolveDbTarget(appHost, config.database.port, { allowAppDatabase: true })).resolves.toMatchObject({ host: appHost });
    await expect(resolveDbTarget('127.0.0.1', config.database.port + 1, { allowAppDatabase: false })).resolves.toMatchObject({ servername: '127.0.0.1' });
  });

  it('queryType, parameters and placeholders (B-4)', () => {
    expect(jdbcQueryKind('Select Statement')).toBe('plain');
    expect(jdbcQueryKind('Update Statement')).toBe('plain');
    expect(jdbcQueryKind('')).toBe('plain');
    expect(jdbcQueryKind('Prepared Select Statement')).toBe('prepared');
    expect(jdbcQueryKind('prepared-update')).toBe('prepared');
    expect(jdbcQueryKind('Callable Statement')).toBe('unsupported');
    expect(jdbcQueryKind('Commit')).toBe('unsupported');
    expect(jdbcParameters('1,abc,]NULL[')).toEqual(['1', 'abc', null]);
    expect(jdbcPlaceholders(`select ?, '?', "?", ? from t`)).toBe(`select $1, '?', "?", $2 from t`);
  });

  it('an unsupported queryType fails the step and validate warns', async () => {
    const result = await executeNodeTest('jdbc-request', {
      url: 'jdbc:postgresql://127.0.0.1:1/db', username: 'u', queryType: 'Callable Statement', query: 'call x()',
    }, {}, noLog, {});
    expect(result.error).toContain('queryType "Callable Statement" is not supported');
    const { warnings } = validateTestPlan({ name: 'p', version: '1.0', nodes: [tg([
      { type: 'jdbc-request', name: 'j', config: { url: 'jdbc:postgresql://h/db', queryType: 'Callable Statement', query: 'x' } },
      { type: 'postgresql-request', name: 'pg', config: { query: 'select 1', sslmode: 'sometimes' } },
    ])] });
    expect(warnings.some((w) => w.startsWith('JDBC request "j": queryType "Callable Statement" is not supported'))).toBe(true);
    expect(warnings).toContain('postgresql-request "pg" has no host; the step will fail');
    expect(warnings.some((w) => w.startsWith('Node "pg": unknown sslmode "sometimes"'))).toBe(true);
  });

  it('duplicate columns keep both values; several statements and empty queries (B-6)', () => {
    expect(uniqueColumnNames(['a', 'a', 'b', 'a'])).toEqual(['a', 'a_2', 'b', 'a_3']);
    const fields = [{ name: 'a', dataTypeID: 23 }, { name: 'a', dataTypeID: 23 }];
    const out = dbOutput([
      { command: 'CREATE', rowCount: null, columns: [], rows: [], fields: [] },
      { command: 'SELECT', rowCount: 1, columns: ['a', 'a_2'], rows: [{ a: 1, a_2: 2 }], fields },
    ]);
    expect(out).toMatchObject({ output: { rowCount: 1, rows: [{ a: 1, a_2: 2 }], columns: ['a', 'a_2'] } });
    expect((out as unknown as { output: { statements: unknown[] } }).output.statements).toEqual([
      { command: 'CREATE', rowCount: null }, { command: 'SELECT', rowCount: 1 },
    ]);
    expect(dbOutput([{ command: null, rowCount: null, columns: [], rows: [], fields: [] }])).toEqual({ error: 'The query is empty' });
  });

  it('sslmode maps to TLS options (B-7)', () => {
    expect(dbSslOption(undefined, undefined, 'h')).toEqual({ ssl: false });
    expect(dbSslOption('prefer', undefined, 'h')).toEqual({ ssl: false, warning: 'sslmode=prefer is not supported; connected without TLS' });
    expect(dbSslOption('require', undefined, 'h')).toEqual({ ssl: { servername: 'h', rejectUnauthorized: false } });
    expect(dbSslOption('verify-full', undefined, 'h')).toEqual({ ssl: { servername: 'h', rejectUnauthorized: true } });
    const verifyCa = dbSslOption('verify-ca', undefined, 'h') as { ssl: Record<string, unknown> };
    expect(verifyCa.ssl.rejectUnauthorized).toBe(true);
    expect(typeof verifyCa.ssl.checkServerIdentity).toBe('function');
    expect(dbSslOption('bogus', undefined, 'h')).toHaveProperty('error');
    expect(dbSslOption('require', '/etc/ssl/ca.pem', 'h')).toEqual({ error: 'sslRootCert must be the PEM text of the CA certificate' });
    expect(jdbcUrlSslMode('jdbc:postgresql://h:5432/db?sslmode=require')).toBe('require');
    expect(jdbcUrlSslMode('jdbc:postgresql://h:5432/db?ssl=true')).toBe('verify-full');
    expect(jdbcUrlSslMode('jdbc:postgresql://h:5432/db')).toBeUndefined();
  });
});

describe('B-4: JMX JDBC import', () => {
  const jmx = `<?xml version="1.0"?><jmeterTestPlan><hashTree>
<TestPlan testclass="TestPlan" testname="jdbc"/><hashTree>
<JDBCDataSource testclass="JDBCDataSource" testname="pool">
  <boolProp name="autocommit">false</boolProp>
  <stringProp name="checkQuery"></stringProp>
  <stringProp name="connectionAge">5000</stringProp>
  <stringProp name="dataSource">db</stringProp>
  <stringProp name="dbUrl">jdbc:postgresql://h:5432/app</stringProp>
  <stringProp name="driver">org.postgresql.Driver</stringProp>
  <boolProp name="keepAlive">true</boolProp>
  <stringProp name="password">pw</stringProp>
  <stringProp name="poolMax">10</stringProp>
  <stringProp name="connectionProperties">password=other</stringProp>
  <stringProp name="timeout">10000</stringProp>
  <stringProp name="transactionIsolation">TRANSACTION_SERIALIZABLE</stringProp>
  <stringProp name="trimInterval">60000</stringProp>
  <stringProp name="username">app</stringProp>
</JDBCDataSource><hashTree/>
<ThreadGroup testclass="ThreadGroup" testname="tg"/><hashTree>
<JDBCSampler testclass="JDBCSampler" testname="q">
  <stringProp name="dataSource">db</stringProp>
  <stringProp name="query">select * from t where id = ? and name = ?</stringProp>
  <stringProp name="queryArguments">42,\${name}</stringProp>
  <stringProp name="queryArgumentsTypes">INTEGER,VARCHAR</stringProp>
  <stringProp name="queryTimeout">3</stringProp>
  <stringProp name="queryType">Prepared Select Statement</stringProp>
  <stringProp name="resultSetHandler">Store as String</stringProp>
  <stringProp name="resultSetMaxRows">10</stringProp>
  <stringProp name="resultVariable">rows</stringProp>
  <stringProp name="variableNames">id,name</stringProp>
</JDBCSampler><hashTree/>
</hashTree></hashTree></hashTree></jmeterTestPlan>`;

  it('imports parameters, queryTimeout and resultVariable, and warns for the rest', () => {
    const { plan, warnings } = importJmx(jmx);
    const pool = plan.nodes.find((n) => n.type === 'jdbc-connection-config');
    const query = plan.nodes.find((n) => n.type === 'thread-group')?.children?.[0];
    expect(query?.config).toEqual({
      connectionRef: 'db',
      queryType: 'Prepared Select Statement',
      query: 'select * from t where id = ? and name = ?',
      parameters: [42, '${name}'],
      variableNames: 'id,name',
      resultVariable: 'rows',
      queryTimeout: 3000,
    });
    expect(pool?.config).toMatchObject({ name: 'db', username: 'app' });
    expect(warnings).toContain('"q" (JDBCSampler): not imported: resultSetMaxRows=10');
    expect(warnings).toContain('"pool" (JDBCDataSource): not imported: poolMax=10, connectionProperties, transactionIsolation=TRANSACTION_SERIALIZABLE');
    expect(warnings).toContain('"pool" (JDBCDataSource): autocommit=false is not supported; each jdbc-request runs in its own connection with autocommit; Commit/Rollback query types are not supported');
  });
});

describe('A-4: lossless serializer', () => {
  it('parse(serialize(plan)) deep-equals the plan', () => {
    const plan = {
      name: 'round trip',
      description: 'all keys',
      tags: ['a', 'b'],
      author: 'me',
      settings: { stopOnError: 'no', other: { x: [1, 'two', true, null] } },
      variables: { n: 5, list: [1, 2], obj: { default: 'x', type: 'string' }, s: 'text' },
      environments: { dev: { variables: { host: 'h' } } },
      connections: { db: { url: 'jdbc:postgresql://h/db', username: 'u' } },
      version: '1.0',
      customTop: { nested: [{ a: 1 }, [2, 3]] },
      nodes: [{
        id: 'tg', name: 'TG', type: 'thread-group', enabled: true, description: 'd',
        timeout: '5s', retries: '2', retryDelay: '500ms', continueOnError: 'no',
        config: { threads: 1, loops: 1, 'key.with.dots': 'v', quote: 'he said "hi"\n\ttab\u0001' },
        ai: { prompt: 'p' },
        unknownA: 'kept',
        unknownB: { deep: [true, 0.5] },
        children: [{ id: 'c', name: 'C', type: 'script-sampler', enabled: false, timeout: 1000, retries: 0, config: { script: 'return 1;' }, children: [] }],
      }],
    };
    expect(parseHocon(serializeToHocon(plan)).testcraft.plan).toEqual(plan);
  });
});
