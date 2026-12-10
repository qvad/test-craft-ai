/**
 * Exploratory round 6, fix agent 2: boolean values (A-1, B-10), JSONPath syntax (A-7), response
 * assertion fields, types and messages (B-1, B-8, B-9), raw HTTP arguments (B-2), JMX import
 * fidelity (B-2, B-3, B-4, B-6, B-7), HOCON numbers and triple quotes (B-11, B-12), validator
 * warnings (A-1, A-2, A-7, B-9, B-13), docker ownership labels (C-6, C-7) and shell process
 * groups (C-8).
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseBoolean, isTrue, BOOLEAN_CONFIG_KEYS, THROUGHPUT_STYLES } from '../common/booleans.js';
import { importJmx } from '../modules/jmeter/jmx-importer.js';
import { executeNodeTest, jsonPathSyntaxError, releaseContainers, testcraftInstanceId } from '../modules/testing/executor.js';
import { parseHoconText } from '../modules/hocon/hocon-syntax.js';
import { validateTestPlan, VALIDATOR_MAX_STEPS, VALIDATOR_MAX_THREADS } from '../modules/hocon/parser.js';

const hasDocker = spawnSync('docker', ['version'], { stdio: 'ignore' }).status === 0;
const noLog = () => {};

/** A plan with one thread group that holds `body`; `tgProps` go into the thread group. */
function jmx(body: string, tgProps = ''): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3"><hashTree>
  <TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="r6fix"/>
  <hashTree>
    <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="TG"><intProp name="ThreadGroup.num_threads">1</intProp>${tgProps}</ThreadGroup>
    <hashTree>${body}</hashTree>
  </hashTree>
</hashTree></jmeterTestPlan>`;
}

type ImportedNode = { config: Record<string, unknown>; children?: ImportedNode[] };

function imported(body: string, tgProps = '') {
  const result = importJmx(jmx(body, tgProps));
  const group = result.plan.nodes[0] as unknown as ImportedNode;
  return { ...result, group, nodes: group.children ?? [] };
}

/** A local HTTP server that records each request's URL and body. */
async function recorder(handler?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean) {
  const seen: Array<{ url: string; body: string }> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ url: req.url ?? '', body });
      if (handler?.(req, res)) return;
      res.end('ok');
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, base, close: () => new Promise<void>((done) => server.close(() => done())) };
}

const response = (extra: Record<string, unknown> = {}) => ({
  response: { statusCode: 200, statusText: 'OK', headers: { 'content-type': 'text/plain' }, body: 'BAD', ...extra },
});

describe('r6 booleans helper', () => {
  it('reads true/yes/on and false/no/off in any case, and real booleans', () => {
    for (const v of [true, 'true', 'TRUE', ' yes ', 'On']) expect(parseBoolean(v)).toBe(true);
    for (const v of [false, 'false', 'False', 'no', ' OFF ']) expect(parseBoolean(v)).toBe(false);
    for (const v of ['maybe', 1, 0, '', null, undefined, '${x}']) expect(parseBoolean(v)).toBeUndefined();
  });

  it('isTrue gives the default for an unrecognised value', () => {
    expect(isTrue('false', true)).toBe(false);
    expect(isTrue('maybe')).toBe(false);
    expect(isTrue('maybe', true)).toBe(true);
    expect(isTrue(1)).toBe(false);
    expect(BOOLEAN_CONFIG_KEYS.has('negation')).toBe(true);
    expect(BOOLEAN_CONFIG_KEYS.has('resetOnThreadGroupIteration')).toBe(true);
    expect(THROUGHPUT_STYLES).toEqual(['percent', 'total']);
  });
});

describe('r6 executor: response assertion', () => {
  const assert = (config: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    executeNodeTest('response-assertion', config, response(extra), noLog, { resolved: true });

  it('A-1/B-10: negation = "false", "off" or "no" does not invert the check', async () => {
    for (const negation of [false, 'false', 'off', 'no', 'maybe']) {
      const result = await assert({ testField: 'response-data', testType: 'contains', patterns: ['GOOD'], negation });
      expect(result.status, String(negation)).toBe('error');
    }
    expect((await assert({ patterns: ['GOOD'], negation: 'on' })).status).toBe('success');
  });

  it('A-1: matchAny = "false" keeps AND', async () => {
    const result = await assert({ patterns: ['BAD', 'omega'], matchAny: 'false' });
    expect(result.status).toBe('error');
    expect((await assert({ patterns: ['BAD', 'omega'], matchAny: 'yes' })).status).toBe('success');
  });

  it('B-1: request-headers and request-data test what the sampler sent', async () => {
    const extra = { requestHeaders: { 'X-Probe': 'r6b' }, requestBody: 'password=secret' };
    expect((await assert({ testField: 'request-headers', testType: 'substring', patterns: ['X-Probe: r6b'] }, extra)).status).toBe('success');
    const notData = await assert({ testField: 'request-data', testType: 'contains', patterns: ['password'], negation: true }, extra);
    expect(notData.status).toBe('error');
    expect(notData.error).toContain('request-data should not contains "password"');
  });

  it('B-9: values are case-insensitive; an unknown testField or testType fails the step', async () => {
    const equals = await assert({ testType: 'Equals', patterns: ['BA'] });
    expect(equals.status).toBe('error'); // equals, not a regex find
    expect(equals.error).toContain('should equals "BA"');
    const field = await assert({ testField: 'status-code', patterns: ['BAD'] });
    expect(field.status).toBe('error');
    expect(field.error).toBe('Unknown testField "status-code"; use one of: response-data, response-code, response-message, response-headers, url, request-headers, request-data');
    const type = await assert({ testType: 'not-contains', patterns: ['GOOD'] });
    expect(type.status).toBe('error');
    expect(type.error).toContain('Unknown testType "not-contains"');
    // The spelling in the plan schema example and the skills still reads the body.
    expect((await assert({ testField: 'response-text', patterns: ['BAD'] })).status).toBe('success');
  });

  it('B-8: customMessage is the failure message; the detail stays in the output', async () => {
    const result = await assert({ testType: 'equals', patterns: ['nope'], customMessage: 'r6b custom message' });
    expect(result.error).toBe('r6b custom message');
    expect((result.output as { detail: string }).detail).toContain('should equals "nope"');
  });
});

describe('r6 executor: JSONPath (A-7)', () => {
  it('reports syntax problems that jsonpath-plus ignores', () => {
    expect(jsonPathSyntaxError('$..[')).toBeDefined();
    expect(jsonPathSyntaxError('$.a[')).toBeDefined();
    expect(jsonPathSyntaxError('$.a]')).toBeDefined();
    expect(jsonPathSyntaxError('$.a[]')).toBe('empty brackets []');
    expect(jsonPathSyntaxError("$['a")).toBe('unterminated quote');
    expect(jsonPathSyntaxError('$.a.')).toBe('the path ends with "."');
    expect(jsonPathSyntaxError('#a')).toBeDefined();
    for (const ok of ['$', '$.a', 'status', '$..b[0]', "$['a]b']", '$.items[?(@.price < 10)].name', '$.a.length()', '@.x']) {
      expect(jsonPathSyntaxError(ok), ok).toBeUndefined();
    }
  });

  it('json-extractor sets the default and fails the step on an invalid path', async () => {
    const result = await executeNodeTest('json-extractor', { variableName: 'x', jsonPath: '$..[', defaultValue: 'NOTFOUND' },
      { response: { statusCode: 200, body: '{"status":200}' } }, noLog, { resolved: true });
    expect(result.status).toBe('error');
    expect(result.error).toContain('Invalid JSONPath "$..["');
    expect(result.extractedValues?.x).toBe('NOTFOUND');
    // A valid path still works, and a body that is not JSON still gives the default without an error.
    const ok = await executeNodeTest('json-extractor', { variableName: 'x', jsonPath: 'status' },
      { response: { statusCode: 200, body: '{"status":200}' } }, noLog, { resolved: true });
    expect(ok.extractedValues?.x).toBe('200');
    const notJson = await executeNodeTest('json-extractor', { variableName: 'x', jsonPath: '$.a', defaultValue: 'D' },
      { response: { statusCode: 200, body: 'text' } }, noLog, { resolved: true });
    expect(notJson.status).toBe('success');
    expect(notJson.extractedValues?.x).toBe('D');
  });

  it('json-assertion fails with the same message', async () => {
    const result = await executeNodeTest('json-assertion', { jsonPath: '$..[' },
      { response: { statusCode: 200, body: '{"status":200}' } }, noLog, { resolved: true });
    expect(result.status).toBe('error');
    expect(result.error).toContain('Invalid JSONPath "$..["');
  });
});

describe('r6 executor: HTTP', () => {
  it('B-2: a parameter with encode = false is sent as written, in the query and in a form body', async () => {
    const server = await recorder();
    try {
      const params = [{ name: 'a', value: 'abc%3D%3D', encode: false }, { name: 'p', value: '1+2', encode: false }, { name: 'e', value: 'x y' }];
      const get = await executeNodeTest('http-request', { method: 'GET', url: `${server.base}/echo?q=1`, parameters: params }, {}, noLog, { resolved: true });
      expect(get.status).toBe('success');
      expect(server.seen[0].url).toBe('/echo?q=1&a=abc%3D%3D&p=1+2&e=x+y');
      const post = await executeNodeTest('http-request', { method: 'POST', url: `${server.base}/echo`, formParameters: params }, {}, noLog, { resolved: true });
      expect(post.status).toBe('success');
      expect(server.seen[1].body).toBe('a=abc%3D%3D&p=1+2&e=x+y');
      // Without the flag the values are encoded, as before.
      await executeNodeTest('http-request', { method: 'GET', url: `${server.base}/echo`, parameters: [{ name: 'a', value: 'abc%3D%3D' }] }, {}, noLog, { resolved: true });
      expect(server.seen[2].url).toBe('/echo?a=abc%253D%253D');
    } finally {
      await server.close();
    }
  });

  it('B-10: followRedirects = "no" does not follow', async () => {
    const server = await recorder((req, res) => {
      if (req.url !== '/from') return false;
      res.writeHead(302, { location: '/to' });
      res.end();
      return true;
    });
    try {
      const result = await executeNodeTest('http-request', { url: `${server.base}/from`, followRedirects: 'no' }, {}, noLog, { resolved: true });
      expect((result.output as { statusCode: number }).statusCode).toBe(302);
      const follows = await executeNodeTest('http-request', { url: `${server.base}/from`, followRedirects: 'maybe' }, {}, noLog, { resolved: true });
      expect((follows.output as { statusCode: number }).statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });
});

describe('r6 executor: shell-command', () => {
  it('A-1: checkReturnCode = "no" accepts any exit code', async () => {
    const result = await executeNodeTest('shell-command', { command: 'sh', arguments: ['-c', 'exit 3'], checkReturnCode: 'no' }, {}, noLog, { resolved: true });
    expect(result.status).toBe('success');
  });

  it('C-8: timeout ends a command whose background child holds the output pipes, and kills the child', async () => {
    const started = Date.now();
    const result = await executeNodeTest('shell-command',
      { command: 'sh', arguments: ['-c', 'sleep 417.5 & echo started'], timeout: 1000 }, {}, noLog, { resolved: true });
    const elapsed = Date.now() - started;
    expect(result.status).toBe('timeout');
    expect(result.error).toBe('timed out after 1000 ms');
    expect((result.output as { stdout: string }).stdout).toContain('started');
    expect(elapsed).toBeLessThan(3000);
    await new Promise((r) => setTimeout(r, 300));
    expect(spawnSync('pgrep', ['-f', 'sleep 417.5']).status).toBe(1); // no process left
  }, 10000);

  it('C-8: cancel stops the whole process group', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 500);
    const started = Date.now();
    await executeNodeTest('shell-command', { command: 'sh', arguments: ['-c', 'sleep 418.5 & sleep 418.6'] }, {}, noLog, { resolved: true, signal: controller.signal });
    expect(Date.now() - started).toBeLessThan(3000);
    await new Promise((r) => setTimeout(r, 300));
    expect(spawnSync('pgrep', ['-f', 'sleep 418.5']).status).toBe(1);
  }, 10000);
});

describe('r6 JMX import', () => {
  it('B-2: always_encode=false is kept on the parameter', () => {
    const { nodes } = imported(`
      <HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="get">
        <elementProp name="HTTPsampler.Arguments" elementType="Arguments"><collectionProp name="Arguments.arguments">
          <elementProp name="a" elementType="HTTPArgument"><boolProp name="HTTPArgument.always_encode">false</boolProp><stringProp name="Argument.name">a</stringProp><stringProp name="Argument.value">abc%3D%3D</stringProp><stringProp name="Argument.metadata">=</stringProp></elementProp>
          <elementProp name="b" elementType="HTTPArgument"><boolProp name="HTTPArgument.always_encode">true</boolProp><stringProp name="Argument.name">b</stringProp><stringProp name="Argument.value">x y</stringProp><stringProp name="Argument.metadata">=</stringProp></elementProp>
        </collectionProp></elementProp>
        <stringProp name="HTTPSampler.domain">127.0.0.1</stringProp><stringProp name="HTTPSampler.method">GET</stringProp>
      </HTTPSamplerProxy><hashTree/>`);
    expect(nodes[0].config.parameters).toEqual([{ name: 'a', value: 'abc%3D%3D', encode: false }, { name: 'b', value: 'x y' }]);
  });

  it('B-3: same_user_on_next_iteration=false and controlledByThreadGroup are imported', () => {
    const { group, nodes } = imported(`
      <CookieManager guiclass="CookiePanel" testclass="CookieManager" testname="cookies">
        <collectionProp name="CookieManager.cookies"/>
        <boolProp name="CookieManager.clearEachIteration">false</boolProp>
        <boolProp name="CookieManager.controlledByThreadGroup">true</boolProp>
      </CookieManager><hashTree/>`, '<boolProp name="ThreadGroup.same_user_on_next_iteration">false</boolProp>');
    expect(group.config.sameUserOnNextIteration).toBe(false);
    expect(nodes[0].config).toMatchObject({ clearEachIteration: false, controlledByThreadGroup: true });
    // JMeter's default (true) is not written.
    const same = imported('', '<boolProp name="ThreadGroup.same_user_on_next_iteration">true</boolProp>');
    expect(same.group.config.sameUserOnNextIteration).toBeUndefined();
  });

  it('B-4: reset_on_tg_iteration is imported and incr = 0 stays 0', () => {
    const { nodes } = imported(`
      <CounterConfig guiclass="CounterConfigGui" testclass="CounterConfig" testname="c">
        <stringProp name="CounterConfig.start">7</stringProp><stringProp name="CounterConfig.incr">0</stringProp>
        <stringProp name="CounterConfig.name">c</stringProp><boolProp name="CounterConfig.per_user">true</boolProp>
        <boolProp name="CounterConfig.reset_on_tg_iteration">true</boolProp>
      </CounterConfig><hashTree/>`);
    expect(nodes[0].config).toMatchObject({ start: 7, increment: 0, perThread: true, resetOnThreadGroupIteration: true });
  });

  it('B-6: quotedData is always written (JMeter default false)', () => {
    const csv = (props: string) => imported(`
      <CSVDataSet guiclass="TestBeanGUI" testclass="CSVDataSet" testname="csv">
        <stringProp name="filename">users.csv</stringProp>${props}
      </CSVDataSet><hashTree/>`).nodes[0].config;
    expect(csv('')).toMatchObject({ quotedData: false });
    expect(csv('<boolProp name="quotedData">true</boolProp>')).toMatchObject({ quotedData: true });
  });

  it('B-7: a test_type without a type bit is matches', () => {
    const assertion = (mask: string) => imported(`
      <ResponseAssertion guiclass="AssertionGui" testclass="ResponseAssertion" testname="ra">
        <collectionProp name="Asserion.test_strings"><stringProp name="1">stat</stringProp></collectionProp>
        <stringProp name="Assertion.test_field">Assertion.response_data</stringProp>
        <intProp name="Assertion.test_type">${mask}</intProp>
      </ResponseAssertion><hashTree/>`).nodes[0].config;
    expect(assertion('0')).toMatchObject({ testType: 'matches' });
    expect(assertion('4')).toMatchObject({ testType: 'matches', negation: true });
    expect(assertion('36')).toMatchObject({ testType: 'matches', negation: true, matchAny: true });
    expect(assertion('2')).toMatchObject({ testType: 'contains' });
    expect(assertion('8')).toMatchObject({ testType: 'equals' });
    expect(assertion('16')).toMatchObject({ testType: 'substring' });
    expect(assertion('1')).toMatchObject({ testType: 'matches' });
  });
});

describe('r6 HOCON syntax', () => {
  it('B-11: a number written in a non-canonical form keeps its text', () => {
    const parsed = parseHoconText('v = 1.10, z = 00123, n = 1e3, big = 9007199254740993, a = 200, b = -1, c = 0.5') as Record<string, unknown>;
    expect(parsed).toEqual({ v: '1.10', z: '00123', n: '1e3', big: '9007199254740993', a: 200, b: -1, c: 0.5 });
  });

  it('B-12: extra quotes before the closing """ belong to the string', () => {
    expect(parseHoconText('a = """say "hi""""')).toEqual({ a: 'say "hi"' });
    expect(parseHoconText('a = """a"""""')).toEqual({ a: 'a""' });
    expect(parseHoconText('a = """x"""\nb = 1')).toEqual({ a: 'x', b: 1 });
  });
});

describe('r6 validator', () => {
  const plan = (nodes: unknown[], extra: Record<string, unknown> = {}) => ({ name: 'p', version: '1.0', nodes, ...extra });
  const tg = (children: unknown[], config: Record<string, unknown> = {}) => ({ id: 'tg', type: 'thread-group', name: 'TG', config, children });
  const warningsOf = (p: unknown) => validateTestPlan(p).warnings;

  it('A-1/B-10: warns for a boolean key that holds something else, not for yes/no/on/off or ${...}', () => {
    const warnings = warningsOf(plan([tg([
      { id: 'a', type: 'response-assertion', name: 'ra', config: { patterns: ['x'], negation: 'maybe', matchAny: 'off' } },
      { id: 'c', type: 'csv-data-set', name: 'csv', config: { recycle: 1, ignoreFirstLine: '${__P(f,false)}' } },
      { id: 'k', type: 'http-cookie-manager', name: 'cm', config: { cookies: [{ name: 's', value: 'v', secure: 'sometimes' }] } },
    ])], { settings: { stopOnError: 'please' } }));
    expect(warnings).toContain('Node "ra": negation = "maybe" is not a boolean; the run uses false. Use true or false.');
    expect(warnings).toContain('Node "csv": recycle = 1 is not a boolean; the run uses true. Use true or false.');
    expect(warnings).toContain('Node "cm": cookies[0].secure = "sometimes" is not a boolean; the run uses false. Use true or false.');
    expect(warnings).toContain('Plan settings: stopOnError = "please" is not a boolean; the run uses false. Use true or false.');
    expect(warnings.some((w) => w.includes('matchAny') || w.includes('ignoreFirstLine'))).toBe(false);
  });

  it('A-1: warns for a string enabled value', () => {
    const warnings = warningsOf(plan([tg([{ id: 's', type: 'http-request', name: 'off', enabled: 'false', config: { url: 'http://x' } }])]));
    expect(warnings).toContain('Node "off": enabled = "false" is a string; the node stays enabled. Use enabled = false.');
  });

  it('A-2: the duplicate id warning says what happens', () => {
    const warnings = warningsOf(plan([tg([{ id: 'cnt', type: 'counter', config: {} }]), { ...tg([{ id: 'cnt', type: 'counter', config: {} }]), id: 'tg2' }]));
    expect(warnings).toContain('Duplicate node id "cnt": the repeat runs as "cnt~2" (then ~3, ...) with its own state; give each node its own id');
  });

  it('A-7: warns for an invalid JSONPath in an extractor, its extra paths and a JSON assertion', () => {
    const warnings = warningsOf(plan([tg([{ id: 'h', type: 'http-request', name: 'h', config: { url: 'http://x' }, children: [
      { id: 'j', type: 'json-extractor', name: 'x', config: { variableName: 'x', jsonPath: '$..[', extra: [{ variableName: 'y', jsonPath: '$.a[]' }] } },
      { id: 'ja', type: 'json-assertion', name: 'ja', config: { jsonPath: '$.a.' } },
      { id: 'ok', type: 'json-extractor', name: 'ok', config: { variableName: 'z', jsonPath: '${path}' } },
    ] }])]));
    expect(warnings.filter((w) => w.includes('invalid JSONPath'))).toHaveLength(3);
    expect(warnings.some((w) => w.startsWith('JSON extractor "x": invalid JSONPath "$..[" (') && w.endsWith('); the step will fail'))).toBe(true);
    expect(warnings.some((w) => w.startsWith('JSON assertion "ja"'))).toBe(true);
  });

  it('B-9: warns for unknown testField, testType and throughput style; accepts other cases', () => {
    const warnings = warningsOf(plan([tg([
      { id: 'r1', type: 'response-assertion', name: 'r1', config: { testField: 'status-code', testType: 'not-contains', patterns: ['x'] } },
      { id: 'r2', type: 'response-assertion', name: 'r2', config: { testField: 'Response-Code', testType: 'Equals', patterns: ['x'] } },
      { id: 't1', type: 'throughput-controller', name: 't1', config: { style: 'perc' } },
      { id: 't2', type: 'throughput-controller', name: 't2', config: { style: 'Total' } },
    ])]));
    expect(warnings).toContain('Response assertion "r1": unknown testType "not-contains"; use contains, matches, equals or substring with negation = true');
    expect(warnings.some((w) => w.startsWith('Response assertion "r1": unknown testField "status-code"'))).toBe(true);
    expect(warnings.some((w) => w.startsWith('Throughput controller "t1": unknown style "perc"'))).toBe(true);
    expect(warnings.some((w) => w.includes('"r2"') || w.includes('"t2"'))).toBe(false);
  });

  it('B-13: warns for literal values over the thread and step limits', () => {
    const sampler = { id: 's', type: 'http-request', config: { url: 'http://x' } };
    const threads = warningsOf(plan([tg([sampler], { threads: 150 }), { ...tg([], { threads: 100 }), id: 'tg2', name: 'TG2' }]));
    expect(threads).toContain('The plan asks for 250 threads; the limit is 200; the run will fail');
    const steps = warningsOf(plan([tg([sampler], { threads: 20, loops: 600 })]));
    expect(steps).toContain('Thread group "TG" will run about 12000 steps; a run stops at 10000');
    const runtime = warningsOf(plan([tg([sampler], { threads: '${__P(t,500)}', loops: 600 })]));
    expect(runtime.some((w) => w.includes('threads') || w.includes('steps'))).toBe(false);
  });

  it('B-13: the validator limits are the run limits', async () => {
    const runner = await import('../modules/hocon/plan-runner.js');
    expect(VALIDATOR_MAX_STEPS).toBe(runner.MAX_STEPS);
    expect(VALIDATOR_MAX_THREADS).toBe(runner.MAX_THREADS);
  });
});

describe.skipIf(!hasDocker)('r6 executor: docker ownership (C-6, C-7)', () => {
  const rm = (...names: string[]) => { for (const name of names) spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' }); };
  const exists = (name: string) => spawnSync('docker', ['inspect', '--type', 'container', name], { stdio: 'ignore' }).status === 0;
  const start = (name: string, labels: string[], running = true) => {
    const args = ['run', '-d', '--name', name, ...labels.flatMap((l) => ['--label', l]), 'alpine:3', 'sleep', running ? '60' : '0'];
    expect(spawnSync('docker', args, { stdio: 'ignore' }).status).toBe(0);
    if (!running) spawnSync('docker', ['wait', name], { stdio: 'ignore' });
  };
  const run = (name: string, owner?: string) => executeNodeTest('docker-run',
    { imageName: 'alpine', imageTag: '3', command: 'true', name }, {}, noLog, owner ? { owner } : {});

  it('C-6: a container TestCraft did not start is never removed; the step fails', async () => {
    try {
      start('r6fix2-bystander', []);
      const result = await run('r6fix2-bystander', 'r6fix2-run-a');
      expect(result.status).toBe('error');
      expect(result.error).toBe('Container "r6fix2-bystander" exists and was not started by TestCraft; remove it or choose another name');
      expect(exists('r6fix2-bystander')).toBe(true);
    } finally {
      releaseContainers('r6fix2-run-a');
      rm('r6fix2-bystander');
    }
  }, 60000);

  it('C-7: a running container of another instance is refused by docker-run and docker-stop; a stopped one is a leftover', async () => {
    const other = ['testcraft.managed=true', 'testcraft.instance=other-host:3000', 'testcraft.run=exec-other'];
    try {
      start('r6fix2-other', other);
      const result = await run('r6fix2-other', 'r6fix2-run-a');
      expect(result.error).toBe('Container "r6fix2-other" is running for another TestCraft instance (other-host:3000, run exec-other); choose another name or stop it there');
      const stop = await executeNodeTest('docker-stop', { containerName: 'r6fix2-other' }, {}, noLog, { owner: 'r6fix2-run-a' });
      expect(stop.error).toContain('is running for another TestCraft instance');
      expect(exists('r6fix2-other')).toBe(true);

      rm('r6fix2-other');
      start('r6fix2-other', other, false);
      const leftover = await run('r6fix2-other', 'r6fix2-run-a');
      expect(leftover.status).toBe('success');
      const output = leftover.output as { notes: string[]; warnings: string[] };
      expect(output.notes).toEqual(['Removed leftover container r6fix2-other from run exec-other']);
      expect(output.warnings).toEqual(output.notes);
    } finally {
      releaseContainers('r6fix2-run-a');
      rm('r6fix2-other');
    }
  }, 90000);

  it('C-6/C-7: docker-run labels its containers; a leftover of this instance is removed', async () => {
    try {
      const first = await executeNodeTest('docker-run', { imageName: 'alpine', imageTag: '3', command: 'sleep', args: ['60'], detach: 'true', name: 'r6fix2-own' }, {}, noLog, { owner: 'exec-r6fix2-old' });
      expect(first.status).toBe('success');
      const labels = spawnSync('docker', ['inspect', '-f', '{{json .Config.Labels}}', 'r6fix2-own'], { encoding: 'utf8' }).stdout;
      expect(JSON.parse(labels)).toMatchObject({ 'testcraft.managed': 'true', 'testcraft.instance': testcraftInstanceId(), 'testcraft.run': 'exec-r6fix2-old' });
      // Another live run of this instance owns it.
      const busy = await run('r6fix2-own', 'exec-r6fix2-new');
      expect(busy.error).toContain('is in use by another running plan (exec-r6fix2-old)');
      // That run ended (the API was restarted, for example): the container is a leftover.
      releaseContainers('exec-r6fix2-old');
      const next = await run('r6fix2-own', 'exec-r6fix2-new');
      expect(next.status).toBe('success');
      expect((next.output as { notes: string[] }).notes).toEqual(['Removed leftover container r6fix2-own from run exec-r6fix2-old']);
    } finally {
      releaseContainers('exec-r6fix2-old');
      releaseContainers('exec-r6fix2-new');
      rm('r6fix2-own');
    }
  }, 90000);
});
