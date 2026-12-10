// Lifecycle check: timeouts and cancels must not leave containers or processes behind,
// and teardown thread groups must run after a cancel or a stop-on-error.
//
//   node examples/feature-check/lifecycle.mjs [--api http://localhost:3000] [--only text]
//
// Needs the API running and Docker. Uses the alpine:3.20 image.
import { execFileSync } from 'node:child_process';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const API = arg('--api', process.env.TESTCRAFT_API_URL || 'http://localhost:3000');
const ONLY = arg('--only', '');

let seq = 0;
const node = (type, name, config = {}, children = []) => ({ id: `l${++seq}`, type, name, config, children });
const tg = (type, name, children, config = {}) => node(type, name, { threads: 1, loops: 1, onSampleError: 'continue', ...config }, children);
const sleepContainer = (name, seconds, extra = {}) =>
  node('docker-run', name, { imageName: 'alpine', imageTag: '3.20', name, command: 'sleep', args: [String(seconds)], ...extra });

const sh = (cmd, args) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8' }).trim(); } catch { return ''; }
};
const containers = (prefix) => sh('docker', ['ps', '-a', '--filter', `name=${prefix}`, '--format', '{{.Names}}']).split('\n').filter(Boolean);
const processes = (marker) => sh('pgrep', ['-f', marker]).split('\n').filter(Boolean);
const cleanup = (prefix) => { for (const c of containers(prefix)) sh('docker', ['rm', '-f', c]); };

async function api(path, init) {
  const headers = init?.body ? { 'content-type': 'application/json' } : {};
  const res = await fetch(`${API}/api/v1${path}`, { headers, ...init });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}
async function start(name, nodes, settings) {
  const res = await api('/plans/execute', { method: 'POST', body: JSON.stringify({ plan: { name: `lifecycle: ${name}`, nodes, settings } }) });
  if (res.status !== 202) throw new Error(`execute returned ${res.status}`);
  return res.body.executionId;
}
async function finish(id, limitMs = 120000) {
  const until = Date.now() + limitMs;
  while (Date.now() < until) {
    const run = (await api(`/executions/${id}`)).body;
    if (run.status !== 'running') return run;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`run ${id} still running after ${limitMs} ms`);
}
const waitFor = async (check, ms) => {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await check()) return true; await new Promise((r) => setTimeout(r, 250)); }
  return false;
};
const step = (run, name) => run.results.find((s) => s.nodeName === name);

const cases = [
  {
    name: 'docker-run timeout stops the container',
    async run() {
      cleanup('lc-timeout');
      const run = await finish(await start(this.name, [tg('thread-group', 'main', [sleepContainer('lc-timeout', 300, { timeout: 3000 })])]));
      const s = step(run, 'lc-timeout');
      const left = await waitFor(() => containers('lc-timeout').length === 0, 15000) ? [] : containers('lc-timeout');
      cleanup('lc-timeout');
      if (s?.status !== 'failed') return `step status ${s?.status}, expected failed`;
      if (left.length) return `container still there: ${left.join(', ')}`;
      return null;
    },
  },
  {
    name: 'cancel stops a running docker-run container',
    async run() {
      cleanup('lc-cancel');
      const id = await start(this.name, [tg('thread-group', 'main', [sleepContainer('lc-cancel', 300, { timeout: 600000 })])]);
      if (!await waitFor(() => containers('lc-cancel').length > 0, 30000)) return 'container never started';
      await api(`/executions/${id}/cancel`, { method: 'POST' });
      const run = await finish(id);
      const left = await waitFor(() => containers('lc-cancel').length === 0, 20000) ? [] : containers('lc-cancel');
      cleanup('lc-cancel');
      if (run.result !== 'cancelled') return `result ${run.result}, expected cancelled`;
      if (left.length) return `container still there: ${left.join(', ')}`;
      return null;
    },
  },
  {
    name: 'cancel stops a running shell command',
    async run() {
      const marker = `lc-shell-${Date.now()}`;
      const id = await start(this.name, [tg('thread-group', 'main', [node('shell-command', 'sleeper', { command: 'sh', arguments: ['-c', `sleep 300; echo ${marker}`] })])]);
      if (!await waitFor(() => processes(marker).length > 0, 10000)) return 'process never started';
      await api(`/executions/${id}/cancel`, { method: 'POST' });
      await finish(id);
      const gone = await waitFor(() => processes(marker).length === 0, 10000);
      if (!gone) { for (const p of processes(marker)) sh('kill', [p]); return 'process still running after cancel'; }
      return null;
    },
  },
  {
    name: 'teardown runs after cancel',
    async run() {
      cleanup('lc-td');
      const id = await start(this.name, [
        tg('setup-thread-group', 'setup', [sleepContainer('lc-td-db', 300, { detach: true })]),
        tg('thread-group', 'main', [node('shell-command', 'long', { command: 'sleep', arguments: ['300'] })]),
        tg('teardown-thread-group', 'teardown', [node('docker-stop', 'stop db', { containerName: 'lc-td-db', remove: true })]),
      ]);
      if (!await waitFor(async () => (await api(`/executions/${id}`)).body.results?.some((s) => s.nodeName === 'lc-td-db'), 30000)) return 'setup never finished';
      await new Promise((r) => setTimeout(r, 500));
      await api(`/executions/${id}/cancel`, { method: 'POST' });
      const run = await finish(id);
      const stop = step(run, 'stop db');
      const left = containers('lc-td');
      cleanup('lc-td');
      if (run.result !== 'cancelled') return `result ${run.result}, expected cancelled`;
      if (stop?.status !== 'passed') return `teardown step ${stop ? stop.status : 'did not run'}`;
      if (left.length) return `container still there: ${left.join(', ')}`;
      return null;
    },
  },
  {
    name: 'teardown runs after stop-on-error',
    async run() {
      const run = await finish(await start(this.name, [
        tg('thread-group', 'main', [node('shell-command', 'broken', { command: 'sh', arguments: ['-c', 'exit 1'] }), node('shell-command', 'never', { command: 'true' })], { onSampleError: 'stoptest' }),
        tg('teardown-thread-group', 'teardown', [node('shell-command', 'cleanup', { command: 'true' })]),
      ]));
      if (step(run, 'never')) return 'the step after the error ran';
      if (step(run, 'cleanup')?.status !== 'passed') return 'teardown did not run';
      if (run.result !== 'failed') return `result ${run.result}, expected failed`;
      return null;
    },
  },
  {
    name: 'teardown runs when setup fails',
    async run() {
      const run = await finish(await start(this.name, [
        tg('setup-thread-group', 'setup', [node('shell-command', 'broken setup', { command: 'sh', arguments: ['-c', 'exit 2'] })], { onSampleError: 'stoptest' }),
        tg('thread-group', 'main', [node('shell-command', 'main step', { command: 'true' })]),
        tg('teardown-thread-group', 'teardown', [node('shell-command', 'cleanup', { command: 'true' })]),
      ]));
      if (step(run, 'main step')) return 'main ran after setup stopped the test';
      if (step(run, 'cleanup')?.status !== 'passed') return 'teardown did not run';
      return null;
    },
  },
  {
    name: 'database that never gets ready fails the step',
    async run() {
      cleanup('lc-nodb');
      // A postgres image with a bad command: the container exits, so it never accepts connections.
      const run = await finish(await start(this.name, [tg('thread-group', 'main', [
        node('docker-run', 'lc-nodb', { imageName: 'postgres', imageTag: '16-alpine', name: 'lc-nodb', command: 'sh', args: ['-c', 'exit 0'], healthCheckTimeout: 5000 }),
      ])]));
      cleanup('lc-nodb');
      const s = step(run, 'lc-nodb');
      if (s?.status !== 'failed') return `step status ${s?.status}, expected failed`;
      return null;
    },
  },
  {
    name: 'run status shows container output',
    async run() {
      const run = await finish(await start(this.name, [tg('thread-group', 'main', [
        node('docker-run', 'echo', { imageName: 'alpine', imageTag: '3.20', command: 'sh', args: ['-c', 'echo out-marker; echo err-marker >&2; exit 4'] }),
      ])]));
      const s = step(run, 'echo');
      const text = JSON.stringify(s?.output ?? {});
      if (s?.status !== 'failed') return `step status ${s?.status}, expected failed`;
      if (!text.includes('out-marker') || !text.includes('err-marker')) return `output missing from run status: ${text.slice(0, 200)}`;
      return null;
    },
  },
];

const results = [];
for (const c of cases.filter((c) => !ONLY || c.name.includes(ONLY))) {
  let problem;
  const t0 = Date.now();
  try { problem = await c.run(); } catch (err) { problem = String(err instanceof Error ? err.message : err); }
  results.push({ name: c.name, ok: !problem });
  console.log(`${problem ? 'BAD ' : 'OK  '} ${c.name.padEnd(48)} ${((Date.now() - t0) / 1000).toFixed(1)} s ${problem ?? ''}`);
}
const bad = results.filter((r) => !r.ok).length;
console.log(`\n${results.length} lifecycle cases: ${results.length - bad} behaved as expected, ${bad} did not.`);
process.exit(bad ? 1 : 0);
