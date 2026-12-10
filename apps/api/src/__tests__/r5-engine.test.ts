/**
 * Round 5 engine and report fixes (agent 1): parallel-controller branch state (A-1, A-2),
 * DecimalFormat for counter and random-variable formats (A-3), promoted sub-results on the
 * event stream (A-4), cookie path match and replacement (A-5), cookie manager vs header
 * manager Cookie (A-7c), run warnings in reports (B-4), thread cap after resolution (C-4),
 * node timeout stops the process (C-8b), summary status and list errors (C-9), one run limit (C-10).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { existsSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import {
  startPlanRun,
  subscribeToPlanRun,
  getPlanRunStatus,
  getPlanRunReport,
  isPlanRun,
  decimalFormat,
  type PlanRunEvent,
} from '../modules/hocon/plan-runner.js';
import { reportingRoutes, recordPlanRun, getExecutionData, MAX_KEPT_RUNS } from '../modules/reporting/routes.js';

let seq = 0;
async function runPlan(plan: Record<string, unknown>, variables: Record<string, string> = {}) {
  const executionId = `r5e-${Date.now()}-${seq++}`;
  const events: PlanRunEvent[] = [];
  let completed: PlanRunEvent | undefined;
  await new Promise<void>((resolve) => {
    startPlanRun(executionId, plan as never, { variables });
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

const tg = (children: unknown[], config: Record<string, unknown> = {}) => ({
  type: 'thread-group',
  name: 'TG',
  config: { threads: 1, loops: 1, ...config },
  children,
});

/** Mock server: /status/N, /slow/MS, /set-cookie?name&val&path; anything else echoes the Cookie header. */
let server: http.Server;
let base = '';
const requests: Array<{ url: string; at: number; cookie?: string }> = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      requests.push({ url: req.url ?? '', at: Date.now(), cookie: req.headers.cookie });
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
        res.writeHead(200, { 'set-cookie': `${p.get('name')}=${p.get('val')}; Path=${p.get('path') ?? '/'}` });
        res.end('set');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ url: req.url, cookie: req.headers.cookie ?? null }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

const get = (name: string, p: string, children?: unknown[]) => ({
  type: 'http-request', name, config: { method: 'GET', url: `${base}${p}` }, ...(children ? { children } : {}),
});

/** The Cookie header the mock server saw for the request whose URL contains `marker`. */
const cookieFor = (marker: string) => requests.filter((r) => r.url.includes(marker)).map((r) => r.cookie);

describe('A-1: parallel-controller branches have their own transaction scope', () => {
  it('a failure in a sibling branch is not hidden inside a parent-sample transaction', async () => {
    const { status, steps } = await runPlan({
      name: 'a7min',
      nodes: [tg([{ type: 'parallel-controller', name: 'Par', children: [
        { type: 'transaction-controller', name: 'Tx', config: { generateParentSample: true }, children: [get('slow ok', '/slow/150?a1')] },
        get('plain 500', '/status/500?a1'),
      ] }])],
    });
    expect(status.result).toBe('failed');
    const names = steps.map((s) => s.nodeName).sort();
    expect(names).toEqual(['Tx', 'plain 500']);
    expect(steps.find((s) => s.nodeName === 'plain 500').status).toBe('failed');
    const tx = steps.find((s) => s.nodeName === 'Tx');
    expect(tx.status).toBe('passed');
    expect(tx.output).not.toContain('plain 500');
  });

  it('two parent-sample transactions in parallel do not nest', async () => {
    const { status, steps } = await runPlan({
      name: 'a7hide',
      nodes: [tg([{ type: 'parallel-controller', name: 'Par', children: [
        { type: 'transaction-controller', name: 'Tx A', config: { generateParentSample: true }, children: [get('A slow', '/slow/150?hA'), get('A echo', '/echo?hA')] },
        { type: 'transaction-controller', name: 'Tx B', config: { generateParentSample: true }, children: [get('B slow', '/slow/50?hB'), get('B 500', '/status/500?hB')] },
      ] }])],
    });
    expect(steps.map((s) => s.nodeName).sort()).toEqual(['Tx A', 'Tx B']);
    const a = steps.find((s) => s.nodeName === 'Tx A');
    const b = steps.find((s) => s.nodeName === 'Tx B');
    expect(a.status).toBe('passed');
    expect(a.output).not.toContain('B 500');
    expect(b.status).toBe('failed');
    expect(b.output).toContain('B 500');
    expect(status.result).toBe('failed');
  });

  it('the last-sample result after a parallel controller is the AND of the branches', async () => {
    // The slow passing branch ends last: with one shared state it would win and the while loop go on.
    const { steps } = await runPlan({
      name: 'par-last',
      nodes: [tg([{ type: 'while-controller', name: 'W', config: { condition: 'LAST', maxIterations: 3 }, children: [
        { type: 'parallel-controller', name: 'Par', children: [get('slow ok', '/slow/150?last'), get('fast 500', '/status/500?last')] },
      ] }])],
    });
    expect(steps.filter((s) => s.nodeName === 'slow ok')).toHaveLength(1);
  });
});

describe('A-2: parallel branches end before the controller, the thread and the run', () => {
  it('a stop-thread in one branch waits for its siblings; nothing is recorded after completion', async () => {
    const { completed, status, executionId } = await runPlan({
      name: 'a7orphan',
      nodes: [tg([{ type: 'parallel-controller', name: 'Par', children: [
        get('slow', '/slow/300?orphan=1'), get('fail', '/status/500?orphan=2'),
      ] }], { onSampleError: 'stopthread' })],
    });
    expect(completed.totalTests).toBe(2);
    expect(status.results.map((s: any) => s.nodeName).sort()).toEqual(['fail', 'slow']);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const later = getPlanRunStatus(executionId) as any;
    expect(later.totalTests).toBe(2);
    expect(later.result).toBe('failed');
  });

  it('start-next-loop in one branch takes effect after the other branches end', async () => {
    const { steps } = await runPlan({
      name: 'par-snl',
      nodes: [tg([
        { type: 'parallel-controller', name: 'Par', children: [get('slow ok', '/slow/150?snl'), get('fast 500', '/status/500?snl')] },
        get('after', '/echo?snl-after'),
      ], { loops: 2, onSampleError: 'startnextloop' })],
    });
    expect(steps.filter((s) => s.nodeName === 'slow ok')).toHaveLength(2);
    expect(steps.filter((s) => s.nodeName === 'fast 500')).toHaveLength(2);
    expect(steps.filter((s) => s.nodeName === 'after')).toHaveLength(0);
  });
});

describe('A-3: DecimalFormat patterns', () => {
  it('formats like java.text.DecimalFormat', () => {
    expect(decimalFormat(6, 'USER_000')).toBe('USER_006');
    expect(decimalFormat(1, 'ID-000')).toBe('ID-001');
    expect(decimalFormat(1500, '#,##0.00')).toBe('1,500.00');
    expect(decimalFormat(1234567, '#,##0')).toBe('1,234,567');
    expect(decimalFormat(6, '000')).toBe('006');
    expect(decimalFormat(1234, '00')).toBe('1234');
    expect(decimalFormat(7, "'#'000")).toBe('#007');
    expect(decimalFormat(7, "0' items'")).toBe('7 items');
    expect(decimalFormat(2.5, '0.##')).toBe('2.5');
    expect(decimalFormat(2.5, '0')).toBe('2'); // HALF_EVEN
    expect(decimalFormat(3.5, '0')).toBe('4');
    expect(decimalFormat(0, '#')).toBe('0');
    expect(decimalFormat(-5, 'A0')).toBe('-A5');
    expect(decimalFormat(5, '0;(0)')).toBe('5');
    expect(decimalFormat(3, 'EVENT_0_END')).toBe('EVENT_3_END');
  });

  it('falls back to the plain number for patterns it does not support', () => {
    expect(decimalFormat(5, '')).toBe('5');
    expect(decimalFormat(5, '0.0E0')).toBe('5');
    expect(decimalFormat(5, '0%')).toBe('5');
    expect(decimalFormat(5, '0.0.0')).toBe('5');
    expect(decimalFormat(5, '0#')).toBe('5');
    expect(decimalFormat(5, "'open")).toBe('5');
  });

  it('counter format and random-variable outputFormat use it in a run', async () => {
    await runPlan({
      name: 'a4fmt',
      nodes: [tg([
        { type: 'random-variable', name: 'rv', config: { variableName: 'user', minimum: 1, maximum: 9, outputFormat: 'USER_000', seed: 1 } },
        { type: 'counter', name: 'ctr', config: { variableName: 'c', start: 1, format: 'ID-000' } },
        { type: 'counter', name: 'ctr2', config: { variableName: 'd', start: 1500, format: '#,##0.00' } },
        get('S', '/echo?fmt=1&user=${user}&c=${c}&d=${d}'),
      ])],
    });
    const url = requests.filter((r) => r.url.includes('fmt=1')).map((r) => decodeURIComponent(r.url))[0];
    expect(url).toMatch(/user=USER_00[1-9]&c=ID-001&d=1,500\.00/);
  });
});

describe('A-4: promoted sub-results are sent again on the event stream', () => {
  it('re-emits node:completed with promoted: true and no subResult', async () => {
    const { events, steps } = await runPlan({
      name: 'a4-promote',
      nodes: [tg([{ type: 'transaction-controller', name: 'Tx', config: { generateParentSample: true }, children: [
        get('ok', '/echo?promote'), get('500', '/status/500?promote'), get('never', '/echo?promote-never'),
      ] }], { onSampleError: 'stopthread' })],
    });
    const completed = events.filter((e) => e.type === 'node:completed');
    const subs = completed.filter((e) => e.subResult === true);
    const promoted = completed.filter((e) => e.promoted === true);
    expect(subs.map((e) => e.nodeName)).toEqual(['ok', '500']);
    expect(promoted.map((e) => e.nodeId)).toEqual(subs.map((e) => e.nodeId));
    for (const event of promoted) expect('subResult' in event).toBe(false);
    // A stream client that counts events without subResult sees the status endpoint's steps.
    const topLevel = new Set(completed.filter((e) => !e.subResult).map((e) => e.nodeId));
    expect(topLevel.size).toBe(steps.length);
  });
});

describe('A-5 / A-7(c): cookies', () => {
  it('matches cookie paths on "/" boundaries and sends longer paths first', async () => {
    await runPlan({
      name: 'cookie-path',
      nodes: [tg([
        { type: 'http-cookie-manager', name: 'CM', config: { cookies: [
          { name: 'root', value: 'r', domain: '127.0.0.1', path: '/' },
          { name: 'deep', value: 'd', domain: '127.0.0.1', path: '/echo' },
        ] } },
        get('exact', '/echo?cp=exact'),
        get('child', '/echo/x?cp=child'),
        get('prefix only', '/echoes?cp=prefix'),
      ])],
    });
    expect(cookieFor('cp=exact')).toEqual(['deep=d; root=r']);
    expect(cookieFor('cp=child')).toEqual(['deep=d; root=r']);
    expect(cookieFor('cp=prefix')).toEqual(['root=r']);
  });

  it('a server cookie replaces a user-defined cookie without a domain', async () => {
    await runPlan({
      name: 'cookie-blank-domain',
      nodes: [tg([
        { type: 'http-cookie-manager', name: 'CM', config: { cookies: [{ name: 'g', value: 'preset', domain: '', path: '/' }] } },
        get('before', '/echo?bd=before'),
        get('set', '/set-cookie?name=g&val=server&path=/'),
        get('after', '/echo?bd=after'),
      ])],
    });
    expect(cookieFor('bd=before')).toEqual(['g=preset']);
    expect(cookieFor('bd=after')).toEqual(['g=server']);
  });

  it('cookie-manager cookies replace a header-manager Cookie header only when some match', async () => {
    const hm = { type: 'http-header-manager', name: 'HM', config: { headers: [{ name: 'cookie', value: 'manual=1' }] } };
    await runPlan({
      name: 'cookie-vs-header',
      nodes: [tg([
        { type: 'http-cookie-manager', name: 'CM', config: { cookies: [{ name: 'm', value: '1', domain: '127.0.0.1', path: '/echo' }] } },
        get('managed', '/echo?hm=managed', [hm]),
        get('unmanaged', '/other?hm=unmanaged', [hm]),
      ])],
    });
    expect(cookieFor('hm=managed')).toEqual(['m=1']);
    expect(cookieFor('hm=unmanaged')).toEqual(['manual=1']);
  });
});

describe('B-4: run warnings in reports', () => {
  it('JSON, HTML, JUnit and Markdown reports carry the run warnings; the reports store keeps them', async () => {
    const { executionId } = await runPlan({
      name: 'warn-report',
      nodes: [tg([
        { type: 'loop-controller', name: 'Zero Loop', config: { loops: 0 }, children: [get('never', '/echo?warn-never')] },
        get('ok', '/echo?warn-ok'),
      ])],
    });
    const message = 'Zero Loop: loops is 0; children run 0 times';
    const json = JSON.parse(getPlanRunReport(executionId, 'json') as string);
    expect(json.logs.map((l: any) => l.message)).toContain(message);
    expect(getPlanRunReport(executionId, 'html')).toContain(message);
    expect(getPlanRunReport(executionId, 'junit')).toContain(message);
    const md = getPlanRunReport(executionId, 'markdown') as string;
    expect(md).toContain('## Warnings');
    expect(md).toContain(`- ${message}`);
    expect(getExecutionData(executionId)?.logs?.map((l) => l.message)).toContain(message);
  });
});

describe('C-4: thread cap after variables and __P are resolved', () => {
  const capped = async (config: Record<string, unknown>, variables: Record<string, string> = {}, planVariables?: Record<string, unknown>) => {
    const { status } = await runPlan({ name: 'cap', variables: planVariables, nodes: [tg([get('x', '/echo?cap')], { loops: 0, ...config })] }, variables);
    return status;
  };

  it('counts threads = "${t}" from plan variables', async () => {
    const status = await capped({ threads: '${t}' }, {}, { t: 250 });
    expect(status.result).toBe('error');
    expect(status.error).toMatch(/asks for 250 threads; the limit is 200/);
  });

  it('counts threads = "${__P(t,1)}" from run properties', async () => {
    const status = await capped({ threads: '${__P(t,1)}' }, { t: '250' });
    expect(status.error).toMatch(/asks for 250 threads/);
  });

  it('counts users', async () => {
    const status = await capped({ threads: undefined, users: 250 });
    expect(status.error).toMatch(/asks for 250 threads/);
  });

  it('allows a resolved count under the limit', async () => {
    const status = await capped({ threads: '${__P(t,1)}' }, { t: '3' });
    expect(status.error).toBeUndefined();
  });
});

describe('C-8(b): a node timeout stops the process', () => {
  it('a timed-out shell-command does not keep running', async () => {
    const marker = path.join(os.tmpdir(), `r5e-timeout-${process.pid}-${Date.now()}`);
    rmSync(marker, { force: true });
    const { steps } = await runPlan({
      name: 'shell-timeout',
      nodes: [tg([{ type: 'shell-command', name: 'slow sh', timeout: 300, config: { command: 'sh', arguments: ['-c', `sleep 1; touch ${marker}`] } }])],
    });
    expect(steps[0].status).toBe('failed');
    expect(steps[0].error).toMatch(/timed out after 300 ms/);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const created = existsSync(marker);
    rmSync(marker, { force: true });
    expect(created).toBe(false);
  });
});

describe('C-9 / C-10: reports routes and run limits', () => {
  const step = (status: string) => ({
    id: `s-${status}`, name: status, type: 'http-request', status, startTime: new Date(), endTime: new Date(),
    duration: 1, assertions: [], metrics: { startTime: new Date() }, logs: [],
  });

  it('the summary uses the recorded status and list items have errors', async () => {
    const app = Fastify();
    await app.register(reportingRoutes);
    const id = `r5e-summary-${Date.now()}`;
    recordPlanRun(id, {
      planName: 'summary', steps: [step('passed'), step('error')] as never, startTime: new Date(), endTime: new Date(),
      environment: 'default', status: 'failed',
    });
    const summary = (await app.inject({ method: 'GET', url: `/executions/${id}/summary` })).json();
    expect(summary.status).toBe('failed');
    expect(summary.errors).toBe(1);
    const list = (await app.inject({ method: 'GET', url: `/executions?search=${id}` })).json();
    expect(list.executions[0]).toMatchObject({ id, status: 'failed', errors: 1 });
    await app.close();
  });

  it('the report route includes recorded run logs', async () => {
    const app = Fastify();
    await app.register(reportingRoutes);
    const id = `r5e-logs-${Date.now()}`;
    recordPlanRun(id, {
      planName: 'logs', steps: [step('passed')] as never, startTime: new Date(), endTime: new Date(),
      environment: 'default', status: 'success', logs: [{ timestamp: new Date(), level: 'warn', message: 'loop cap hit' }],
    });
    const report = (await app.inject({ method: 'GET', url: `/executions/${id}/report?format=json` })).json();
    expect(report.logs.map((l: any) => l.message)).toEqual(['loop cap hit']);
    await app.close();
  });

  it('the run lookup keeps as many runs as the reports store (200)', async () => {
    expect(MAX_KEPT_RUNS).toBe(200);
    const first = (await runPlan({ name: 'keep-0', nodes: [] })).executionId;
    for (let i = 1; i <= 60; i++) await runPlan({ name: `keep-${i}`, nodes: [] });
    expect(isPlanRun(first)).toBe(true);
  });
});
