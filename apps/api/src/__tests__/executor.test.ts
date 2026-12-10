/**
 * Unit tests for single-node execution: assertions, extractors, scripts and unsupported types.
 * Assertions and extractors read a response given in inputs.response, so no server is needed.
 */
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { executeNodeTest, lastErrorLine, releaseContainers, type ResponseInput } from '../modules/testing/executor.js';

const hasDocker = spawnSync('docker', ['version'], { stdio: 'ignore' }).status === 0;
import { resolveString } from '../modules/hocon/jmeter-functions.js';

const log = () => {};
const json = (body: unknown, extra: Partial<ResponseInput> = {}): { response: ResponseInput } => ({
  response: { statusCode: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), duration: 40, ...extra },
});
const exec = (type: string, config: Record<string, unknown>, inputs: Record<string, unknown> = {}) =>
  executeNodeTest(type, config, inputs, log);

describe('assertions', () => {
  it('response-assertion checks the response code, and negation inverts it', async () => {
    expect((await exec('response-assertion', { testField: 'response-code', testType: 'equals', patterns: ['200'] }, json({}))).status).toBe('success');
    expect((await exec('response-assertion', { testField: 'response-code', testType: 'equals', patterns: ['201'] }, json({}))).status).toBe('error');
    expect((await exec('response-assertion', { testField: 'response-code', testType: 'equals', patterns: ['201'], negation: true }, json({}))).status).toBe('success');
  });

  it('json-assertion compares the value at a JSONPath', async () => {
    const inputs = json({ items: [{ name: 'Pine shelf' }] });
    expect((await exec('json-assertion', { jsonPath: '$.items[0].name', expectedValue: 'Pine shelf' }, inputs)).status).toBe('success');
    expect((await exec('json-assertion', { jsonPath: '$.items[0].name', expectedValue: 'Oak' }, inputs)).status).toBe('error');
    expect((await exec('json-assertion', { jsonPath: '$.missing' }, inputs)).status).toBe('error');
  });

  it('json-schema-assertion validates with ajv', async () => {
    const schema = { type: 'object', required: ['id'], properties: { id: { type: 'number' } } };
    expect((await exec('json-schema-assertion', { schema }, json({ id: 1 }))).status).toBe('success');
    expect((await exec('json-schema-assertion', { schema }, json({ id: 'x' }))).status).toBe('error');
  });

  it('duration, size and md5 assertions use the real response', async () => {
    const body = 'hello';
    const inputs = { response: { statusCode: 200, body, duration: 40 } };
    expect((await exec('duration-assertion', { maxDuration: 100 }, inputs)).status).toBe('success');
    expect((await exec('duration-assertion', { maxDuration: 10 }, inputs)).status).toBe('error');
    expect((await exec('size-assertion', { size: 5, comparisonType: 'equals' }, inputs)).status).toBe('success');
    expect((await exec('size-assertion', { size: 3, comparisonType: 'lessThan' }, inputs)).status).toBe('error');
    const md5 = createHash('md5').update(body).digest('hex');
    expect((await exec('md5hex-assertion', { md5hex: md5 }, inputs)).status).toBe('success');
    expect((await exec('md5hex-assertion', { md5hex: '0'.repeat(32) }, inputs)).status).toBe('error');
  });

  it('xpath and xml assertions parse XML', async () => {
    const inputs = { response: { statusCode: 200, body: '<shop><item id="1">Kettle</item></shop>' } };
    expect((await exec('xpath-assertion', { xpath: '/shop/item[@id="1"]' }, inputs)).status).toBe('success');
    expect((await exec('xpath-assertion', { xpath: '/shop/item[@id="2"]' }, inputs)).status).toBe('error');
    expect((await exec('xml-assertion', {}, inputs)).status).toBe('success');
    expect((await exec('xml-assertion', {}, { response: { statusCode: 200, body: '<shop><item></shop>' } })).status).toBe('error');
  });

  it('an assertion without a response fails instead of passing', async () => {
    expect((await exec('response-assertion', { patterns: ['x'] })).status).toBe('error');
  });
});

describe('extractors', () => {
  const html = { response: { statusCode: 200, body: '<ul><li class="i" data-id="7">A</li><li class="i" data-id="9">B</li></ul> token=abc123;' } };

  it('regex, boundary and css extractors return extracted values', async () => {
    expect((await exec('regex-extractor', { variableName: 't', regularExpression: 'token=(\\w+)', template: '$1$' }, html)).extractedValues).toEqual({ t: 'abc123', t_g: '1', t_g0: 'token=abc123', t_g1: 'abc123' });
    expect((await exec('boundary-extractor', { variableName: 'b', leftBoundary: 'token=', rightBoundary: ';' }, html)).extractedValues).toEqual({ b: 'abc123' });
    expect((await exec('css-extractor', { variableName: 'id', cssSelector: 'li.i', attribute: 'data-id', matchNumber: 2 }, html)).extractedValues).toEqual({ id: '9' });
  });

  it('matchNumber -1 returns every match with a count', async () => {
    const result = await exec('json-extractor', { variableName: 'n', jsonPath: '$.items[*].name', matchNumber: -1 }, json({ items: [{ name: 'a' }, { name: 'b' }] }));
    expect(result.extractedValues).toMatchObject({ n_1: 'a', n_2: 'b', n_matchNr: '2' });
  });

  it('uses the default value when nothing matches', async () => {
    const result = await exec('regex-extractor', { variableName: 'x', regularExpression: 'nope(\\d+)', defaultValue: 'NONE' }, html);
    expect(result.extractedValues).toEqual({ x: 'NONE' });
  });
});

describe('scripts and unsupported types', () => {
  it('runs JavaScript with vars.put', async () => {
    const result = await exec('jsr223-postprocessor', { language: 'javascript', script: 'vars.put("sum", String(2 + 3));' });
    expect(result.status).toBe('success');
    expect(result.extractedValues).toEqual({ sum: '5' });
  });

  it('refuses Groovy instead of pretending to run it', async () => {
    const result = await exec('jsr223-postprocessor', { language: 'groovy', script: 'vars.put("a","b")' });
    expect(result.status).toBe('error');
  });

  it('returns an error for unknown and plan-only node types', async () => {
    expect((await exec('kafka-producer', {})).error).toContain('not supported');
    expect((await exec('loop-controller', {})).error).toContain('runs only inside a plan');
  });
});

describe('JMeter functions', () => {
  const ctx = { vars: { user: 'alice', n: '4' }, properties: { port: '18080' }, threadNum: 3 };

  it('resolves variables, properties and nested functions', () => {
    expect(resolveString('http://h:${__P(port,80)}/u/${user}', ctx)).toBe('http://h:18080/u/alice');
    expect(resolveString('${__P(missing,9)}', ctx)).toBe('9');
    expect(resolveString('${__intSum(${n},6)}', ctx)).toBe('10');
    expect(resolveString('${__threadNum}', ctx)).toBe('3');
    expect(resolveString('${__urlencode(a b&c)}', ctx)).toBe('a+b%26c');
  });

  it('leaves unknown variables as written, like JMeter', () => {
    expect(resolveString('${nobody}', ctx)).toBe('${nobody}');
  });
});

describe('process samplers', () => {
  it('lastErrorLine skips stack frames', () => {
    expect(lastErrorLine("docker: invalid spec: :/opt:ro\nSee 'docker run --help'.\n")).toBe('docker: invalid spec: :/opt:ro');
    expect(lastErrorLine('docker: Error response from daemon: Conflict.\nRun \'docker run --help\' for more information\n')).toBe(
      'docker: Error response from daemon: Conflict.'
    );
    expect(lastErrorLine('Exception: boom\n\tat a.b(C.java:1)\n\t... 3 more\n')).toBe('Exception: boom');
    expect(lastErrorLine('')).toBe('');
  });

  it('shell-command stops when the signal aborts', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = executeNodeTest('shell-command', { command: 'sleep', arguments: ['30'] }, {}, () => {}, { signal: controller.signal });
    setTimeout(() => controller.abort(), 200);
    const result = await pending;
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.status).toBe('error');
    expect(result.error).toBe('Stopped by SIGTERM');
  });

  it('shell-command explains a whole command line in "command"', async () => {
    const result = await executeNodeTest('shell-command', { command: 'echo hello world' }, {}, () => {});
    expect(result.status).toBe('error');
    expect(result.error).toContain('Put only the program in "command"');
  });

  it('shell-command without a command fails with a message', async () => {
    const result = await executeNodeTest('shell-command', {}, {}, () => {});
    expect(result.error).toContain('shell-command needs "command"');
  });

  it('docker-run without imageName fails with a message, not a TypeError', async () => {
    const missing = await executeNodeTest('docker-run', {}, {}, () => {});
    expect(missing.error).toContain('docker-run needs "imageName"');
    const wrongKey = await executeNodeTest('docker-run', { image: 'alpine:3' }, {}, () => {});
    expect(wrongKey.error).toContain('found "image"');
  });

  it.skipIf(!hasDocker)('docker-run does not remove a named container that another run owns', async () => {
    const config = { imageName: 'alpine', imageTag: '3', command: 'true', name: 'tc-owner-test' };
    try {
      const first = await executeNodeTest('docker-run', config, {}, log, { owner: 'run-a' });
      expect(first.status).toBe('success');
      const other = await executeNodeTest('docker-run', config, {}, log, { owner: 'run-b' });
      expect(other.status).toBe('error');
      expect(other.error).toContain('in use by another running plan (run-a)');
      const same = await executeNodeTest('docker-run', config, {}, log, { owner: 'run-a' });
      expect(same.status).toBe('success');
      releaseContainers('run-a');
      const after = await executeNodeTest('docker-run', config, {}, log, { owner: 'run-b' });
      expect(after.status).toBe('success');
    } finally {
      releaseContainers('run-a');
      releaseContainers('run-b');
      spawnSync('docker', ['rm', '-f', 'tc-owner-test'], { stdio: 'ignore' });
    }
  }, 120000);
});
