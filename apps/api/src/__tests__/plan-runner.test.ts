/**
 * Plan runner tests against real local HTTP servers (no mocks):
 * - the example JMeter suite, imported from .jmx and run against examples/jmeter/demo-api.mjs
 * - controllers, config elements, extractors, assertions and cancel on small plans
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import { websocketRoutes } from '../modules/websocket/routes.js';
import { importJmx } from '../modules/jmeter/jmx-importer.js';
import { parseHocon, serializeToHocon, validateTestPlan } from '../modules/hocon/parser.js';
import {
  startPlanRun,
  subscribeToPlanRun,
  getPlanRunStatus,
  cancelPlanRun,
  getPlanRunReport,
  stopAllPlanRuns,
  type PlanNode,
  type PlanRunEvent,
} from '../modules/hocon/plan-runner.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const examples = path.resolve(here, '../../../../examples/jmeter');

let seq = 0;
async function run(plan: Record<string, unknown>, variables?: Record<string, string>) {
  const executionId = `test-${Date.now()}-${seq++}`;
  const events: PlanRunEvent[] = [];
  const done = new Promise<PlanRunEvent>((resolve) => {
    startPlanRun(executionId, plan as any, { variables });
    subscribeToPlanRun(executionId, (event) => {
      events.push(event);
      if (event.type === 'execution:completed') resolve(event);
    });
  });
  const completed = await done;
  const status = getPlanRunStatus(executionId) as any;
  return { executionId, completed, status, events, steps: status.results as any[] };
}

/** Echo server: returns the method, path, query, headers and body as JSON. /slow waits 200 ms. */
let echo: http.Server;
let echoBase = '';
const echoHits: string[] = [];

beforeAll(async () => {
  echo = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      echoHits.push(`${req.method} ${url.pathname}${url.search}`);
      const send = () => {
        res.writeHead(url.pathname === '/missing' ? 404 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body }));
      };
      if (url.pathname === '/slow') setTimeout(send, 200);
      else send();
    });
  });
  await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', () => resolve()));
  echoBase = `http://127.0.0.1:${(echo.address() as AddressInfo).port}`;
});

afterAll(() => {
  echo.close();
});

const http_ = (name: string, url: string, children: PlanNode[] = [], extra: Record<string, unknown> = {}): PlanNode => ({
  name,
  type: 'http-request',
  config: { method: 'GET', url, ...extra },
  children,
});

describe('JMeter example suite', () => {
  let demo: http.Server;
  let demoStats: () => Record<string, any>;
  let port = 0;

  beforeAll(async () => {
    const mod = await import(pathToFileURL(path.join(examples, 'demo-api.mjs')).href);
    const created = mod.createDemoApi();
    demo = created.server;
    await new Promise<void>((resolve) => demo.listen(0, '127.0.0.1', () => resolve()));
    port = (demo.address() as AddressInfo).port;
    demoStats = async () => (await fetch(`http://127.0.0.1:${port}/stats`)).json();
  });

  afterAll(() => {
    demo.close();
  });

  /** Import the suite, embed users.csv the way POST /plans/import-jmx does, and round-trip through HOCON. */
  function suitePlan(withCsv = true) {
    const jmx = readFileSync(path.join(examples, 'shop-api-suite.jmx'), 'utf8');
    const csv = readFileSync(path.join(examples, 'users.csv'), 'utf8');
    const imported = importJmx(jmx);
    expect(imported.stats.skipped).toBe(1); // the View Results Tree listener
    expect(imported.stats.elements).toBe(imported.stats.imported + imported.stats.skipped);
    expect(imported.warnings).toEqual([
      '"View Results Tree" (ResultCollector) was not imported: TestCraft writes its own reports',
    ]);
    const visit = (nodes: any[]) => nodes.forEach((n) => {
      if (withCsv && n.type === 'csv-data-set') n.config.data = csv;
      if (n.children) visit(n.children);
    });
    visit(imported.plan.nodes);
    return parseHocon(serializeToHocon(imported.plan)).testcraft.plan;
  }

  it('imports shop-api-suite.jmx and every sample and assertion passes', async () => {
    const { completed, steps } = await run(suitePlan(), { port: String(port) });
    expect(completed.status).toBe('success');
    expect(steps.filter((s) => s.status !== 'passed')).toEqual([]);
    expect(steps).toHaveLength(54); // 48 HTTP samples + 6 transaction results

    const stats = await (demoStats() as any);
    expect(stats.requests).toBe(48);
    expect(stats.logins).toEqual({ alice: 2, bob: 2, carol: 2 });
    expect(stats.userAgents).toEqual({ 'shop-suite': 48 });
  });

  it('reports failures when the server is not reachable', async () => {
    const { completed, steps } = await run(suitePlan(), { port: '1' });
    expect(completed.status).toBe('failed');
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.every((s) => s.status === 'failed')).toBe(true);
  });

  it('stops with a clear error when the CSV data was not attached', async () => {
    const { completed } = await run(suitePlan(false), { port: String(port) });
    expect(completed.status).toBe('error');
    expect(String(completed.error)).toContain('no data attached for users.csv');
  });
});

describe('plan runner', () => {
  it('runs loops, counters and if-controllers with real requests', async () => {
    echoHits.length = 0;
    const plan = {
      name: 'loops',
      nodes: [
        {
          name: 'TG',
          type: 'thread-group',
          config: { threads: 1, loops: 1 },
          children: [
            {
              name: 'Loop',
              type: 'loop-controller',
              config: { loops: 3 },
              children: [
                { name: 'n', type: 'counter', config: { variableName: 'n', start: 1, increment: 1 } },
                http_('loop request', `${echoBase}/loop?n=\${n}`),
                {
                  name: 'only for 2',
                  type: 'if-controller',
                  config: { condition: '${__jexl3(${n} == 2)}' },
                  children: [http_('if request', `${echoBase}/if?n=\${n}`)],
                },
              ],
            },
          ],
        },
      ],
    };
    const { completed } = await run(plan);
    expect(completed.status).toBe('success');
    expect(echoHits).toEqual(['GET /loop?n=1', 'GET /loop?n=2', 'GET /if?n=2', 'GET /loop?n=3']);
  });

  it('extracts values and uses them in the next request', async () => {
    echoHits.length = 0;
    const plan = {
      name: 'extract',
      nodes: [
        { name: 'vars', type: 'user-defined-variables', config: { variables: [{ name: 'who', value: 'pine' }] } },
        http_('first', `${echoBase}/first?who=\${who}`, [
          { name: 'json', type: 'json-extractor', config: { variableName: 'echoed', jsonPath: '$.query.who' } },
          { name: 'regex', type: 'regex-extractor', config: { variableName: 'p', regularExpression: '"path":"([^"]+)"', template: '$1$' } },
        ]),
        http_('second', `${echoBase}/second?got=\${echoed}&p=\${p}`, [
          { name: 'body has pine', type: 'response-assertion', config: { testField: 'response-data', testType: 'contains', patterns: ['"got":"pine"'] } },
          { name: 'json equals', type: 'json-assertion', config: { jsonPath: '$.query.p', expectedValue: '/first' } },
        ]),
      ],
    };
    const { completed, steps } = await run(plan);
    expect(completed.status).toBe('success');
    expect(echoHits[1]).toBe('GET /second?got=pine&p=/first');
    expect(steps.find((s) => s.nodeName === 'second').assertions.every((a: any) => a.passed)).toBe(true);
  });

  it('fails a sample whose assertion does not hold, and the run fails', async () => {
    const plan = {
      name: 'assert',
      nodes: [
        http_('expects 404', `${echoBase}/ok`, [
          { name: 'is 404', type: 'response-assertion', config: { testField: 'response-code', testType: 'equals', patterns: ['404'] } },
        ]),
        http_('real 404', `${echoBase}/missing`),
      ],
    };
    const { completed, steps } = await run(plan);
    expect(completed.status).toBe('failed');
    expect(steps[0].status).toBe('failed');
    expect(steps[0].assertions[0]).toMatchObject({ name: 'is 404', passed: false });
    expect(steps[1].status).toBe('failed'); // HTTP 404 without assumeSuccess
  });

  it('fails unsupported controller types instead of skipping them', async () => {
    const { completed, steps } = await run({
      name: 'unsupported',
      nodes: [{ name: 'mystery', type: 'module-controller', children: [http_('inside', `${echoBase}/x`)] }],
    });
    expect(completed.status).toBe('failed');
    expect(JSON.stringify(steps)).toContain('not supported');
  });

  it('stops a run on cancel', async () => {
    const executionId = `test-cancel-${Date.now()}`;
    const done = new Promise<PlanRunEvent>((resolve) => {
      startPlanRun(executionId, {
        name: 'cancel',
        nodes: [{ name: 'TG', type: 'thread-group', config: { threads: 1, loops: -1 }, children: [http_('slow', `${echoBase}/slow`)] }],
      } as any);
      subscribeToPlanRun(executionId, (event) => {
        if (event.type === 'execution:completed') resolve(event);
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(cancelPlanRun(executionId)).toBe('cancelling');
    const completed = await done;
    expect(completed.status).toBe('cancelled');
    const steps = (getPlanRunStatus(executionId) as any).results.length;
    expect(steps).toBeGreaterThan(0);
    expect(steps).toBeLessThan(10);
  });
});

describe('teardown and cleanup', () => {
  const sh = (name: string, script: string) => ({ name, type: 'shell-command', config: { command: 'sh', arguments: ['-c', script] } });
  const group = (type: string, name: string, children: unknown[], onSampleError = 'continue') => ({
    name, type, config: { threads: 1, loops: 1, onSampleError }, children,
  });
  const names = (steps: any[]) => steps.map((s) => `${s.nodeName}=${s.status}`);

  it('runs teardown after a stop-on-error', async () => {
    const { completed, steps } = await run({
      name: 'stoptest',
      nodes: [
        group('thread-group', 'main', [sh('broken', 'exit 1'), sh('never', 'true')], 'stoptest'),
        group('teardown-thread-group', 'teardown', [sh('cleanup', 'true')]),
      ],
    });
    expect(names(steps)).toEqual(['broken=failed', 'cleanup=passed']);
    expect(completed.status).toBe('failed');
  });

  it('skips the main groups but runs teardown when setup stops the test', async () => {
    const { steps } = await run({
      name: 'setup fails',
      nodes: [
        group('setup-thread-group', 'setup', [sh('setup', 'exit 2')], 'stoptest'),
        group('thread-group', 'main', [sh('main', 'true')]),
        group('teardown-thread-group', 'teardown', [sh('cleanup', 'true')]),
      ],
    });
    expect(names(steps)).toEqual(['setup=failed', 'cleanup=passed']);
  });

  it('on cancel stops the running shell command, then runs teardown', async () => {
    const executionId = `test-teardown-cancel-${Date.now()}`;
    const done = new Promise<void>((resolve) => {
      startPlanRun(executionId, {
        name: 'cancel with teardown',
        nodes: [
          group('thread-group', 'main', [sh('long', 'sleep 30')]),
          group('teardown-thread-group', 'teardown', [sh('cleanup', 'echo cleaned')]),
        ],
      } as any);
      subscribeToPlanRun(executionId, (event) => {
        if (event.type === 'execution:completed') resolve();
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    expect(cancelPlanRun(executionId)).toBe('cancelling');
    await done;
    expect(Date.now() - started).toBeLessThan(5000);
    const status = getPlanRunStatus(executionId) as any;
    expect(status.result).toBe('cancelled');
    const long = status.results.find((s: any) => s.nodeName === 'long');
    expect(long?.status).toBe('skipped');
    expect(long?.error).toContain('Stopped while running');
    const cleanup = status.results.find((s: any) => s.nodeName === 'cleanup');
    expect(cleanup?.status).toBe('passed');
    expect(cleanup?.output).toContain('cleaned');
  });

  it('stopAllPlanRuns cancels running plans and waits for their teardown (API shutdown)', async () => {
    const executionId = `test-stop-all-${Date.now()}`;
    startPlanRun(executionId, {
      name: 'shutdown',
      nodes: [
        group('thread-group', 'main', [sh('long', 'sleep 30')]),
        group('teardown-thread-group', 'teardown', [sh('cleanup', 'sleep 0.3; echo cleaned')]),
      ],
    } as any);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    expect(await stopAllPlanRuns(5000)).toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);
    const status = getPlanRunStatus(executionId) as any;
    expect(status.result).toBe('cancelled');
    expect(status.results.find((s: any) => s.nodeName === 'cleanup')?.output).toContain('cleaned');
  });

  it('warns in the run status when an infinite loop hits the iteration cap', async () => {
    const { status, steps } = await run({
      name: 'forever',
      nodes: [group('thread-group', 'main', [
        { name: 'forever', type: 'loop-controller', config: { loops: -1 }, children: [{ name: 'noop', type: 'constant-timer', config: { delay: 0 } }, sh('t', 'true')] },
      ])],
    });
    expect(steps).toHaveLength(1000);
    expect(status.warnings.join(' ')).toContain('forever: infinite loop stopped after 1000 iterations');
  }, 30000);

  it('shows step output in the run status, with long text cut', async () => {
    const { steps } = await run({
      name: 'output',
      nodes: [group('thread-group', 'main', [sh('loud', 'head -c 5000 /dev/zero | tr "\\0" x; echo tail-marker >&2; exit 3')])],
    });
    const out = steps[0].output;
    expect(steps[0].status).toBe('failed');
    expect(out).toMatch(/^exit code: 3\n/);
    expect(out).toMatch(/stdout:\n\[\d+ characters cut\]…x+\n/);
    expect(out).toContain('stderr:\ntail-marker');
    expect(out.length).toBeLessThan(2200);
  });
});

describe('on sample error handling', () => {
  const sh = (name: string, script: string, extra: Record<string, unknown> = {}) => ({
    name, type: 'shell-command', config: { command: 'sh', arguments: ['-c', script] }, ...extra,
  });
  const group = (name: string, children: unknown[], config: Record<string, unknown> = {}) => ({
    name, type: 'thread-group', config: { threads: 1, loops: 3, onSampleError: 'continue', ...config }, children,
  });
  const names = (steps: any[]) => steps.map((s) => `${s.nodeName}=${s.status}`);

  it('startnextloop fails the step and skips to the next thread iteration', async () => {
    const { completed, steps } = await run({
      name: 'startnextloop',
      nodes: [group('main', [sh('broken', 'exit 1'), sh('never', 'true')], { onSampleError: 'startnextloop' })],
    });
    expect(names(steps)).toEqual(['broken=failed', 'broken=failed', 'broken=failed']);
    expect(completed.status).toBe('failed');
  });

  it('startnextloop does not skip a step marked continueOnError', async () => {
    const { completed, steps } = await run({
      name: 'continueOnError beats startnextloop',
      nodes: [group('main', [sh('broken', 'exit 1', { continueOnError: true }), sh('second', 'true')], { onSampleError: 'startnextloop', loops: 2 })],
    });
    expect(names(steps)).toEqual(['broken=failed', 'second=passed', 'broken=failed', 'second=passed']);
    expect(completed.status).toBe('failed');
  });

  it('accepts the kebab-case spelling stored by older plans', async () => {
    const { steps } = await run({
      name: 'kebab',
      nodes: [group('main', [sh('broken', 'exit 1'), sh('never', 'true')], { onSampleError: 'start-next-loop' })],
    });
    expect(names(steps)).toEqual(['broken=failed', 'broken=failed', 'broken=failed']);
  });

  it('end of CSV data stops the thread instead of spinning under startnextloop', async () => {
    const { completed, steps } = await run({
      name: 'csv eof startnextloop',
      nodes: [group('main', [
        { name: 'users', type: 'csv-data-set', config: { data: 'a\n', variableNames: 'user', recycle: false, stopThread: true } },
        sh('sample', 'true'),
      ], { onSampleError: 'startnextloop', loops: 500 })],
    });
    expect(steps.filter((s: any) => s.nodeName === 'sample')).toHaveLength(1);
    expect(completed.status).toBe('success');
  });

  it('stoptestnow stops the other threads', async () => {
    const { completed, steps } = await run({
      name: 'stoptestnow',
      nodes: [group('main', [sh('broken', 'exit 1'), sh('never', 'true')], { threads: 3, loops: 10, onSampleError: 'stoptestnow' })],
    });
    expect(completed.status).toBe('failed');
    expect(steps.filter((s: any) => s.nodeName === 'never')).toHaveLength(0);
    expect(steps.length).toBeLessThan(30);
  });

  it('a thread count below 1 warns and runs a single thread', async () => {
    const { events, steps } = await run({
      name: 'zero threads',
      nodes: [group('main', [sh('sample', 'true')], { threads: 0, loops: 1 })],
    });
    expect(names(steps)).toEqual(['sample=passed']);
    expect(events.filter((e: any) => e.type === 'log' && e.level === 'warn' && /at least 1/.test(e.message)).length).toBeGreaterThan(0);
  });

  it('validateTestPlan warns about unknown types, duplicate ids and bad on-sample-error values', () => {
    const result = validateTestPlan({
      name: 'bad', version: '1.0',
      nodes: [
        { id: 'a', name: 'TG', type: 'thread-group', config: { threads: 1, loops: 1, onSampleError: 'bogus' }, children: [
          { id: 'b', name: 'Typo', type: 'http-requset', config: {} },
          { id: 'b', name: 'dup', type: 'shell-command', config: {} },
        ] },
      ],
    });
    expect(result.valid).toBe(true);
    expect(result.warnings.some((w) => w.includes('http-requset'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('Duplicate node id'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('bogus'))).toBe(true);
  });

  it('validateTestPlan warns about an HTTP request with no url unless defaults supply one', () => {
    const tgWith = (children: unknown[]) => ({ name: 'p', version: '1.0', nodes: [{ id: 't', name: 'TG', type: 'thread-group', config: {}, children }] });
    const bare = { id: 'h', name: 'NoURL', type: 'http-request', config: { method: 'GET' } };
    expect(validateTestPlan(tgWith([bare])).warnings.some((w) => w.includes('"NoURL" has no url'))).toBe(true);
    const ok = [{ id: 'h2', name: 'Full', type: 'http-request', config: { url: 'http://x' } }, { id: 'h3', name: 'Path', type: 'http-request', config: { path: '${base}/a' } }];
    expect(validateTestPlan(tgWith(ok)).warnings.filter((w) => w.includes('has no url'))).toEqual([]);
    const withDefaults = [{ id: 'd', name: 'D', type: 'http-request-defaults', config: { serverName: 'x' } }, bare];
    expect(validateTestPlan(tgWith(withDefaults)).warnings.filter((w) => w.includes('has no url'))).toEqual([]);
  });
});

describe('reports of runs that did not succeed', () => {
  const sh = (name: string, script: string) => ({ name, type: 'shell-command', config: { command: 'sh', arguments: ['-c', script] } });

  async function cancelAfter(plan: Record<string, unknown>, ms: number) {
    const executionId = `test-${Date.now()}-${seq++}`;
    const done = new Promise<PlanRunEvent>((resolve) => {
      startPlanRun(executionId, plan as any);
      subscribeToPlanRun(executionId, (event) => {
        if (event.type === 'execution:completed') resolve(event);
      });
    });
    await new Promise((resolve) => setTimeout(resolve, ms));
    expect(cancelPlanRun(executionId)).toBe('cancelling');
    await done;
    return executionId;
  }

  it('a cancelled run is not green in any report format', async () => {
    const id = await cancelAfter({
      name: 'cancel report',
      nodes: [
        { name: 'main', type: 'thread-group', config: { threads: 1, loops: 1 }, children: [sh('first', 'true'), sh('slow', 'sleep 5'), sh('never', 'true')] },
        { name: 'teardown', type: 'teardown-thread-group', config: { threads: 1, loops: 1 }, children: [sh('cleanup', 'true')] },
      ],
    }, 600);
    const json = JSON.parse(getPlanRunReport(id, 'json') as string);
    expect(json.status).toBe('aborted');
    // D3 (round 7): the synthetic run step is not a sample in summary totals; JUnit keeps it.
    expect(json.summary.errors).toBe(0);
    const junit = getPlanRunReport(id, 'junit') as string;
    expect(junit).toMatch(/<testsuites [^>]*errors="1"/);
    expect(junit).toContain('<testcase name="Run cancelled"');
    expect(junit).toContain('the run was cancelled');
    expect(junit).not.toContain('name="never"');
    expect(getPlanRunReport(id, 'markdown')).toContain('ABORTED');
    expect(getPlanRunReport(id, 'html')).toContain('ABORTED');
    expect(getPlanRunReport(id, 'csv')).toMatch(/^run,Run cancelled,run,error,/m);
  });

  it('a cancel during a timer still marks the report', async () => {
    const id = await cancelAfter({
      name: 'cancel in timer',
      nodes: [{ name: 'main', type: 'thread-group', config: { threads: 1, loops: 1 }, children: [
        { name: 'wait', type: 'constant-timer', config: { delay: 5000 } },
        sh('sample', 'true'),
      ] }],
    }, 300);
    const junit = getPlanRunReport(id, 'junit') as string;
    expect(junit).toMatch(/<testsuites [^>]*tests="1" failures="0" errors="1"/);
    expect(JSON.parse(getPlanRunReport(id, 'json') as string).status).toBe('aborted');
  });

  it('a run where no step ran reports a run-level error', async () => {
    const { completed, executionId } = await run({
      name: 'nothing ran',
      nodes: [{ name: 'main', type: 'thread-group', config: { threads: 1, loops: 1 }, children: [{ ...sh('off', 'true'), enabled: false }] }],
    });
    expect(completed.status).toBe('failed');
    const json = JSON.parse(getPlanRunReport(executionId, 'json') as string);
    expect(json.status).toBe('failed');
    // D3 (round 7): summary totals count samples only; the run-level error is the synthetic
    // JUnit testcase, so JUnit readers still see the run as not green.
    expect(json.summary.totalTests).toBe(0);
    expect(getPlanRunReport(executionId, 'junit') as string).toMatch(/<testsuites [^>]*errors="1"/);
  });
});

describe('controllers follow JMeter semantics', () => {
  const tg = (children: unknown[], config: Record<string, unknown> = {}) => ({
    name: 'TG', type: 'thread-group', config: { threads: 1, loops: 1, onSampleError: 'continue', ...config }, children,
  });
  const ctl = (type: string, name: string, config: Record<string, unknown>, children: unknown[]) => ({ name, type, config, children });
  const hit = (name: string, extra: Record<string, unknown> = {}) => ({ ...http_(name, `${echoBase}/${name}`), ...extra });
  const count = (name: string) => echoHits.filter((h) => h === `GET /${name}`).length;
  const warnings = (events: PlanRunEvent[]) => events.filter((e) => e.type === 'log' && e.level === 'warn').map((e) => String(e.message));

  it('switch, interleave and random controllers ignore disabled children (B6)', async () => {
    const kids = () => [hit('alpha', { enabled: false }), hit('beta'), hit('gamma')];
    for (const [value, expected] of [['0', 'beta'], ['1', 'gamma'], ['5', 'beta']] as const) {
      echoHits.length = 0;
      const { steps } = await run({ name: 'switch disabled', nodes: [tg([ctl('switch-controller', 'sw', { switchValue: value }, kids())])] });
      expect(echoHits).toEqual([`GET /${expected}`]);
      expect(steps.find((s) => s.nodeName === 'alpha')?.status).toBe('skipped');
    }
    echoHits.length = 0;
    await run({ name: 'interleave disabled', nodes: [tg([ctl('loop-controller', 'l', { loops: 4 }, [ctl('interleave-controller', 'il', {}, kids())])])] });
    expect(echoHits).toEqual(['GET /beta', 'GET /gamma', 'GET /beta', 'GET /gamma']);
    echoHits.length = 0;
    await run({ name: 'random disabled', nodes: [tg([ctl('loop-controller', 'l', { loops: 10 }, [ctl('random-controller', 'r', {}, kids())])])] });
    expect(echoHits).toHaveLength(10);
    expect(count('alpha')).toBe(0);
  });

  it('switch value -1 (out of range) runs the first child (item 10)', async () => {
    echoHits.length = 0;
    await run({ name: 'switch -1', nodes: [tg([ctl('switch-controller', 'sw', { switchValue: '-1' }, [hit('first'), hit('second')])])] });
    expect(echoHits).toEqual(['GET /first']);
  });

  it('once-only inside a loop controller runs on the first iteration of each loop entry (B7)', async () => {
    echoHits.length = 0;
    await run({
      name: 'once in loop',
      nodes: [tg([ctl('loop-controller', 'inner', { loops: 3 }, [ctl('once-only-controller', 'once', {}, [hit('once')]), hit('every')])], { loops: 2 })],
    });
    expect(count('once')).toBe(2);
    expect(count('every')).toBe(6);
    echoHits.length = 0;
    await run({ name: 'once in thread', nodes: [tg([ctl('once-only-controller', 'once', {}, [hit('once')]), hit('every')], { loops: 3, threads: 2 })] });
    expect(count('once')).toBe(2); // once per thread
    expect(count('every')).toBe(6);
  });

  it('while and runtime controllers warn once when they stop at the iteration cap (B8)', async () => {
    const empty = () => [ctl('simple-controller', 'nothing', {}, [])];
    const { events } = await run({
      name: 'caps',
      nodes: [tg([
        ctl('while-controller', 'spin', { condition: '' }, empty()),
        ctl('runtime-controller', 'rt', { seconds: 30 }, empty()),
        hit('after'),
      ], { threads: 2 })],
    });
    const w = warnings(events);
    expect(w.filter((m) => m.startsWith('spin: infinite loop stopped after 1000 iterations'))).toHaveLength(1);
    expect(w.filter((m) => m.startsWith('rt: stopped after 1000 iterations before its 30 s runtime ended'))).toHaveLength(1);
    // A user-set maxIterations is not a cap to warn about.
    const limited = await run({ name: 'limited while', nodes: [tg([ctl('while-controller', 'five', { condition: '', maxIterations: 5 }, empty()), hit('after')])] });
    expect(warnings(limited.events).filter((m) => m.includes('five'))).toEqual([]);
  });

  it('while LAST does not enter after a failed sample and ignores case; blank stops after a failure (B9)', async () => {
    for (const condition of ['LAST', 'last']) {
      echoHits.length = 0;
      await run({ name: 'while last', nodes: [tg([hit('missing'), ctl('while-controller', 'wl', { condition, maxIterations: 5 }, [hit('inside')])])] });
      expect(count('inside')).toBe(0);
    }
    echoHits.length = 0;
    await run({ name: 'while last ok', nodes: [tg([hit('ok'), ctl('while-controller', 'wl', { condition: 'LAST', maxIterations: 5 }, [hit('missing')])])] });
    expect(count('missing')).toBe(1);
    echoHits.length = 0;
    await run({ name: 'while blank', nodes: [tg([hit('missing'), ctl('while-controller', 'wb', { condition: '', maxIterations: 5 }, [hit('ok'), hit('missing')])])] });
    expect(count('ok')).toBe(1); // blank enters even after a failure, then stops when the last sample in the loop fails
  });

  it('loop counts: 0 and non-numbers run 0 iterations with a warning; ${var} is resolved first (B10)', async () => {
    echoHits.length = 0;
    const { events } = await run({
      name: 'loop counts',
      nodes: [tg([
        ctl('loop-controller', 'undef', { loops: '${undefinedVar}' }, [hit('undef')]),
        ctl('loop-controller', 'zero', { loops: 0 }, [hit('zero')]),
        ctl('loop-controller', 'text', { loops: 'abc' }, [hit('text')]),
        ctl('loop-controller', 'fromVar', { loops: '${n}' }, [hit('fromVar')]),
        ctl('loop-controller', 'minus', { loops: -2 }, [hit('minus')]),
      ], { threads: 2 })],
    }, { n: '3' });
    expect([count('undef'), count('zero'), count('text'), count('fromVar')]).toEqual([0, 0, 0, 6]);
    const w = warnings(events);
    expect(w.filter((m) => m.startsWith('undef: loops "${undefinedVar}" is not a whole number'))).toHaveLength(1);
    expect(w.filter((m) => m === 'zero: loops is 0; children run 0 times')).toHaveLength(1);
    expect(w.filter((m) => m.startsWith('text: loops "abc"'))).toHaveLength(1);
    expect(w.filter((m) => m.startsWith('fromVar'))).toEqual([]);
    expect(w.filter((m) => m === 'minus: loops -2 is negative; treated as -1 (forever)')).toHaveLength(1);
    expect(count('minus')).toBe(2000); // forever, capped at 1000 per thread

    echoHits.length = 0;
    const zeroGroup = await run({ name: 'tg loops 0', nodes: [tg([hit('never')], { loops: 0 })] });
    expect(count('never')).toBe(0);
    expect(warnings(zeroGroup.events)).toContain('TG: loops is 0; children run 0 times');
  }, 30000);

  it('a nested transaction is not counted twice by the outer transaction (B11)', async () => {
    const { steps } = await run({
      name: 'nested tx',
      nodes: [tg([ctl('transaction-controller', 'outer', {}, [ctl('transaction-controller', 'inner', {}, [hit('slow'), hit('slow')])])])],
    });
    const inner = steps.find((s) => s.nodeName === 'inner');
    const outer = steps.find((s) => s.nodeName === 'outer');
    expect(inner.output).toBe('Transaction: 2 samples');
    expect(outer.output).toBe('Transaction: 2 samples');
    expect(outer.duration).toBe(inner.duration);
    expect(outer.duration).toBeGreaterThanOrEqual(380);
  });

  it('a sampler header replaces a header manager entry that differs only in case (item 8)', async () => {
    const { steps } = await run({
      name: 'header case',
      nodes: [tg([
        { name: 'hm', type: 'http-header-manager', config: { headers: [{ name: 'X-Token', value: 'from-manager' }] } },
        http_('req', `${echoBase}/headers`, [], { headers: { 'x-token': 'from-sampler' } }),
      ])],
    });
    const body = JSON.parse(steps[0].output);
    expect(body.headers['x-token']).toBe('from-sampler');
  });

  it('a post-processor that throws fails only its step; the run goes on', async () => {
    const { completed, steps } = await run({
      name: 'bad post-processor',
      nodes: [tg([
        http_('first', `${echoBase}/first`, [{ name: 'bad regex', type: 'regex-extractor', config: { variableName: 'v', regularExpression: '(', template: '$1$' } }]),
        hit('second'),
      ])],
    });
    expect(completed.status).toBe('failed');
    expect(steps.map((s) => `${s.nodeName}=${s.status}`)).toEqual(['first=failed', 'second=passed']);
    expect(steps[0].error).toBeTruthy();
  });
});

describe('global WebSocket /ws (P18)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await app.register(fastifyWebsocket);
    await app.register(websocketRoutes);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  async function subscribe(executionId: string) {
    const ws = await app.injectWS('/ws');
    const frames: any[] = [];
    const completed = new Promise<any>((resolve) => {
      ws.on('message', (data: Buffer) => {
        const frame = JSON.parse(data.toString());
        frames.push(frame);
        if (frame.type === 'execution:completed') resolve(frame);
      });
    });
    ws.send(JSON.stringify({ type: 'subscribe:execution', executionId }));
    return { ws, frames, completed };
  }

  it('streams the events of a plan run to a subscriber, also to one that subscribes after the run ended', async () => {
    const executionId = `test-ws-${Date.now()}`;
    startPlanRun(executionId, { name: 'ws', nodes: [http_('a', `${echoBase}/slow`), http_('b', `${echoBase}/slow`)] } as any);
    const live = await subscribe(executionId);
    const done = await live.completed;
    expect(done).toMatchObject({ executionId, status: 'success', passed: 2 });
    expect(live.frames.map((f) => f.type)).toContain('node:completed');
    expect(live.frames.filter((f) => f.type === 'node:completed').every((f) => f.executionId === executionId)).toBe(true);
    live.ws.terminate();

    const late = await subscribe(executionId);
    expect(await late.completed).toMatchObject({ executionId, status: 'success' });
    expect(late.frames.filter((f) => f.type === 'execution:started')).toHaveLength(1);
    late.ws.terminate();
  });
});
