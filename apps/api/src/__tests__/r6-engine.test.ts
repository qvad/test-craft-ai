/**
 * Round 6 engine fixes (agent 1, plan-runner.ts): boolean config values (A-1), unique node ids
 * (A-2), wall-clock transaction duration (A-3), retries with assumeSuccess (A-4), memory of
 * finished runs (A-5), the result reason (A-6), request fields for response assertions (B-1),
 * cookie clearing controlled by the thread group (B-3), counter reset and increment 0 (B-4),
 * CSV share modes (B-5), quotedData (B-6), throughput style (B-9), limit exports (B-13),
 * plan version (B-14), host resource errors and the run cap exports (C-9), plan warnings.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  startPlanRun,
  subscribeToPlanRun,
  getPlanRunStatus,
  listPlanRuns,
  isPlanRun,
  cancelPlanRun,
  forgetPlanRun,
  isPlanRunRunning,
  runningPlanCount,
  MAX_THREADS,
  MAX_STEPS,
  MAX_CONCURRENT_RUNS,
  type PlanRunEvent,
} from '../modules/hocon/plan-runner.js';
import { getExecutionData } from '../modules/reporting/routes.js';

let seq = 0;
async function runPlan(
  plan: Record<string, unknown>,
  options: { variables?: Record<string, string>; planVersion?: number; planWarnings?: string[] } = {}
) {
  const executionId = `r6e-${Date.now()}-${seq++}`;
  const events: PlanRunEvent[] = [];
  let completed: PlanRunEvent | undefined;
  await new Promise<void>((resolve) => {
    startPlanRun(executionId, plan as never, options);
    subscribeToPlanRun(executionId, (event) => {
      events.push(event);
      if (event.type === 'execution:completed') {
        completed = event;
        resolve();
      }
    });
  });
  const status = getPlanRunStatus(executionId) as any;
  return { executionId, status, events, completed: completed as any, steps: status.results as any[] };
}

const tg = (children: unknown[], config: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  type: 'thread-group',
  name: 'TG',
  config: { threads: 1, loops: 1, ...config },
  children,
  ...extra,
});

/** Mock server: /status/N, /slow/MS, /set-cookie?name&val; anything else echoes the request. */
let server: http.Server;
let base = '';
const requests: Array<{ url: string; method: string; cookie?: string }> = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      requests.push({ url: req.url ?? '', method: req.method ?? '', cookie: req.headers.cookie });
      const parts = url.pathname.split('/');
      if (parts[1] === 'status') {
        res.writeHead(Number(parts[2]) || 200, { 'content-type': 'text/plain' });
        res.end(`status ${parts[2]}`);
      } else if (parts[1] === 'slow') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('slow');
        }, Number(parts[2]) || 100);
      } else if (parts[1] === 'set-cookie') {
        const p = url.searchParams;
        res.writeHead(200, { 'set-cookie': `${p.get('name')}=${p.get('val')}; Path=/` });
        res.end('set');
      } else {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

const get = (name: string, p: string, extra: Record<string, unknown> = {}) => ({
  type: 'http-request', name, config: { method: 'GET', url: `${base}${p}` }, ...extra,
});

/** Query strings the mock server saw for paths that contain `marker`. */
const seen = (marker: string) => requests.filter((r) => r.url.includes(marker)).map((r) => r.url);

describe('A-1: boolean config values', () => {
  it('assumeSuccess = "false" does not accept a 500', async () => {
    const { status } = await runPlan({
      name: 'a1-assume',
      nodes: [tg([get('r', '/status/500', {
        children: [{ type: 'response-assertion', name: 'code', config: { testField: 'response-code', testType: 'equals', patterns: ['500'], assumeSuccess: 'false' } }],
      })])],
    });
    expect(status.result).toBe('failed');
  });

  it('counter perThread = "${__P(f,false)}" shares one counter', async () => {
    const marker = `a1c${seq}`;
    await runPlan({
      name: 'a1-counter',
      nodes: [tg([
        { type: 'counter', name: 'c', config: { variableName: 'n', start: 1, perThread: '${__P(f,false)}' } },
        get('r', `/${marker}?n=\${n}`),
      ], { threads: 2, loops: 1 })],
    }, { variables: { f: 'false' } });
    expect(seen(marker).map((u) => u.split('=')[1]).sort()).toEqual(['1', '2']);
  });

  it('CSV ignoreFirstLine = "false" keeps the first line', async () => {
    const marker = `a1csv${seq}`;
    await runPlan({
      name: 'a1-csv',
      nodes: [tg([
        { type: 'csv-data-set', name: 'csv', config: { variableNames: 'v', data: 'first\nsecond', ignoreFirstLine: 'false' } },
        get('r', `/${marker}?v=\${v}`),
      ])],
    });
    expect(seen(marker)).toEqual([`/${marker}?v=first`]);
  });

  it('clearEachIteration = "${__P(c,false)}" keeps cookies across iterations', async () => {
    const marker = `a1ck${seq}`;
    await runPlan({
      name: 'a1-cookies',
      nodes: [tg([
        { type: 'http-cookie-manager', name: 'cm', config: { clearEachIteration: '${__P(c,false)}' } },
        get('set', `/set-cookie?name=k&val=v&m=${marker}`),
        get('echo', `/${marker}`),
      ], { loops: 2 })],
    }, { variables: { c: 'false' } });
    // Iteration 2 sends set-cookie with the cookie from iteration 1.
    const sets = requests.filter((r) => r.url.includes(`m=${marker}`)).map((r) => r.cookie);
    expect(sets).toEqual([undefined, 'k=v']);
  });

  it('settings.stopOnError = "true" and ${__P(s,true)} stop the run', async () => {
    for (const [value, variables] of [['true', {}], ['${__P(s,true)}', { s: 'true' }]] as const) {
      const { steps } = await runPlan({
        name: 'a1-stop',
        settings: { stopOnError: value },
        nodes: [tg([get('bad', '/status/500'), get('after', '/status/200')])],
      }, { variables });
      expect(steps.map((s) => s.nodeName)).toEqual(['bad']);
    }
  });
});

describe('A-2: duplicate node ids get their own state', () => {
  it('a second counter with the same id counts on its own and runs as id~2', async () => {
    const marker = `a2${seq}`;
    const { events } = await runPlan({
      name: 'a2',
      nodes: [
        { type: 'setup-thread-group', name: 'TG1', config: { threads: 1, loops: 3 }, children: [
          { id: 'cnt', type: 'counter', name: 'a', config: { variableName: 'a', start: 1 } },
          get('r1', `/${marker}?a=\${a}`),
        ] },
        tg([
          { id: 'cnt', type: 'counter', name: 'b', config: { variableName: 'b', start: 100 } },
          { id: 'dup', ...get('r2', `/${marker}?b=\${b}`) },
          { id: 'dup', ...get('r3', `/${marker}?c=1`) },
        ], { loops: 3 }),
      ],
    });
    expect(seen(`${marker}?b`)).toEqual([`/${marker}?b=100`, `/${marker}?b=101`, `/${marker}?b=102`]);
    const sources = new Set(events.filter((e) => e.type === 'node:completed').map((e) => e.sourceNodeId));
    expect(sources.has('dup')).toBe(true);
    expect(sources.has('dup~2')).toBe(true);
  });
});

describe('A-3: transaction duration is the wall clock', () => {
  it('two parallel 300 ms requests make a transaction of about 300 ms, not 600 ms', async () => {
    const { steps } = await runPlan({
      name: 'a3',
      nodes: [tg([{ type: 'transaction-controller', name: 'T', children: [
        { type: 'parallel-controller', name: 'P', children: [get('a', '/slow/300'), get('b', '/slow/300')] },
      ] }])],
    });
    const tx = steps.find((s) => s.nodeType === 'transaction-controller');
    expect(tx.duration).toBeGreaterThanOrEqual(290);
    expect(tx.duration).toBeLessThan(550);
    expect(tx.responseTime).toBe(tx.duration);
  });
});

describe('A-4: retries', () => {
  it('a response that an assumeSuccess assertion accepts is not sent again', async () => {
    const marker = `a4${seq}`;
    const { status } = await runPlan({
      name: 'a4',
      nodes: [tg([get('post', `/status/500?m=${marker}`, {
        retries: 2,
        children: [{ type: 'response-assertion', name: 'code', config: { testField: 'response-code', testType: 'equals', patterns: ['500'], assumeSuccess: true } }],
      })])],
    });
    expect(seen(marker)).toHaveLength(1);
    expect(status.result).toBe('success');
  });

  it('when every attempt fails the error names the number of attempts', async () => {
    const marker = `a4b${seq}`;
    const { steps } = await runPlan({
      name: 'a4b',
      nodes: [tg([get('bad', `/status/500?m=${marker}`, { retries: 2 })])],
    });
    expect(seen(marker)).toHaveLength(3);
    expect(steps[0].error).toMatch(/\(after 3 attempts\)$/);
  });
});

describe('A-6: reason', () => {
  it('explains failed, empty, skipped-only, error and cancelled runs in status, list and the completed event', async () => {
    const failed = await runPlan({ name: 'a6-failed', nodes: [tg([get('ok', '/status/200'), get('bad', '/status/500')])] });
    expect(failed.status.reason).toBe('1 of 2 steps failed');
    expect(failed.completed.reason).toBe('1 of 2 steps failed');
    expect(listPlanRuns().find((r) => r.executionId === failed.executionId)?.reason).toBe('1 of 2 steps failed');

    const empty = await runPlan({ name: 'a6-empty', nodes: [] });
    expect(empty.status.result).toBe('failed');
    expect(empty.status.reason).toBe('No step ran');

    const skipped = await runPlan({ name: 'a6-skipped', nodes: [tg([{ ...get('off', '/status/200'), enabled: false }])] });
    expect(skipped.status.reason).toBe('No step passed: every step was skipped or disabled');

    const error = await runPlan({ name: 'a6-error', nodes: [tg([], { threads: 500 })] });
    expect(error.status.result).toBe('error');
    expect(error.status.reason).toMatch(/limit is 200/);

    const ok = await runPlan({ name: 'a6-ok', nodes: [tg([get('ok', '/status/200')])] });
    expect(ok.status.reason).toBeUndefined();

    const executionId = `r6e-cancel-${seq++}`;
    const done = new Promise<PlanRunEvent>((resolve) => {
      startPlanRun(executionId, { name: 'a6-cancel', nodes: [tg([get('slow', '/slow/2000')])] } as never);
      subscribeToPlanRun(executionId, (e) => { if (e.type === 'execution:completed') resolve(e); });
    });
    await new Promise((r) => setTimeout(r, 100));
    cancelPlanRun(executionId);
    expect((await done).reason).toBe('The run was cancelled');
  });
});

describe('B-1: request fields for response assertions', () => {
  it('request-data tests the body that was sent, not the response body', async () => {
    const { steps } = await runPlan({
      name: 'b1',
      nodes: [tg([{
        type: 'http-request', name: 'post',
        config: { method: 'POST', url: `${base}/echo`, bodyData: 'hello-request', headers: { 'X-Probe': 'yes' } },
        children: [
          { type: 'response-assertion', name: 'data', config: { testField: 'request-data', testType: 'contains', patterns: ['hello-request'] } },
          { type: 'response-assertion', name: 'headers', config: { testField: 'request-headers', testType: 'contains', patterns: ['X-Probe: yes'] } },
        ],
      }])],
    });
    expect(steps[0].assertions.map((a: any) => [a.name, a.passed])).toEqual([['data', true], ['headers', true]]);
  });
});

describe('B-2: encode = false survives http-request-defaults', () => {
  it('a default parameter with encode = false is sent as written', async () => {
    const marker = `b2d${seq}`;
    await runPlan({
      name: 'b2d',
      nodes: [tg([
        { type: 'http-request-defaults', name: 'defaults', config: { parameters: [{ name: 'tok', value: 'abc%3D%3D', encode: false }] } },
        { type: 'http-request', name: 'get', config: { method: 'GET', url: `${base}/echo`, parameters: [{ name: 'm', value: marker }] } },
      ])],
    });
    const sent = requests.find((r) => r.url.includes(marker));
    expect(sent?.url).toContain('tok=abc%3D%3D');
    expect(sent?.url).not.toContain('%253D');
  });
});

describe('B-3: cookie manager controlled by the thread group', () => {
  it('sameUserOnNextIteration = false clears cookies at each iteration', async () => {
    const marker = `b3${seq}`;
    await runPlan({
      name: 'b3',
      nodes: [tg([
        { type: 'http-cookie-manager', name: 'cm', config: { controlledByThreadGroup: true } },
        get('set', `/set-cookie?name=k&val=v&m=${marker}`),
      ], { loops: 2, sameUserOnNextIteration: false })],
    });
    expect(requests.filter((r) => r.url.includes(`m=${marker}`)).map((r) => r.cookie)).toEqual([undefined, undefined]);
  });
});

describe('B-4: counter increment 0 and reset per thread group iteration', () => {
  it('increment = 0 keeps the value', async () => {
    const marker = `b4a${seq}`;
    await runPlan({
      name: 'b4a',
      nodes: [tg([
        { type: 'counter', name: 'c', config: { variableName: 'n', start: 5, increment: 0 } },
        get('r', `/${marker}?n=\${n}`),
      ], { loops: 3 })],
    });
    expect(seen(marker)).toEqual([`/${marker}?n=5`, `/${marker}?n=5`, `/${marker}?n=5`]);
  });

  it('a per-thread counter with resetOnThreadGroupIteration restarts at each iteration', async () => {
    const marker = `b4b${seq}`;
    await runPlan({
      name: 'b4b',
      nodes: [tg([{ type: 'loop-controller', name: 'L', config: { loops: 2 }, children: [
        { type: 'counter', name: 'c', config: { variableName: 'n', start: 1, perThread: true, resetOnThreadGroupIteration: true } },
        get('r', `/${marker}?n=\${n}`),
      ] }], { loops: 2 })],
    });
    expect(seen(marker).map((u) => u.split('=')[1])).toEqual(['1', '2', '1', '2']);
  });
});

describe('B-5: CSV share modes', () => {
  it('shareMode.all shares one cursor per file across thread groups', async () => {
    const marker = `b5a${seq}`;
    const csv = (name: string) => ({ type: 'csv-data-set', name, config: { filename: 'users.csv', data: 'a\nb\nc', variableNames: 'u', shareMode: 'shareMode.all' } });
    await runPlan({
      name: 'b5a',
      nodes: [
        { type: 'setup-thread-group', name: 'S', config: { threads: 1, loops: 1 }, children: [csv('c1'), get('r', `/${marker}?u=\${u}`)] },
        tg([csv('c2'), get('r', `/${marker}?u=\${u}`)]),
      ],
    });
    expect(seen(marker)).toEqual([`/${marker}?u=a`, `/${marker}?u=b`]);
  });

  it('shareMode.group shares the file within a group and not across groups', async () => {
    const marker = `b5b${seq}`;
    const csv = (name: string, v: string) => ({ type: 'csv-data-set', name, config: { filename: 'users.csv', data: 'a\nb\nc', variableNames: v, shareMode: 'shareMode.group' } });
    await runPlan({
      name: 'b5b',
      nodes: [
        { type: 'setup-thread-group', name: 'S', config: { threads: 1, loops: 1 }, children: [csv('c1', 'x'), csv('c2', 'y'), get('r', `/${marker}?x=\${x}&y=\${y}`)] },
        tg([csv('c3', 'x'), get('r', `/${marker}?x=\${x}`)]),
      ],
    });
    expect(seen(marker)).toEqual([`/${marker}?x=a&y=b`, `/${marker}?x=a`]);
  });
});

describe('B-6: quotedData', () => {
  it('quotedData = false keeps quotes as ordinary characters', async () => {
    const marker = `b6${seq}`;
    await runPlan({
      name: 'b6',
      nodes: [tg([
        { type: 'csv-data-set', name: 'csv', config: { variableNames: 'v,w', data: '"a,b",c', quotedData: false } },
        get('r', `/${marker}?v=\${v}&w=\${w}`),
      ])],
    });
    expect(seen(marker)).toEqual([`/${marker}?v=%22a&w=b%22`]);
  });
});

describe('B-9: throughput controller style', () => {
  it('style = "Total" is read case-insensitively; an unknown style warns and uses percent', async () => {
    const marker = `b9${seq}`;
    await runPlan({
      name: 'b9',
      nodes: [tg([{ type: 'throughput-controller', name: 'T', config: { style: 'Total', maxThroughput: 1 }, children: [get('r', `/${marker}`)] }], { loops: 3 })],
    });
    expect(seen(marker)).toHaveLength(1);

    const { status } = await runPlan({
      name: 'b9b',
      nodes: [tg([{ type: 'throughput-controller', name: 'T', config: { style: 'per-cent' }, children: [get('r', '/status/200')] }])],
    });
    expect(status.warnings.some((w: string) => w.includes('unknown style "per-cent"'))).toBe(true);
  });
});

describe('B-13 / C-9: exported limits and run counts', () => {
  it('exports the limits the validator and the execute route use', () => {
    expect(MAX_THREADS).toBe(200);
    expect(MAX_STEPS).toBe(10000);
    expect(MAX_CONCURRENT_RUNS).toBe(Number(process.env.PLAN_MAX_CONCURRENT_RUNS) || 20);
  });

  it('runningPlanCount and isPlanRunRunning follow a run', async () => {
    const before = runningPlanCount();
    const executionId = `r6e-count-${seq++}`;
    const done = new Promise<void>((resolve) => {
      startPlanRun(executionId, { name: 'c9-count', nodes: [tg([get('slow', '/slow/300')])] } as never);
      subscribeToPlanRun(executionId, (e) => { if (e.type === 'execution:completed') resolve(); });
    });
    expect(runningPlanCount()).toBe(before + 1);
    expect(isPlanRunRunning(executionId)).toBe(true);
    expect(forgetPlanRun(executionId)).toBe(false);
    await done;
    expect(runningPlanCount()).toBe(before);
    expect(isPlanRunRunning(executionId)).toBe(false);
  });
});

describe('C-9: host resource errors', () => {
  it('an EMFILE error is marked as a host problem and makes the result error', async () => {
    const { status, steps } = await runPlan({
      name: 'c9',
      nodes: [tg([{ type: 'script-sampler', name: 's', config: { script: "throw new Error('EMFILE: too many open files')" } }])],
    });
    expect(steps[0].error).toMatch(/^TestCraft host resource limit \(EMFILE\), not a response from the system under test: /);
    expect(status.result).toBe('error');
    expect(status.reason).toMatch(/Host resource limit reached on the TestCraft server \(EMFILE\): 1 steps could not send their request/);
    expect(status.warnings.some((w: string) => w.includes('1 steps could not send their request'))).toBe(true);
  });
});

describe('B-14 and plan warnings', () => {
  it('planVersion is in status, list items and the completed event; plan warnings are run warnings', async () => {
    const { executionId, status, completed } = await runPlan(
      { name: 'b14', nodes: [tg([get('ok', '/status/200')])] },
      { planVersion: 7, planWarnings: ['Duplicate node id "x"'] }
    );
    expect(status.planVersion).toBe(7);
    expect(completed.planVersion).toBe(7);
    expect(listPlanRuns().find((r) => r.executionId === executionId)?.planVersion).toBe(7);
    expect(status.warnings).toContain('Plan check: Duplicate node id "x"');
  });
});

describe('A-5: memory of finished runs', () => {
  it('a finished run replays only start, log, error and completed events', async () => {
    const { executionId } = await runPlan({ name: 'a5-compact', nodes: [tg([get('ok', '/status/200'), get('bad', '/status/500')])] });
    const replay: string[] = [];
    subscribeToPlanRun(executionId, (e) => replay.push(e.type));
    expect(replay[0]).toBe('execution:started');
    expect(replay.at(-1)).toBe('execution:completed');
    expect(replay.some((t) => t === 'node:started' || t === 'node:completed')).toBe(false);
    // Status still has every step.
    expect((getPlanRunStatus(executionId) as any).results).toHaveLength(2);
  });

  it('forgetPlanRun removes a finished run from the run list and the reports store', async () => {
    const { executionId } = await runPlan({ name: 'a5-forget', nodes: [tg([get('ok', '/status/200')])] });
    expect(getExecutionData(executionId)).toBeDefined();
    expect(forgetPlanRun(executionId)).toBe(true);
    expect(isPlanRun(executionId)).toBe(false);
    expect(getExecutionData(executionId)).toBeUndefined();
  });

  it('keeps at most 100 000 steps over finished runs, dropping the oldest first', async () => {
    // Each run records 9 999 failure steps without I/O (an unsupported controller in a loop).
    const plan = { name: 'a5-budget', nodes: [tg([{ type: 'loop-controller', name: 'L', config: { loops: 9999 }, children: [{ type: 'nope-controller', name: 'x' }] }])] };
    const ids: string[] = [];
    for (let i = 0; i < 11; i++) ids.push((await runPlan(plan)).executionId);
    expect(isPlanRun(ids[0])).toBe(false);
    expect(getExecutionData(ids[0])).toBeUndefined();
    expect(isPlanRun(ids[10])).toBe(true);
    const kept = listPlanRuns().filter((r) => r.status !== 'running').reduce((sum, r) => sum + Number(r.totalTests), 0);
    expect(kept).toBeLessThanOrEqual(100_000);
  }, 120_000);
});
