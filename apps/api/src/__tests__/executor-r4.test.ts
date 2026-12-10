/**
 * Round 4 exploratory fixes: one-pass variable substitution, extractor match sets,
 * JSON extractor per-reference settings, response charset and size, redirects with
 * cookies, request bodies, connect timeout, invalid regex patterns, timers and
 * JMeter functions. HTTP cases run against a local server on a free port.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { executeNodeTest, gaussianTimerDelay } from '../modules/testing/executor.js';
import { resolveString } from '../modules/hocon/jmeter-functions.js';
import { importJmx } from '../modules/jmeter/jmx-importer.js';
import { startPlanRun, subscribeToPlanRun, getPlanRunStatus, type PlanRunEvent } from '../modules/hocon/plan-runner.js';

const log = () => {};
const exec = (type: string, config: Record<string, unknown>, inputs: Record<string, unknown> = {}) =>
  executeNodeTest(type, config, inputs, log);

let seq = 0;
async function runPlan(plan: Record<string, unknown>) {
  const executionId = `r4-${Date.now()}-${seq++}`;
  const done = new Promise<PlanRunEvent>((resolve) => {
    startPlanRun(executionId, plan as never, {});
    subscribeToPlanRun(executionId, (event) => {
      if (event.type === 'execution:completed') resolve(event);
    });
  });
  await done;
  const status = getPlanRunStatus(executionId) as any;
  return { status, steps: status.results as any[] };
}

/** Requests seen by the server: path + query, method, cookie header and body. */
const hits: Array<{ path: string; method: string; cookie?: string; body: string }> = [];
let server: http.Server;
let base = '';
/** Accepts connections and never answers. */
let silent: net.Server;
let silentPort = 0;
const silentSockets: net.Socket[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      hits.push({ path: `${url.pathname}${url.search}`, method: req.method ?? '', cookie: req.headers.cookie, body });
      const p = url.pathname;
      if (p === '/tpl') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ token: url.searchParams.get('v') }));
      } else if (p === '/items') {
        const n = Number(url.searchParams.get('n'));
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(['a', 'b', 'c'].slice(0, n).map((v) => `id=${v};`).join(''));
      } else if (p === '/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ err: { code: 'E1', tags: ['t1', 't2'] } }));
      } else if (p === '/cp1251') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=windows-1251' });
        res.end(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]));
      } else if (p === '/latin1') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=ISO-8859-1' });
        res.end(Buffer.from([0x63, 0x61, 0x66, 0xe9]));
      } else if (p === '/utf16') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-16le' });
        res.end(Buffer.from('hi', 'utf16le'));
      } else if (p === '/bogus-charset') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=x-nonsense' });
        res.end(Buffer.from('héllo', 'utf8'));
      } else if (p === '/redirect') {
        // hop 1 sets a cookie and redirects to hop 2, which redirects to /final.
        const n = Number(url.searchParams.get('n') ?? '1');
        const code = Number(url.searchParams.get('code') ?? '302');
        const headers: Record<string, string | string[]> = {
          location: n >= 2 ? `/final?code=${code}` : `/redirect?n=2&code=${code}`,
        };
        if (n === 1) headers['set-cookie'] = ['hop=1; Path=/'];
        res.writeHead(code, headers);
        res.end();
      } else if (p === '/loop') {
        res.writeHead(302, { location: '/loop' });
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ path: p, method: req.method, body, cookie: req.headers.cookie ?? '' }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  silent = net.createServer((socket) => {
    silentSockets.push(socket);
  });
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
  silentPort = (silent.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  for (const socket of silentSockets) socket.destroy();
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => silent.close(resolve));
});

const tg = (children: unknown[], extra: Record<string, unknown> = {}) => ({
  id: 'tg', type: 'thread-group', name: 'Users', config: { threads: 1, loops: 1, onSampleError: 'continue', ...extra }, children,
});
const get = (id: string, url: string, children: unknown[] = [], config: Record<string, unknown> = {}) => ({
  id, type: 'http-request', name: id, config: { method: 'GET', url, ...config }, children,
});

describe('A1: variable values are substituted once', () => {
  const ctx = () => ({ vars: { pw: 's3cret', n: '2', a_2: 'two', tok: '${pw}-${__threadNum}', fn: '${__UUID}', list: '1,5' } as Record<string, unknown>, properties: {}, threadNum: 1 });

  it('does not evaluate ${...} inside a variable value', () => {
    expect(resolveString('x=${tok}', ctx())).toBe('x=${pw}-${__threadNum}');
    expect(resolveString('${fn}', ctx())).toBe('${__UUID}');
  });

  it('keeps nested references written in the plan', () => {
    expect(resolveString('${__V(a_${n})}', ctx())).toBe('two');
    expect(resolveString('${a_${n}}', ctx())).toBe('two');
    expect(resolveString('${__intSum(${n},6)}', ctx())).toBe('8');
  });

  it('a comma inside a value does not split function arguments', () => {
    expect(resolveString('${__V(${list},d)}', ctx())).toBe('d');
  });

  it('the executor does not substitute again when the config is already resolved', async () => {
    hits.length = 0;
    const url = `${base}/echo?x=\${pw}`;
    await executeNodeTest('http-request', { method: 'GET', url }, { pw: 's3cret' }, log, { resolved: true });
    await executeNodeTest('http-request', { method: 'GET', url }, { pw: 's3cret' }, log);
    expect(hits.map((h) => decodeURIComponent(h.path))).toEqual(['/echo?x=${pw}', '/echo?x=s3cret']);
  });

  it('a value extracted from a response is not evaluated in the next request (bug-P3)', async () => {
    const plan = {
      name: 'p3', variables: { pw: 's3cret' }, nodes: [tg([
        get('src', `${base}/tpl?v=%24%7Bpw%7D-%24%7B__threadNum%7D`, [
          { id: 'x', type: 'json-extractor', name: 'ex', config: { variableName: 'tok', jsonPath: '$.token', defaultValue: 'NF' } },
        ]),
        get('use', `${base}/echo?x=\${tok}`),
      ])],
    };
    hits.length = 0;
    await runPlan(plan);
    const use = hits.find((h) => h.path.startsWith('/echo'));
    expect(decodeURIComponent(use!.path)).toBe('/echo?x=${pw}-${__threadNum}');
  });
});

describe('A2: matchNumber -1', () => {
  it('sets the base variable to the default and removes name_N left from a larger match set', async () => {
    const values = await exec('regex-extractor', { variableName: 'item', regularExpression: 'id=([^;]+);', matchNumber: -1, defaultValue: 'NONE' }, {
      item_matchNr: '3', item_1: 'a', item_2: 'b', item_3: 'c',
      response: { statusCode: 200, body: 'id=x;' },
    });
    expect(values.extractedValues).toEqual({
      item: 'NONE', item_matchNr: '1', item_1: 'x', item_2: undefined, item_3: undefined,
      item_1_g: '1', item_1_g0: 'id=x;', item_1_g1: 'x',
    });
  });

  it('end to end (bug-P4)', async () => {
    const rx = (id: string) => ({ id, type: 'regex-extractor', name: 'rx', config: { variableName: 'item', regularExpression: 'id=([^;]+);', template: '$1$', matchNumber: -1, defaultValue: 'NONE' } });
    hits.length = 0;
    await runPlan({ name: 'p4', nodes: [tg([
      get('three', `${base}/items?n=3`, [rx('r1')]),
      get('one', `${base}/items?n=1`, [rx('r2')]),
      get('check', `${base}/echo?nr=\${item_matchNr}&i1=\${item_1}&i2=\${item_2}&base=\${item}`),
    ])] });
    const check = new URL(hits.find((h) => h.path.startsWith('/echo'))!.path, 'http://x').searchParams;
    expect(Object.fromEntries(check)).toEqual({ nr: '1', i1: 'a', i2: '${item_2}', base: 'NONE' });
  });
});

describe('A3: JSON extractor with several reference names', () => {
  const jmx = (base: URL) => `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3"><hashTree>
<TestPlan testclass="TestPlan" testname="p5"/><hashTree>
<ThreadGroup testclass="ThreadGroup" testname="TG"><intProp name="ThreadGroup.num_threads">1</intProp>
<elementProp name="ThreadGroup.main_controller" elementType="LoopController"><stringProp name="LoopController.loops">1</stringProp></elementProp></ThreadGroup>
<hashTree>
<HTTPSamplerProxy testclass="HTTPSamplerProxy" testname="tags"><stringProp name="HTTPSampler.domain">127.0.0.1</stringProp>
<stringProp name="HTTPSampler.port">${base.port}</stringProp><stringProp name="HTTPSampler.path">/tags</stringProp><stringProp name="HTTPSampler.method">GET</stringProp></HTTPSamplerProxy>
<hashTree><JSONPostProcessor testclass="JSONPostProcessor" testname="JSON Extractor">
<stringProp name="JSONPostProcessor.referenceNames">errCode;tag</stringProp>
<stringProp name="JSONPostProcessor.jsonPathExprs">$.err.code;$.err.tags[*]</stringProp>
<stringProp name="JSONPostProcessor.match_numbers">1;-1</stringProp>
<boolProp name="JSONPostProcessor.compute_concat">true</boolProp>
<stringProp name="JSONPostProcessor.defaultValues">DEF_C;DEF_T</stringProp>
</JSONPostProcessor><hashTree/></hashTree>
<HTTPSamplerProxy testclass="HTTPSamplerProxy" testname="echo"><stringProp name="HTTPSampler.domain">127.0.0.1</stringProp>
<stringProp name="HTTPSampler.port">${base.port}</stringProp><stringProp name="HTTPSampler.path">/echo?c=\${errCode}&amp;all=\${tag_ALL}&amp;nr=\${tag_matchNr}&amp;t1=\${tag_1}&amp;t2=\${tag_2}</stringProp><stringProp name="HTTPSampler.method">GET</stringProp></HTTPSamplerProxy><hashTree/>
</hashTree></hashTree></hashTree></jmeterTestPlan>`;

  it('imports per-reference match numbers and compute_concat', () => {
    const { plan } = importJmx(jmx(new URL(base)));
    const extractor = (plan.nodes[0] as any).children[0].children[0];
    expect(extractor.config).toMatchObject({ variableName: 'errCode', matchNumber: 1, defaultValue: 'DEF_C', computeConcatenation: true });
    expect(extractor.config.extra).toEqual([{ variableName: 'tag', jsonPath: '$.err.tags[*]', defaultValue: 'DEF_T', matchNumber: -1 }]);
  });

  it('runs the imported plan with per-reference match numbers and name_ALL (bug-P5)', async () => {
    const { plan } = importJmx(jmx(new URL(base)));
    hits.length = 0;
    await runPlan(plan as never);
    const echo = new URL(hits.find((h) => h.path.startsWith('/echo'))!.path, 'http://x').searchParams;
    expect(Object.fromEntries(echo)).toEqual({ c: 'E1', all: 't1,t2', nr: '2', t1: 't1', t2: 't2' });
  });

  it('uses each reference default and clears old name_N', async () => {
    const result = await exec('json-extractor', {
      variableName: 'a', jsonPath: '$.none', defaultValue: 'DA', matchNumber: '1;-1', computeConcatenation: true,
      extra: [{ variableName: 'b', jsonPath: '$.none', defaultValue: 'DB' }],
    }, { b_1: 'old', b_2: 'old', b_matchNr: '2', response: { statusCode: 200, body: '{}' } });
    expect(result.extractedValues).toEqual({ a: 'DA', a_matchNr: '0', b: 'DB', b_matchNr: '0', b_ALL: '', b_1: undefined, b_2: undefined });
  });
});

describe('A4/B3: response charset and size', () => {
  it('decodes the body with the Content-Type charset and counts raw bytes', async () => {
    const cp = (await exec('http-request', { method: 'GET', url: `${base}/cp1251` })).output as any;
    expect(cp.body).toBe('Привет');
    expect(cp.bodySize).toBe(6);
    expect(((await exec('http-request', { method: 'GET', url: `${base}/latin1` })).output as any).body).toBe('café');
    expect(((await exec('http-request', { method: 'GET', url: `${base}/utf16` })).output as any).body).toBe('hi');
    expect(((await exec('http-request', { method: 'GET', url: `${base}/bogus-charset` })).output as any).body).toBe('héllo');
  });

  it('size assertion uses the byte size (bug-P8)', async () => {
    const response = { statusCode: 200, body: 'Привет', headers: { 'content-type': 'text/plain; charset=windows-1251' } };
    expect((await exec('size-assertion', { size: 6, comparisonType: 'equals' }, { response })).status).toBe('success');
    expect((await exec('size-assertion', { size: 6, comparisonType: 'equals' }, { response: { ...response, bodySize: 6, headers: {} } })).status).toBe('success');
    expect((await exec('size-assertion', { size: 12, comparisonType: 'equals' }, { response: { statusCode: 200, body: 'Привет' } })).status).toBe('success');
  });

  it('a charset response passes a substring assertion in a plan (bug-P11 charset)', async () => {
    const { steps } = await runPlan({ name: 'cs', nodes: [tg([
      get('cp', `${base}/cp1251`, [
        { id: 'a', type: 'response-assertion', name: 'has', config: { testField: 'response-data', testType: 'substring', patterns: ['Привет'] } },
        { id: 's', type: 'size-assertion', name: 'six', config: { size: 6, comparisonType: 'equals' } },
      ]),
    ])] });
    expect(steps[0].status).toBe('passed');
  });
});

describe('B1/B2: redirects', () => {
  it('keeps Set-Cookie from every hop and sends it on later hops (bug-P9)', async () => {
    hits.length = 0;
    const result = await exec('http-request', { method: 'GET', url: `${base}/redirect?n=1` });
    const output = result.output as any;
    expect(result.status).toBe('success');
    expect(output.statusCode).toBe(200);
    expect(output.redirects).toBe(2);
    expect(output.setCookies).toEqual(['hop=1; Path=/']);
    expect(hits.map((h) => [h.path, h.cookie])).toEqual([
      ['/redirect?n=1', undefined],
      ['/redirect?n=2&code=302', 'hop=1'],
      ['/final?code=302', 'hop=1'],
    ]);
  });

  it('the cookie manager stores a redirect-hop cookie for the next sampler', async () => {
    hits.length = 0;
    await runPlan({ name: 'p9', nodes: [tg([
      { id: 'cm', type: 'http-cookie-manager', name: 'cookies', config: {} },
      get('login', `${base}/redirect?n=1`),
      get('after', `${base}/echo?after=1`),
    ])] });
    expect(hits.find((h) => h.path === '/echo?after=1')?.cookie).toBe('hop=1');
  });

  it('303 turns POST into GET without a body; 307 keeps method and body', async () => {
    hits.length = 0;
    await exec('http-request', { method: 'POST', url: `${base}/redirect?n=2&code=303`, bodyData: 'x=1' });
    expect(hits.map((h) => [h.method, h.body])).toEqual([['POST', 'x=1'], ['GET', '']]);
    hits.length = 0;
    await exec('http-request', { method: 'POST', url: `${base}/redirect?n=2&code=307`, bodyData: 'x=1' });
    expect(hits.map((h) => [h.method, h.body])).toEqual([['POST', 'x=1'], ['POST', 'x=1']]);
  });

  it('followRedirects=false returns the 3xx response as the sample', async () => {
    hits.length = 0;
    const output = (await exec('http-request', { method: 'GET', url: `${base}/redirect?n=1`, followRedirects: false })).output as any;
    expect(output.statusCode).toBe(302);
    expect(output.setCookies).toEqual(['hop=1; Path=/']);
    expect(hits).toHaveLength(1);
  });

  it('stops after 20 redirects with an error', async () => {
    const result = await exec('http-request', { method: 'GET', url: `${base}/loop` });
    expect(result.status).toBe('error');
    expect(result.error).toBe('Too many redirects: more than 20');
  });

  it('imports auto_redirects as followRedirects', () => {
    const sampler = (follow: string, auto: string) => importJmx(`<?xml version="1.0"?><jmeterTestPlan><hashTree><TestPlan testclass="TestPlan" testname="r"/><hashTree>
<ThreadGroup testclass="ThreadGroup" testname="TG"><intProp name="ThreadGroup.num_threads">1</intProp></ThreadGroup><hashTree>
<HTTPSamplerProxy testclass="HTTPSamplerProxy" testname="auto"><stringProp name="HTTPSampler.domain">h</stringProp><stringProp name="HTTPSampler.path">/r</stringProp>
<boolProp name="HTTPSampler.follow_redirects">${follow}</boolProp><boolProp name="HTTPSampler.auto_redirects">${auto}</boolProp></HTTPSamplerProxy><hashTree/>
</hashTree></hashTree></hashTree></jmeterTestPlan>`).plan.nodes[0].children![0].config as Record<string, unknown>;
    expect(sampler('false', 'true').followRedirects).toBe(true);
    expect(sampler('true', 'false').followRedirects).toBe(true);
    expect(sampler('false', 'false').followRedirects).toBe(false);
  });
});

describe('B4: request bodies', () => {
  it('sends the body with DELETE', async () => {
    hits.length = 0;
    const result = await exec('http-request', { method: 'DELETE', url: `${base}/echo?m=delete`, bodyData: '{"del":true}' });
    expect(hits[0]).toMatchObject({ method: 'DELETE', body: '{"del":true}' });
    expect((result.output as any).request.body).toBe('{"del":true}');
  });

  it('does not record a GET body as sent and says why', async () => {
    hits.length = 0;
    const result = await exec('http-request', { method: 'GET', url: `${base}/echo`, bodyData: 'x' });
    const output = result.output as any;
    expect(hits[0].body).toBe('');
    expect(output.request.body).toBeUndefined();
    expect(output.request.warnings[0]).toContain('request body was not sent');
    expect(output.warnings[0]).toContain('GET');
  });
});

describe('B5: connect timeout', () => {
  it('fails fast when no connection is made within connectTimeout', async () => {
    const started = Date.now();
    const result = await exec('http-request', { method: 'GET', url: 'http://10.255.255.1:81/', connectTimeout: 300, responseTimeout: 10000 });
    expect(Date.now() - started).toBeLessThan(4000);
    expect(result.status).not.toBe('success');
    // Some networks reject the address at once (EHOSTUNREACH); otherwise the connect timeout fires.
    if (result.status === 'timeout') expect(result.error).toContain('Connect timeout');
  });

  it('a connected server that never answers still hits the response timeout', async () => {
    const result = await exec('http-request', { method: 'GET', url: `http://127.0.0.1:${silentPort}/`, connectTimeout: 200, responseTimeout: 700 });
    expect(result.status).toBe('timeout');
    expect(result.error).toBe('No response within 700 ms');
  });
});

describe('P20: invalid regular expressions', () => {
  it('regex extractor sets the default and fails only its own step', async () => {
    const result = await exec('regex-extractor', { variableName: 'v', regularExpression: '[unclosed', defaultValue: 'D' }, { response: { statusCode: 200, body: 'x' } });
    expect(result.status).toBe('error');
    expect(result.extractedValues).toEqual({ v: 'D' });
    expect(result.error).toContain('"[unclosed"');
  });

  it('the run goes on with the default value (bug-p20)', async () => {
    hits.length = 0;
    const { status, steps } = await runPlan({ name: 'p20', nodes: [tg([
      get('source', `${base}/echo?c=src`, [{ id: 'x1', type: 'regex-extractor', name: 'rx', config: { variableName: 'v', regularExpression: '[unclosed', template: '$1$', defaultValue: 'D' } }]),
      get('next', `${base}/echo?c=next&v=\${v}`),
    ], { loops: 2 })] });
    expect(steps.map((s) => s.status)).toEqual(['failed', 'passed', 'failed', 'passed']);
    expect(JSON.stringify(steps[0])).toContain('[unclosed');
    expect(hits.filter((h) => h.path === '/echo?c=next&v=D')).toHaveLength(2);
    expect(status.status).toBe('completed');
  });

  it('response assertion names the bad pattern and fails even with NOT', async () => {
    const response = { statusCode: 200, body: 'abc' };
    for (const negation of [false, true]) {
      const result = await exec('response-assertion', { testType: 'contains', patterns: ['(oops'], negation }, { response });
      expect(result.status).toBe('error');
      expect(result.error).toContain('Invalid regular expression "(oops"');
    }
  });
});

describe('Gaussian random timer', () => {
  it('uses abs(gaussian * deviation + delay), as JMeter does', () => {
    expect(gaussianTimerDelay(100, 50, -3)).toBe(50);
    expect(gaussianTimerDelay(100, 50, 1)).toBe(150);
    expect(gaussianTimerDelay(0, 10, 0.55)).toBe(5);
  });
});

describe('JMeter functions added in round 4', () => {
  it('__V takes a default value and returns ${name} when there is none', () => {
    const ctx = { vars: { a: '1' }, properties: {}, threadNum: 1 };
    expect(resolveString('${__V(a,d)}', ctx)).toBe('1');
    expect(resolveString('${__V(b,d)}', ctx)).toBe('d');
    expect(resolveString('${__V(b)}', ctx)).toBe('${b}');
  });

  it('__counter counts per thread (TRUE) or per run (FALSE) and can store the value', () => {
    const properties = {};
    const t1 = { vars: {} as Record<string, unknown>, properties, threadNum: 1 };
    const t2 = { vars: {} as Record<string, unknown>, properties, threadNum: 2 };
    expect(resolveString('${__counter(TRUE,c)}', t1)).toBe('1');
    expect(resolveString('${__counter(TRUE,c)}', t1)).toBe('2');
    expect(resolveString('${__counter(TRUE,c)}', t2)).toBe('1');
    expect(t1.vars.c).toBe('2');
    expect(resolveString('${__counter(FALSE)}', t1)).toBe('1');
    expect(resolveString('${__counter(FALSE)}', t2)).toBe('2');
    expect(resolveString('${__counter(FALSE)}', { ...t1, properties: {} })).toBe('1');
  });

  it('__longSum adds 64-bit integers', () => {
    const ctx = { vars: {} as Record<string, unknown>, properties: {}, threadNum: 1 };
    expect(resolveString('${__longSum(9007199254740993,1,total)}', ctx)).toBe('9007199254740994');
    expect(ctx.vars.total).toBe('9007199254740994');
    expect(resolveString('${__longSum(1.5,2)}', ctx)).toBe('${__longSum(1.5,2)}');
  });

  it('__eval and __evalVar evaluate a value once more, on purpose', () => {
    const ctx = { vars: { user: 'alice', tpl: 'hi ${user}', loop: '${__evalVar(loop)}' } as Record<string, unknown>, properties: {}, threadNum: 1 };
    expect(resolveString('${__eval(${tpl})}', ctx)).toBe('hi alice');
    expect(resolveString('${__evalVar(tpl)}', ctx)).toBe('hi alice');
    expect(resolveString('${__evalVar(missing)}', ctx)).toBe('');
    expect(resolveString('${tpl}', ctx)).toBe('hi ${user}');
    // A value that evaluates itself stops at a depth limit instead of overflowing the stack.
    expect(() => resolveString('${__evalVar(loop)}', ctx)).not.toThrow();
  });
});
