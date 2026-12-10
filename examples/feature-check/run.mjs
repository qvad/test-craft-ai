// Feature check: runs one small plan per feature on a live TestCraft API and checks
// that correct plans pass and broken plans fail with an error.
//
//   node examples/feature-check/run.mjs [--api http://localhost:3000] [--db-port 5433] [--only text] [--json out.json]
//
// Needs: the API running, Docker (docker-run cases, YugabyteDB for the SQL cases).
// Starts its own fixture servers on 18090 (HTTP), 18091 (TCP) and 18092 (WebSocket).
import fs from 'node:fs';
import { startFixtures } from './server.mjs';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const API = arg('--api', process.env.TESTCRAFT_API_URL || 'http://localhost:3000');
const DB_PORT = Number(arg('--db-port', process.env.DB_PORT || 5433));
const ONLY = arg('--only', '');
const JSON_OUT = arg('--json', '');
const F = 'http://127.0.0.1:18090';

// ---------------------------------------------------------------------------
// Plan builders
// ---------------------------------------------------------------------------
let seq = 0;
const node = (type, name, config = {}, children = []) => ({ id: `n${++seq}`, type, name, config, children });
const tg = (children, config = {}) => node('thread-group', 'Users', { threads: 1, loops: 1, onSampleError: 'continue', ...config }, children);
const get = (name, path, children = []) => node('http-request', name, { method: 'GET', url: `${F}${path}` }, children);
const hit = (tag, children = []) => get(`hit ${tag}`, `/hit/${tag}`, children);
const jsonIs = (path, value, name = 'check') => node('json-assertion', name, { jsonPath: path, expectedValue: value });
const status = (code, name = 'check') => node('response-assertion', name, { testField: 'response-code', testType: 'equals', patterns: [String(code)] });
const udv = (vars) => node('user-defined-variables', 'Variables', { variables: Object.entries(vars).map(([name, value]) => ({ name, value })) });
const db = (query) => ({ host: '127.0.0.1', port: DB_PORT, database: 'yugabyte', user: 'yugabyte', password: 'yugabyte', query });

/** An extractor on GET path, then GET /echo?v=${var} that must return the expected value. */
const extract = (extractor, path, expected) => [tg([
  get('source', path, [extractor]),
  get('target', '/echo?v=${got}', [jsonIs('$.value', expected)]),
])];

// ---------------------------------------------------------------------------
// Cases. expect 'pass': run succeeds, no failed step, optional check() returns null.
//        expect 'fail': the step named 'target' fails with an error message.
// ---------------------------------------------------------------------------
const cases = [];
const pass = (feature, nodes, check) => cases.push({ feature, expect: 'pass', nodes, check });
const fail = (feature, nodes) => cases.push({ feature, expect: 'fail', nodes });
const hits = (want) => (h) => {
  const wrong = Object.entries(want).filter(([tag, n]) => (h[tag] ?? 0) !== n);
  return wrong.length ? `hits ${JSON.stringify(h)}, expected ${JSON.stringify(want)}` : null;
};

// Samplers
pass('http-request GET', [tg([get('target', '/json')])]);
fail('http-request GET', [tg([get('target', '/status/500')])]);
pass('http-request POST body', [tg([node('http-request', 'target', { method: 'POST', url: `${F}/echo`, bodyData: 'hello' }, [jsonIs('$.body', 'hello')])])]);
fail('http-request POST body', [tg([node('http-request', 'target', { method: 'POST', url: `${F}/echo`, bodyData: 'hello' }, [jsonIs('$.body', 'bye')])])]);
pass('graphql-request', [tg([node('graphql-request', 'target', { endpoint: `${F}/graphql`, query: '{ shop { name } }' })])]);
fail('graphql-request', [tg([node('graphql-request', 'target', { endpoint: `${F}/graphql`, query: '{ nope }' })])]);
pass('postgresql-request (YugabyteDB)', [tg([node('postgresql-request', 'target', db('SELECT 1 AS one'))])]);
fail('postgresql-request (YugabyteDB)', [tg([node('postgresql-request', 'target', db('SELECT * FROM no_such_table_xyz'))])]);
pass('shell-command', [tg([node('shell-command', 'target', { command: 'sh', arguments: ['-c', 'echo ok'] })])]);
fail('shell-command', [tg([node('shell-command', 'target', { command: 'sh', arguments: ['-c', 'exit 3'] })])]);
pass('script-sampler', [tg([node('script-sampler', 'target', { language: 'javascript', script: "vars.put('x', 1 + 1)" })])]);
fail('script-sampler', [tg([node('script-sampler', 'target', { language: 'javascript', script: "throw new Error('boom')" })])]);
pass('tcp-sampler', [tg([node('tcp-sampler', 'target', { server: '127.0.0.1', port: 18091, requestData: 'ping', timeout: 2000 })])]);
fail('tcp-sampler', [tg([node('tcp-sampler', 'target', { server: '127.0.0.1', port: 18099, requestData: 'ping', timeout: 2000 })])]);
pass('websocket-request', [tg([node('websocket-request', 'target', { serverUrl: 'ws://127.0.0.1:18092', message: 'hi', responsePattern: 'echo:hi' })])]);
fail('websocket-request', [tg([node('websocket-request', 'target', { serverUrl: 'ws://127.0.0.1:18092', message: 'hi', responsePattern: 'nope' })])]);
pass('docker-run', [tg([node('docker-run', 'target', { imageName: 'alpine', imageTag: '3.20', command: 'echo', args: ['hello'], timeout: 120000 })])]);
fail('docker-run', [tg([node('docker-run', 'target', { imageName: 'testcraft-no-such-image', imageTag: 'v0', command: 'true', timeout: 60000 })])]);

// Assertions
pass('response-assertion', [tg([get('target', '/json', [status(200)])])]);
fail('response-assertion', [tg([get('target', '/json', [status(404)])])]);
pass('json-assertion', [tg([get('target', '/json', [jsonIs('$.status', 'ok')])])]);
fail('json-assertion', [tg([get('target', '/json', [jsonIs('$.status', 'down')])])]);
const schema = (required) => node('json-schema-assertion', 'check', { schema: { type: 'object', required, properties: { status: { type: 'string' } } } });
pass('json-schema-assertion', [tg([get('target', '/json', [schema(['status', 'items'])])])]);
fail('json-schema-assertion', [tg([get('target', '/json', [schema(['status', 'missing'])])])]);
pass('duration-assertion', [tg([get('target', '/slow?ms=10', [node('duration-assertion', 'check', { maxDuration: 1000 })])])]);
fail('duration-assertion', [tg([get('target', '/slow?ms=400', [node('duration-assertion', 'check', { maxDuration: 100 })])])]);
pass('size-assertion', [tg([get('target', '/text', [node('size-assertion', 'check', { size: 19, comparisonType: 'equals' })])])]);
fail('size-assertion', [tg([get('target', '/text', [node('size-assertion', 'check', { size: 5, comparisonType: 'equals' })])])]);
pass('xpath-assertion', [tg([get('target', '/xml', [node('xpath-assertion', 'check', { xpath: "//item[@id='1']" })])])]);
fail('xpath-assertion', [tg([get('target', '/xml', [node('xpath-assertion', 'check', { xpath: "//item[@id='9']" })])])]);
pass('xml-assertion', [tg([get('target', '/xml', [node('xml-assertion', 'check', {})])])]);
fail('xml-assertion', [tg([get('target', '/bad-xml', [node('xml-assertion', 'check', {})])])]);

// Extractors: the value feeds the next request; a wrong expression leaves the default.
const ex = (type, config) => node(type, 'extract', { variableName: 'got', defaultValue: 'NOTFOUND', ...config });
pass('json-extractor', extract(ex('json-extractor', { jsonPath: '$.token' }), '/json', 'tok-123'));
fail('json-extractor', extract(ex('json-extractor', { jsonPath: '$.nope' }), '/json', 'tok-123'));
pass('regex-extractor', extract(ex('regex-extractor', { regularExpression: '"token":"([^"]+)"', template: '$1$' }), '/json', 'tok-123'));
fail('regex-extractor', extract(ex('regex-extractor', { regularExpression: '"secret":"([^"]+)"', template: '$1$' }), '/json', 'tok-123'));
pass('boundary-extractor', extract(ex('boundary-extractor', { leftBoundary: '"token":"', rightBoundary: '"' }), '/json', 'tok-123'));
fail('boundary-extractor', extract(ex('boundary-extractor', { leftBoundary: '"secret":"', rightBoundary: '"' }), '/json', 'tok-123'));
pass('css-extractor', extract(ex('css-extractor', { cssSelector: 'h1.title' }), '/html', 'Brass lamp'));
fail('css-extractor', extract(ex('css-extractor', { cssSelector: 'h2.title' }), '/html', 'Brass lamp'));
pass('xpath-extractor', extract(ex('xpath-extractor', { xpathQuery: "//item[@id='2']/name/text()" }), '/xml', 'oak desk'));
fail('xpath-extractor', extract(ex('xpath-extractor', { xpathQuery: "//item[@id='9']/name/text()" }), '/xml', 'oak desk'));

// Controllers: behaviour checked by counting requests on the fixture server.
pass('simple-controller', [tg([node('simple-controller', 'group', {}, [hit('s')])])], hits({ s: 1 }));
pass('loop-controller', [tg([node('loop-controller', 'loop', { loops: 3 }, [hit('l')])])], hits({ l: 3 }));
pass('if-controller (true)', [udv({ flag: 'yes' }), tg([node('if-controller', 'if', { condition: '"${flag}" == "yes"' }, [hit('if')])])], hits({ if: 1 }));
pass('if-controller (false)', [udv({ flag: 'no' }), tg([node('if-controller', 'if', { condition: '"${flag}" == "yes"' }, [hit('if')]), hit('after')])], hits({ after: 1 }));
pass('while-controller', [tg([node('while-controller', 'while', { condition: '', maxIterations: 4 }, [hit('w')])])], hits({ w: 4 }));
fail('while-controller stops on error', [tg([node('while-controller', 'while', { condition: '', maxIterations: 4 }, [get('target', '/status/500')])])]);
pass('foreach-controller', [udv({ item_1: 'a', item_2: 'b', item_3: 'c' }), tg([node('foreach-controller', 'each', { inputVariable: 'item', outputVariable: 'it' }, [hit('fe-${it}')])])], hits({ 'fe-a': 1, 'fe-b': 1, 'fe-c': 1 }));
pass('switch-controller', [tg([node('switch-controller', 'switch', { switchValue: 'second' }, [hit('first'), node('simple-controller', 'second', {}, [hit('second')])])])], hits({ second: 1 }));
pass('transaction-controller', [tg([node('transaction-controller', 'tx', {}, [hit('t1'), hit('t2')])])], hits({ t1: 1, t2: 1 }));
fail('transaction-controller', [tg([node('transaction-controller', 'target', {}, [hit('t1'), get('broken', '/status/500')])])]);
pass('once-only-controller', [tg([node('loop-controller', 'loop', { loops: 3 }, [node('once-only-controller', 'once', {}, [hit('once')]), hit('every')])])], hits({ once: 1, every: 3 }));
pass('random-controller', [tg([node('random-controller', 'random', {}, [hit('r'), hit('r')])])], hits({ r: 1 }));
pass('random-order-controller', [tg([node('random-order-controller', 'shuffle', {}, [hit('a'), hit('b'), hit('c')])])], hits({ a: 1, b: 1, c: 1 }));
pass('interleave-controller', [tg([node('loop-controller', 'loop', { loops: 4 }, [node('interleave-controller', 'interleave', {}, [hit('i1'), hit('i2')])])])], hits({ i1: 2, i2: 2 }));
pass('throughput-controller', [tg([node('loop-controller', 'loop', { loops: 4 }, [node('throughput-controller', 'half', { style: 'percent', percentThroughput: 50 }, [hit('tp')])])])], hits({ tp: 2 }));
pass('runtime-controller', [tg([node('runtime-controller', 'for 1 s', { seconds: 1 }, [get('slow', '/slow?ms=200')])])],
  (h, run) => (run.totalTests >= 3 && run.totalTests <= 6 ? null : `${run.totalTests} samples in 1 s, expected 3 to 6`));
pass('parallel-controller', [tg([node('parallel-controller', 'parallel', {}, [get('p1', '/slow?ms=300'), get('p2', '/slow?ms=300'), get('p3', '/slow?ms=300')])])],
  (h, run) => (run.duration < 800 ? null : `3 x 300 ms took ${run.duration} ms, expected under 800`));

// Timers
pass('constant-timer', [tg([get('t', '/json', [node('constant-timer', 'wait', { delay: 300 })])])],
  (h, run) => (run.duration >= 300 ? null : `run took ${run.duration} ms, expected at least 300`));
pass('uniform-random-timer', [tg([get('t', '/json', [node('uniform-random-timer', 'wait', { delay: 10, range: 20 })])])]);
pass('gaussian-random-timer', [tg([get('t', '/json', [node('gaussian-random-timer', 'wait', { delay: 10, deviation: 5 })])])]);
pass('poisson-random-timer', [tg([get('t', '/json', [node('poisson-random-timer', 'wait', { delay: 10, lambda: 10 })])])]);

// Config elements
pass('http-request-defaults', [node('http-request-defaults', 'defaults', { protocol: 'http', serverName: '127.0.0.1', port: '18090' }), tg([node('http-request', 'rel', { method: 'GET', path: '/hit/defaults' })])], hits({ defaults: 1 }));
pass('http-header-manager', [node('http-header-manager', 'headers', { headers: [{ name: 'X-Check', value: 'yes' }] }), tg([get('target', '/echo', [jsonIs('$.header', 'yes')])])]);
fail('http-header-manager', [tg([get('target', '/echo', [jsonIs('$.header', 'yes')])])]);
pass('csv-data-set', [node('csv-data-set', 'users', { filename: 'users.csv', variableNames: 'name', ignoreFirstLine: true, recycle: true, data: 'name\nann\nbo\n' }), tg([hit('csv-${name}')], { loops: 2 })], hits({ 'csv-ann': 1, 'csv-bo': 1 }));
pass('counter', [tg([node('counter', 'counter', { start: 1, increment: 1, variableName: 'n' }), hit('cnt-${n}')], { loops: 3 })], hits({ 'cnt-1': 1, 'cnt-2': 1, 'cnt-3': 1 }));
pass('random-variable', [tg([node('random-variable', 'rnd', { variableName: 'r', minimum: 5, maximum: 5 }), hit('rv-${r}')])], hits({ 'rv-5': 1 }));
pass('user-defined-variables', [udv({ who: 'udv' }), tg([hit('${who}')])], hits({ udv: 1 }));
pass('__P() property default', [udv({ tag: '${__P(missing_prop,fromdefault)}' }), tg([hit('${tag}')])], hits({ fromdefault: 1 }));

// Thread groups
pass('thread-group threads x loops', [tg([hit('tg')], { threads: 3, loops: 2 })], hits({ tg: 6 }));
pass('setup/teardown thread groups', [
  node('setup-thread-group', 'setup', { threads: 1, loops: 1 }, [hit('setup')]),
  tg([hit('main')]),
  node('teardown-thread-group', 'teardown', { threads: 1, loops: 1 }, [hit('teardown')]),
], hits({ setup: 1, main: 1, teardown: 1 }));

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
async function api(path, init) {
  const res = await fetch(`${API}/api/v1${path}`, { headers: { 'content-type': 'application/json' }, ...init });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}

async function runPlan(name, nodes) {
  const started = await api('/plans/execute', { method: 'POST', body: JSON.stringify({ plan: { name: `feature-check: ${name}`, nodes } }) });
  if (started.status !== 202) throw new Error(`execute returned ${started.status}: ${JSON.stringify(started.body).slice(0, 200)}`);
  const id = started.body.executionId;
  for (let i = 0; i < 600; i++) {
    const run = (await api(`/executions/${id}`)).body;
    if (run.status && run.status !== 'running') return run;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`run ${id} did not finish in 120 s`);
}

function judge(c, run, h) {
  const steps = run.results ?? [];
  const failed = steps.filter((s) => s.status === 'failed');
  const errorOf = (s) => s.error?.message ?? s.error ?? (s.assertions ?? []).find((a) => !a.passed)?.message ?? '';
  if (c.expect === 'pass') {
    if (run.result !== 'success' || failed.length) return { ok: false, detail: `expected pass, got ${run.result}: ${failed.map((s) => `${s.nodeName}: ${errorOf(s)}`).join('; ').slice(0, 200)}` };
    const extra = c.check?.(h, run);
    return extra ? { ok: false, detail: extra } : { ok: true, detail: `${steps.length} steps passed` };
  }
  const target = steps.find((s) => s.nodeName === 'target' && s.status === 'failed');
  if (!target) return { ok: false, detail: `expected step "target" to fail, steps: ${steps.map((s) => `${s.nodeName}=${s.status}`).join(', ')}` };
  const message = String(errorOf(target));
  if (!message) return { ok: false, detail: 'step failed without an error message' };
  if (run.result === 'success') return { ok: false, detail: 'step failed but the run reported success' };
  return { ok: true, detail: message.replace(/\s+/g, ' ').slice(0, 110) };
}

const fixtures = await startFixtures(18090);
const health = await api('/health');
if (health.status !== 200) {
  console.error(`API not reachable at ${API} (HTTP ${health.status}). Start it with: npm run start:api`);
  process.exit(2);
}

const results = [];
for (const c of cases.filter((c) => !ONLY || c.feature.includes(ONLY))) {
  await fetch(`${F}/reset`);
  let verdict;
  try {
    const run = await runPlan(c.feature, c.nodes);
    const h = await (await fetch(`${F}/hits`)).json();
    verdict = judge(c, run, h);
  } catch (err) {
    verdict = { ok: false, detail: String(err instanceof Error ? err.message : err) };
  }
  results.push({ feature: c.feature, expect: c.expect, ...verdict });
  console.log(`${verdict.ok ? 'OK  ' : 'BAD '} ${c.expect.padEnd(4)}  ${c.feature.padEnd(34)} ${verdict.detail}`);
}
await fixtures.close();

const bad = results.filter((r) => !r.ok);
const passCases = results.filter((r) => r.expect === 'pass').length;
console.log(`\n${results.length} cases (${passCases} must pass, ${results.length - passCases} must fail): ${results.length - bad.length} behaved as expected, ${bad.length} did not.`);
if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify({ api: API, at: new Date().toISOString(), results }, null, 2));
process.exit(bad.length ? 1 : 0);
