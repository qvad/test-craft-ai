/**
 * Engine fixes (JMeter semantics): JDBC Connection Configuration, jdbc-request connection
 * precedence and variableNames, GraphQL header lists, transaction parent samples, shell-command
 * working directory, cookie manager presets, random variable per thread, regex group variables,
 * JSON extractor match numbers, JMX redirect default, shared node types.
 *
 * SQL cases use the YugabyteDB at 127.0.0.1:15433 (user yugabyte, db yugabyte);
 * set TC_DB_PORT to use another port.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import { realpathSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { NODE_CATEGORIES, type NodeType } from '@testcraft/shared-types';
import { executeNodeTest, parseJdbcUrl } from '../modules/testing/executor.js';
import { importJmx } from '../modules/jmeter/jmx-importer.js';
import {
  startPlanRun,
  subscribeToPlanRun,
  getPlanRunStatus,
  getPlanRunReport,
  type PlanRunEvent,
} from '../modules/hocon/plan-runner.js';

const DB_PORT = Number(process.env.TC_DB_PORT ?? 15433);
const DB = { host: '127.0.0.1', port: DB_PORT, database: 'yugabyte', user: 'yugabyte', password: 'yugabyte' };
const DB_URL = `jdbc:postgresql://127.0.0.1:${DB_PORT}/yugabyte`;

const log = () => {};
const exec = (type: string, config: Record<string, unknown>, inputs: Record<string, unknown> = {}) =>
  executeNodeTest(type, config, inputs, log);

let seq = 0;
async function runPlan(plan: Record<string, unknown>) {
  const executionId = `fix-${Date.now()}-${seq++}`;
  const events: PlanRunEvent[] = [];
  const done = new Promise<void>((resolve) => {
    startPlanRun(executionId, plan as never, {});
    subscribeToPlanRun(executionId, (event) => {
      events.push(event);
      if (event.type === 'execution:completed') resolve();
    });
  });
  await done;
  const status = getPlanRunStatus(executionId) as any;
  return { executionId, status, events, steps: status.results as any[] };
}

const tg = (children: unknown[], config: Record<string, unknown> = {}) => ({
  type: 'thread-group',
  name: 'TG',
  config: { threads: 1, loops: 1, ...config },
  children,
});

const script = (name: string, body: string) => ({ type: 'script-sampler', name, config: { script: body } });

/** Echo server: returns the request headers as JSON; /graphql answers like a GraphQL server. */
let server: http.Server;
let base = '';
const cookiesSeen: Array<string | undefined> = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      cookiesSeen.push(req.headers.cookie);
      res.writeHead(200, { 'content-type': 'application/json' });
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/graphql') {
        res.end(JSON.stringify({ data: { headers: req.headers } }));
      } else {
        res.end(JSON.stringify({ headers: req.headers }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

describe('1: jdbc-connection-config', () => {
  it('parses PostgreSQL and YugabyteDB JDBC URLs', () => {
    expect(parseJdbcUrl('jdbc:postgresql://db.example:6543/app?user=u&password=p%40ss')).toEqual({
      host: 'db.example', port: 6543, database: 'app', user: 'u', password: 'p@ss',
    });
    expect(parseJdbcUrl('jdbc:postgresql://h1:1111,h2:2222/app')).toMatchObject({ host: 'h1', port: 1111, database: 'app' });
    expect(parseJdbcUrl('jdbc:postgresql:app')).toEqual({ host: 'localhost', port: 5432, database: 'app' });
    expect(parseJdbcUrl('jdbc:yugabytedb://yb/yugabyte')).toEqual({ host: 'yb', port: 5433, database: 'yugabyte' });
    expect(parseJdbcUrl('jdbc:postgresql://[::1]:5000/x')).toMatchObject({ host: '::1', port: 5000 });
    expect(() => parseJdbcUrl('jdbc:mysql://h/db')).toThrow(/not supported/);
  });

  it('a jdbc-request uses the plan-level connection config named by connectionRef', async () => {
    const { status, steps } = await runPlan({
      name: 'jdbc pool',
      nodes: [
        { type: 'jdbc-connection-config', name: 'pool', config: { name: 'yb', url: DB_URL, username: 'yugabyte', password: 'yugabyte' } },
        tg([{ type: 'jdbc-request', name: 'q', config: { connectionRef: 'yb', query: 'SELECT 41 + 1 AS answer' } }]),
      ],
    });
    expect(steps[0].status).toBe('passed');
    expect(steps[0].output).toContain('"answer":42');
    expect(status.failed).toBe(0);
  });

  it('runs an imported JMeter plan with a JDBC Connection Configuration', async () => {
    const jmx = `<?xml version="1.0"?><jmeterTestPlan><hashTree><TestPlan testclass="TestPlan" testname="jdbc"/><hashTree>
<JDBCDataSource testclass="JDBCDataSource" testname="pool"><stringProp name="dataSource">ybPool</stringProp>
<stringProp name="dbUrl">${DB_URL}</stringProp><stringProp name="driver">org.postgresql.Driver</stringProp>
<stringProp name="username">yugabyte</stringProp><stringProp name="password">yugabyte</stringProp></JDBCDataSource><hashTree/>
<ThreadGroup testclass="ThreadGroup" testname="TG"><intProp name="ThreadGroup.num_threads">1</intProp></ThreadGroup><hashTree>
<JDBCSampler testclass="JDBCSampler" testname="select"><stringProp name="dataSource">ybPool</stringProp>
<stringProp name="queryType">Select Statement</stringProp><stringProp name="query">SELECT 7 AS seven</stringProp>
<stringProp name="variableNames">seven</stringProp></JDBCSampler><hashTree/>
</hashTree></hashTree></hashTree></jmeterTestPlan>`;
    const { plan } = importJmx(jmx);
    const { steps, events } = await runPlan(plan as never);
    const select = steps.find((s) => s.nodeName === 'select');
    expect(select.status).toBe('passed');
    const done = events.find((e) => e.type === 'node:completed' && e.nodeName === 'select') as any;
    expect(done.extractedVariables).toMatchObject({ seven_1: '7', 'seven_#': '1' });
  });

  it('a config in the request scope wins over a same-named plan-level one', async () => {
    const { steps } = await runPlan({
      name: 'jdbc scope',
      nodes: [
        { type: 'jdbc-connection-config', name: 'bad', config: { name: 'db', url: 'jdbc:postgresql://127.0.0.1:1/nowhere' } },
        tg([
          { type: 'jdbc-connection-config', name: 'good', config: { name: 'db', url: DB_URL, username: 'yugabyte', password: 'yugabyte' } },
          { type: 'jdbc-request', name: 'q', config: { connectionRef: 'db', query: 'SELECT 1' } },
        ]),
      ],
    });
    expect(steps.find((s) => s.nodeName === 'q').status).toBe('passed');
  });

  it('a url on the request wins over the config endpoint; credentials still come from the config', async () => {
    const { steps } = await runPlan({
      name: 'jdbc request url',
      nodes: [
        { type: 'jdbc-connection-config', name: 'cfg', config: { name: 'db', host: 'nowhere.invalid', port: 1, username: 'yugabyte', password: 'yugabyte' } },
        tg([{ type: 'jdbc-request', name: 'q', config: { connectionRef: 'db', url: DB_URL, query: 'SELECT 1' } }]),
      ],
    });
    expect(steps[0].status).toBe('passed');
  });

  it('an unknown connectionRef fails with a clear message instead of using localhost', async () => {
    const { steps } = await runPlan({
      name: 'jdbc missing',
      nodes: [tg([{ type: 'jdbc-request', name: 'q', config: { connectionRef: 'nope', query: 'SELECT 1' } }])],
    });
    expect(steps[0].status).toBe('failed');
    expect(steps[0].error).toContain('No JDBC connection named "nope"');
  });

  it('a non-PostgreSQL JDBC URL fails the step', async () => {
    const result = await exec('jdbc-request', { url: 'jdbc:mysql://h/db', query: 'SELECT 1' });
    expect(result.status).toBe('error');
    expect(result.error).toContain('only jdbc:postgresql://');
  });
});

describe('2: jdbc-request ignores thread variables named like connection settings', () => {
  it('host, port, database, user and password variables do not override the config', async () => {
    const result = await exec('jdbc-request', { ...DB, query: 'SELECT 1 AS one' }, {
      host: 'nowhere.invalid', port: 1, database: 'x', user: 'x', password: 'x',
    });
    expect(result.status).toBe('success');
  });
});

describe('3: graphql-request headers', () => {
  it('accepts headers as a [{ name, value }] list and as an object', async () => {
    for (const headers of [[{ name: 'X-List', value: 'a' }], { 'X-List': 'a' }]) {
      const result = await exec('graphql-request', { endpoint: `${base}/graphql`, query: '{ ping }', headers });
      expect(result.status).toBe('success');
      expect((result.output as any).body.data.headers['x-list']).toBe('a');
    }
  });
});

describe('4: fields the editor offers', () => {
  it('transaction generateParentSample: one step for the transaction, child steps in its output', async () => {
    const tx = (parent: boolean) => ({
      type: 'transaction-controller',
      name: 'TX',
      config: { generateParentSample: parent },
      children: [script('a', 'return 1;'), script('b', 'throw new Error("boom");')],
    });
    const parent = await runPlan({ name: 'tx parent', nodes: [tg([tx(true)])] });
    expect(parent.steps.map((s) => s.nodeName)).toEqual(['TX']);
    expect(parent.status.totalTests).toBe(1);
    expect(parent.status.failed).toBe(1);
    expect(parent.steps[0].error).toContain('1 of 2 samples failed; first: "b"');
    expect(parent.steps[0].output).toContain('- a (script-sampler): passed');
    expect(parent.steps[0].output).toContain('- b (script-sampler): failed');
    const report = JSON.parse(getPlanRunReport(parent.executionId, 'json') as string);
    expect(report.summary.totalTests).toBe(1);
    // Child events are still streamed, marked as sub-results.
    const childEvents = parent.events.filter((e) => e.type === 'node:completed' && e.subResult);
    expect(childEvents.map((e) => e.nodeName)).toEqual(['a', 'b']);

    const flat = await runPlan({ name: 'tx flat', nodes: [tg([tx(false)])] });
    expect(flat.steps.map((s) => s.nodeName)).toEqual(['a', 'b', 'TX']);
    // D3 (round 7): the transaction-controller parent is not a sample; it is counted in `transactions`.
    expect(flat.status.totalTests).toBe(2);
    expect((flat.status as { transactions?: number }).transactions).toBe(1);
  });

  it('transaction generateParentSample keeps the child steps when the run stops inside it', async () => {
    const { steps } = await runPlan({
      name: 'tx stop',
      nodes: [tg([{
        type: 'transaction-controller',
        name: 'TX',
        config: { generateParentSample: true },
        children: [script('a', 'return 1;'), script('b', 'throw new Error("stop");'), script('c', 'return 3;')],
      }], { onSampleError: 'stopthread' })],
    });
    expect(steps.map((s) => s.nodeName)).toEqual(['a', 'b']);
  });

  it('shell-command runs in workingDirectory and fails clearly when it does not exist', async () => {
    const dir = realpathSync(os.tmpdir());
    const result = await exec('shell-command', { command: 'pwd', workingDirectory: dir });
    expect(result.status).toBe('success');
    expect((result.output as any).stdout.trim()).toBe(dir);
    const missing = await exec('shell-command', { command: 'pwd', workingDirectory: '/no/such/dir/tc' });
    expect(missing.status).toBe('error');
    expect(missing.error).toBe('Working directory not found: "/no/such/dir/tc"');
  });

  it('jdbc-request variableNames sets name_1..name_N and name_#, and removes extra old values', async () => {
    const query = "SELECT * FROM (VALUES (1, 'x', 'p'), (2, 'y', 'q')) AS t(id, label, skip) ORDER BY id";
    const result = await exec('jdbc-request', { ...DB, query, variableNames: 'id,label,' }, { 'id_#': '3', id_3: 'old' });
    expect(result.status).toBe('success');
    expect(result.extractedValues).toMatchObject({ id_1: '1', id_2: '2', 'id_#': '2', label_1: 'x', label_2: 'y', 'label_#': '2' });
    expect('id_3' in result.extractedValues!).toBe(true);
    expect(result.extractedValues!.id_3).toBeUndefined();
    expect(Object.keys(result.extractedValues!).some((k) => k.startsWith('skip'))).toBe(false);
  });

  it('http-cookie-manager sends preset cookies; clearEachIteration keeps them', async () => {
    cookiesSeen.length = 0;
    await runPlan({
      name: 'cookie presets',
      nodes: [tg([
        {
          type: 'http-cookie-manager',
          name: 'cookies',
          config: {
            clearEachIteration: true,
            cookies: [
              { name: 'pre', value: '1', domain: '127.0.0.1', path: '/' },
              { name: 'other', value: '2', domain: 'example.com', path: '/' },
              { name: 'sec', value: '3', domain: '127.0.0.1', path: '/', secure: true },
            ],
          },
        },
        { type: 'http-request', name: 'get', config: { method: 'GET', url: `${base}/a` } },
      ], { loops: 2 })],
    });
    expect(cookiesSeen).toEqual(['pre=1', 'pre=1']);
  });

  it('random-variable perThread with a seed: same sequence per thread; shared: one sequence', async () => {
    const plan = (perThread: boolean) => ({
      name: 'random',
      nodes: [tg([
        { type: 'random-variable', name: 'r', config: { variableName: 'r', minimum: 1, maximum: 1000000000, seed: 42, perThread } },
        script('read', 'return vars.get("r");'),
      ], { threads: 2 })],
    });
    const per = await runPlan(plan(true));
    const perValues = per.steps.map((s) => s.output);
    expect(perValues).toHaveLength(2);
    expect(perValues[0]).toBe(perValues[1]);
    const shared = await runPlan(plan(false));
    const sharedValues = shared.steps.map((s) => s.output);
    expect(sharedValues[0]).not.toBe(sharedValues[1]);
    // The shared sequence starts with the same first value as the per-thread one.
    expect(sharedValues).toContain(perValues[0]);
  });
});

describe('5: regex extractor group variables', () => {
  const response = { body: 'a=1; b=2; c=3' };

  it('sets name_g0.., name_g for the chosen match', async () => {
    const result = await exec('regex-extractor', { variableName: 'v', regularExpression: '(\\w)=(\\d)', matchNumber: 2 }, { response });
    expect(result.extractedValues).toEqual({ v: 'b', v_g0: 'b=2', v_g1: 'b', v_g2: '2', v_g: '2' });
  });

  it('with -1 sets name_N_gM for each match and removes single-match groups', async () => {
    const result = await exec('regex-extractor', { variableName: 'v', regularExpression: '(\\w)=(\\d)', matchNumber: -1, defaultValue: 'D' }, {
      response, v_g: '2', v_g0: 'old', v_g1: 'old', v_g2: 'old',
    });
    const values = result.extractedValues!;
    expect(values).toMatchObject({ v: 'D', v_matchNr: '3', v_1: 'a', v_1_g0: 'a=1', v_1_g1: 'a', v_1_g2: '1', v_1_g: '2', v_3_g2: '3' });
    expect('v_g' in values && values.v_g === undefined).toBe(true);
    expect('v_g2' in values && values.v_g2 === undefined).toBe(true);
  });

  it('removes groups left by an earlier match with more groups, and all groups when nothing matches', async () => {
    const fewer = await exec('regex-extractor', { variableName: 'v', regularExpression: '(\\w)=\\d' }, { response, v_g: '3', v_g3: 'old' });
    expect(fewer.extractedValues).toMatchObject({ v: 'a', v_g: '1', v_g1: 'a' });
    expect('v_g3' in fewer.extractedValues! && fewer.extractedValues!.v_g3 === undefined).toBe(true);
    const none = await exec('regex-extractor', { variableName: 'v', regularExpression: 'zzz(\\d)', defaultValue: 'D' }, { response, v_g: '1', v_g0: 'x', v_g1: 'y' });
    expect(none.extractedValues).toEqual({ v: 'D', v_g: undefined, v_g0: undefined, v_g1: undefined });
  });
});

describe('6: JSON extractor match numbers', () => {
  const response = { body: JSON.stringify({ ids: [1, 2, 3], one: [9] }) };

  it('sets name_matchNr for a positive match number, not for 0 (random)', async () => {
    const first = await exec('json-extractor', { variableName: 'id', jsonPath: '$.ids[*]', matchNumber: 1 }, { response });
    expect(first.extractedValues).toMatchObject({ id: '1', id_matchNr: '3' });
    const random = await exec('json-extractor', { variableName: 'id', jsonPath: '$.ids[*]', matchNumber: 0 }, { response });
    expect(['1', '2', '3']).toContain(random.extractedValues!.id);
    expect(random.extractedValues!.id_matchNr).toBeUndefined();
  });

  it('a single value is stored whatever the match number (JSONPostProcessor.handleSingleResult)', async () => {
    const result = await exec('json-extractor', { variableName: 'x', jsonPath: '$.one[*]', matchNumber: 3, defaultValue: 'D' }, { response });
    expect(result.extractedValues).toMatchObject({ x: '9', x_matchNr: '1' });
    const outOfRange = await exec('json-extractor', { variableName: 'x', jsonPath: '$.ids[*]', matchNumber: 5, defaultValue: 'D' }, { response });
    expect(outOfRange.extractedValues).toMatchObject({ x: 'D', x_matchNr: '3' });
  });

  it('imports a blank match_numbers as 0 (random), as JMeter reads it', () => {
    const extractor = (matchNumbers: string) => importJmx(`<?xml version="1.0"?><jmeterTestPlan><hashTree><TestPlan testclass="TestPlan" testname="j"/><hashTree>
<ThreadGroup testclass="ThreadGroup" testname="TG"><intProp name="ThreadGroup.num_threads">1</intProp></ThreadGroup><hashTree>
<HTTPSamplerProxy testclass="HTTPSamplerProxy" testname="s"><stringProp name="HTTPSampler.domain">h</stringProp></HTTPSamplerProxy><hashTree>
<JSONPostProcessor testclass="JSONPostProcessor" testname="j"><stringProp name="JSONPostProcessor.referenceNames">a;b</stringProp>
<stringProp name="JSONPostProcessor.jsonPathExprs">$.a;$.b</stringProp><stringProp name="JSONPostProcessor.defaultValues">;</stringProp>
<stringProp name="JSONPostProcessor.match_numbers">${matchNumbers}</stringProp></JSONPostProcessor><hashTree/>
</hashTree></hashTree></hashTree></hashTree></jmeterTestPlan>`).plan.nodes[0].children![0].children![0].config as Record<string, any>;
    expect(extractor('').matchNumber).toBe(0);
    expect(extractor('').extra[0].matchNumber).toBe(0);
    expect(extractor('2').matchNumber).toBe(2);
    expect(extractor('2').extra[0].matchNumber).toBe(0);
  });
});

describe('7: JMX import redirect default', () => {
  it('a sampler without follow_redirects and auto_redirects does not follow redirects', () => {
    const { plan } = importJmx(`<?xml version="1.0"?><jmeterTestPlan><hashTree><TestPlan testclass="TestPlan" testname="r"/><hashTree>
<ThreadGroup testclass="ThreadGroup" testname="TG"><intProp name="ThreadGroup.num_threads">1</intProp></ThreadGroup><hashTree>
<HTTPSamplerProxy testclass="HTTPSamplerProxy" testname="s"><stringProp name="HTTPSampler.domain">h</stringProp></HTTPSamplerProxy><hashTree/>
</hashTree></hashTree></hashTree></jmeterTestPlan>`);
    expect(plan.nodes[0].children![0].config!.followRedirects).toBe(false);
  });
});

describe('8: shared node types', () => {
  it('lists the runtime types', () => {
    const types: NodeType[] = ['docker-run', 'docker-stop', 'k8s-pod', 'context-setup', 'postgresql-request', 'simple-controller'];
    const all = Object.values(NODE_CATEGORIES).flat() as string[];
    for (const type of types) expect(all).toContain(type);
  });
});

describe('9: conditions are single-pass', () => {
  it('a variable whose value is ${other} is compared literally in if, while and __jexl3', async () => {
    const { steps } = await runPlan({
      name: 'single pass',
      nodes: [
        tg([
          script('set', 'vars.put("other", "x"); vars.put("a", "$" + "{other}"); return 1;'),
          { type: 'if-controller', name: 'if', config: { condition: '"${a}" == "x"' }, children: [script('inside-if', 'return 1;')] },
          { type: 'while-controller', name: 'while', config: { condition: '"${a}" == "x"' }, children: [script('inside-while', 'return 1;')] },
          { type: 'if-controller', name: 'jexl', config: { condition: '${__jexl3("${a}" == "x")}' }, children: [script('inside-jexl', 'return 1;')] },
        ]),
      ],
    });
    const names = steps.map((s) => s.nodeName);
    expect(names).toContain('set');
    expect(names).not.toContain('inside-if');
    expect(names).not.toContain('inside-while');
    expect(names).not.toContain('inside-jexl');
  });
});
