/**
 * Exploratory round 5, fix agent 2: JMX import fidelity (B-1, B-2, B-3, B-6, B-7, B-8, B-9)
 * and executor fixes for tcp-sampler, shell-command and docker (B-1, B-6, C-3, C-6, C-7, C-8a).
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { importJmx } from '../modules/jmeter/jmx-importer.js';
import { executeNodeTest, releaseContainers } from '../modules/testing/executor.js';

const hasDocker = spawnSync('docker', ['version'], { stdio: 'ignore' }).status === 0;
const noLog = () => {};

/** A plan with one thread group that holds `body`. */
function jmx(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3"><hashTree>
  <TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="r5fix"/>
  <hashTree>
    <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="TG"><intProp name="ThreadGroup.num_threads">1</intProp></ThreadGroup>
    <hashTree>${body}</hashTree>
  </hashTree>
</hashTree></jmeterTestPlan>`;
}

function imported(body: string) {
  const result = importJmx(jmx(body));
  return { ...result, nodes: result.plan.nodes[0].children ?? [] };
}

describe('r5 JMX import', () => {
  it('B-1: TCPSampler imports server and closeConnection', () => {
    const { nodes } = imported(`
      <TCPSampler guiclass="TCPSamplerGui" testclass="TCPSampler" testname="tcp">
        <stringProp name="TCPSampler.server">127.0.0.2</stringProp>
        <stringProp name="TCPSampler.port">18112</stringProp>
        <stringProp name="TCPSampler.request">ping</stringProp>
        <boolProp name="TCPSampler.closeConnection">true</boolProp>
      </TCPSampler><hashTree/>`);
    expect(nodes[0].type).toBe('tcp-sampler');
    expect(nodes[0].config).toEqual({ server: '127.0.0.2', port: 18112, requestData: 'ping', closeConnection: true });
  });

  it('B-2: FloatProperty and floatProp with a <name> child are read', () => {
    const throughput = (prop: string) => imported(`
      <ThroughputController guiclass="ThroughputControllerGui" testclass="ThroughputController" testname="tp">
        <intProp name="ThroughputController.style">1</intProp>
        ${prop}
      </ThroughputController><hashTree/>`).nodes[0].config;
    expect(throughput('<FloatProperty><name>ThroughputController.percentThroughput</name><value>0.0</value><savedValue>0.0</savedValue></FloatProperty>'))
      .toMatchObject({ style: 'percent', percentThroughput: 0 });
    expect(throughput('<floatProp><name>ThroughputController.percentThroughput</name><value>25.5</value></floatProp>'))
      .toMatchObject({ percentThroughput: 25.5 });
    // The attribute form still works.
    expect(throughput('<stringProp name="ThroughputController.percentThroughput">40</stringProp>'))
      .toMatchObject({ percentThroughput: 40 });
  });

  it('B-2: an unreadable property is reported, not silently defaulted', () => {
    const { warnings, nodes } = imported(`
      <ConstantTimer guiclass="ConstantTimerGui" testclass="ConstantTimer" testname="ct">
        <doubleProp>no name here</doubleProp>
        <MysteryProperty name="x">1</MysteryProperty>
        <stringProp name="ConstantTimer.delay">50</stringProp>
      </ConstantTimer><hashTree/>`);
    expect(nodes[0].config).toEqual({ delay: 50 });
    expect(warnings).toContain('"ct" (ConstantTimer): could not read doubleProp, MysteryProperty "x"; the default value is used');
  });

  it('B-7: ConstantThroughputTimer reads the doubleProp throughput and warns on calcMode', () => {
    const timer = (calcMode: string) => imported(`
      <HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="get">
        <stringProp name="HTTPSampler.domain">127.0.0.1</stringProp>
      </HTTPSamplerProxy>
      <hashTree>
        <ConstantThroughputTimer guiclass="TestBeanGUI" testclass="ConstantThroughputTimer" testname="ctt">
          <intProp name="calcMode">${calcMode}</intProp>
          <doubleProp><name>throughput</name><value>6000.0</value><savedValue>0.0</savedValue></doubleProp>
        </ConstantThroughputTimer><hashTree/>
      </hashTree>`);
    const plain = timer('0');
    expect(plain.nodes[0].children?.[0].config).toEqual({ throughput: 6000 });
    expect(plain.warnings).toEqual([]);
    const shared = timer('2');
    expect(shared.warnings.join('\n')).toContain('"ctt": calcMode 2 is not supported');
  });

  it('B-3: Cookie.secure is imported', () => {
    const { nodes } = imported(`
      <CookieManager guiclass="CookiePanel" testclass="CookieManager" testname="cm">
        <collectionProp name="CookieManager.cookies">
          <elementProp name="sec" elementType="Cookie" testname="sec">
            <stringProp name="Cookie.value">s1</stringProp>
            <stringProp name="Cookie.domain">example.test</stringProp>
            <stringProp name="Cookie.path">/</stringProp>
            <boolProp name="Cookie.secure">true</boolProp>
          </elementProp>
          <elementProp name="plain" elementType="Cookie" testname="plain">
            <stringProp name="Cookie.value">p1</stringProp>
            <stringProp name="Cookie.domain">example.test</stringProp>
            <boolProp name="Cookie.secure">false</boolProp>
          </elementProp>
        </collectionProp>
      </CookieManager><hashTree/>`);
    const cookies = (nodes[0].config as { cookies: Array<Record<string, unknown>> }).cookies;
    expect(cookies[0]).toMatchObject({ name: 'sec', secure: true });
    expect(cookies[1].secure).toBeUndefined();
  });

  it('B-6: SystemSampler keeps argv, environment, timeout and the return-code check', () => {
    const { nodes, warnings } = imported(`
      <SystemSampler guiclass="SystemSamplerGui" testclass="SystemSampler" testname="os">
        <boolProp name="SystemSampler.checkReturnCode">true</boolProp>
        <stringProp name="SystemSampler.expectedReturnCode">3</stringProp>
        <stringProp name="SystemSampler.command">sh</stringProp>
        <elementProp name="SystemSampler.arguments" elementType="Arguments">
          <collectionProp name="Arguments.arguments">
            <elementProp name="" elementType="Argument"><stringProp name="Argument.name"></stringProp><stringProp name="Argument.value">-c</stringProp></elementProp>
            <elementProp name="" elementType="Argument"><stringProp name="Argument.name"></stringProp><stringProp name="Argument.value">echo ok $FOO; exit 3</stringProp></elementProp>
          </collectionProp>
        </elementProp>
        <elementProp name="SystemSampler.environment" elementType="Arguments">
          <collectionProp name="Arguments.arguments">
            <elementProp name="FOO" elementType="Argument"><stringProp name="Argument.name">FOO</stringProp><stringProp name="Argument.value">bar</stringProp></elementProp>
          </collectionProp>
        </elementProp>
        <stringProp name="SystemSampler.directory">/tmp</stringProp>
        <longProp name="SystemSampler.timeout">5000</longProp>
        <stringProp name="SystemSampler.stdout">out.txt</stringProp>
      </SystemSampler><hashTree/>`);
    expect(nodes[0].config).toEqual({
      command: 'sh',
      arguments: ['-c', 'echo ok $FOO; exit 3'],
      environmentVariables: { FOO: 'bar' },
      workingDirectory: '/tmp',
      timeout: 5000,
      checkReturnCode: true,
      expectedReturnCode: 3,
    });
    expect(warnings).toContain('"os": stdout file redirection is not supported and was dropped');
  });

  it('B-6: SystemSampler with checkReturnCode false (the JMeter default) passes any exit code', () => {
    const { nodes } = imported(`
      <SystemSampler guiclass="SystemSamplerGui" testclass="SystemSampler" testname="os">
        <stringProp name="SystemSampler.command">true</stringProp>
        <longProp name="SystemSampler.timeout">0</longProp>
      </SystemSampler><hashTree/>`);
    expect(nodes[0].config).toEqual({ command: 'true', checkReturnCode: false });
  });

  it('B-8: elements below a dropped element are counted and named in the warning', () => {
    const { stats, warnings, nodes } = imported(`
      <JavaSampler guiclass="JavaTestSamplerGui" testclass="JavaSampler" testname="java">
        <stringProp name="classname">x</stringProp>
      </JavaSampler>
      <hashTree>
        <ConstantTimer guiclass="ConstantTimerGui" testclass="ConstantTimer" testname="t1"/><hashTree/>
        <GenericController guiclass="LogicControllerGui" testclass="GenericController" testname="inner"/>
        <hashTree>
          <ConstantTimer guiclass="ConstantTimerGui" testclass="ConstantTimer" testname="t2"/><hashTree/>
        </hashTree>
      </hashTree>
      <ConfigTestElement guiclass="TCPConfigGui" testclass="ConfigTestElement" testname="tcpcfg"/>
      <hashTree>
        <ConstantTimer guiclass="ConstantTimerGui" testclass="ConstantTimer" testname="t3"/><hashTree/>
      </hashTree>`);
    // ThreadGroup + java + 3 below it + tcpcfg + 1 below it
    expect(stats).toMatchObject({ elements: 7, imported: 1, skipped: 6 });
    expect(stats.elements).toBe(stats.imported + stats.skipped);
    expect(nodes).toEqual([]);
    expect(warnings).toContain('"java" (JavaSampler) has no TestCraft equivalent and was not imported (with its 3 child elements)');
    expect(warnings).toContain('"tcpcfg" (ConfigTestElement) was not imported (with its 1 child element)');
  });

  it('B-9: HTMLAssertion is not imported and is reported', () => {
    const { stats, warnings, nodes } = imported(`
      <HTMLAssertion guiclass="HTMLAssertionGui" testclass="HTMLAssertion" testname="html">
        <longProp name="html_assertion_errorthreshold">0</longProp>
      </HTMLAssertion><hashTree/>`);
    expect(nodes).toEqual([]);
    expect(stats.byType['html-assertion']).toBeUndefined();
    expect(stats.skipped).toBe(1);
    expect(warnings).toContain('"html" (HTMLAssertion) has no TestCraft equivalent and was not imported');
  });
});

describe('r5 executor: tcp-sampler and shell-command', () => {
  it('B-1: tcp-sampler without "server" fails instead of connecting to localhost', async () => {
    const missing = await executeNodeTest('tcp-sampler', { port: 18112, requestData: 'x' }, {}, noLog);
    expect(missing.status).toBe('error');
    expect(missing.error).toContain('tcp-sampler needs "server"');
    const oldKey = await executeNodeTest('tcp-sampler', { serverName: '127.0.0.1', port: 18112 }, {}, noLog);
    expect(oldKey.error).toContain('found "serverName"');
  });

  const sh = (script: string, extra: Record<string, unknown> = {}) =>
    executeNodeTest('shell-command', { command: 'sh', arguments: ['-c', script], ...extra }, {}, noLog);

  it('B-6: exit code 0 is still required by default', async () => {
    expect((await sh('exit 0')).status).toBe('success');
    const failed = await sh('exit 3');
    expect(failed.status).toBe('error');
    expect(failed.error).toBe('Exit code: 3');
  });

  it('B-6: expectedReturnCode and checkReturnCode are honored', async () => {
    expect((await sh('exit 3', { expectedReturnCode: 3 })).status).toBe('success');
    const wrong = await sh('exit 0', { expectedReturnCode: 3 });
    expect(wrong.status).toBe('error');
    expect(wrong.error).toBe('Exit code: 0 (expected 3)');
    expect((await sh('exit 5', { checkReturnCode: false })).status).toBe('success');
    expect((await sh('exit 5', { checkReturnCode: true, expectedReturnCode: 4 })).status).toBe('error');
  });

  it('C-8a: stdin is closed, so a program that reads stdin ends', async () => {
    const started = Date.now();
    // `sh` without -c reads its script from stdin; with stdin open it waits forever.
    const result = await executeNodeTest('shell-command', { command: 'sh' }, {}, noLog);
    expect(result.status).toBe('success');
    expect(Date.now() - started).toBeLessThan(3000);
  }, 10000);

  it('C-8a: timeout stops the process and reports it', async () => {
    const started = Date.now();
    // The sleep child keeps the output pipe open after sh is killed.
    const result = await sh('sleep 4; echo late', { timeout: 300 });
    expect(result.status).toBe('timeout');
    expect(result.error).toBe('timed out after 300 ms');
    expect(Date.now() - started).toBeLessThan(2500);
  }, 10000);

  it('C-8a: a process that ignores SIGTERM gets SIGKILL 2 s later', async () => {
    const started = Date.now();
    const result = await sh('trap "" TERM; exec sleep 8', { timeout: 200 });
    const elapsed = Date.now() - started;
    expect(result.error).toBe('timed out after 200 ms');
    expect(elapsed).toBeGreaterThanOrEqual(2000);
    expect(elapsed).toBeLessThan(5000);
  }, 15000);

  it('C-8a: a bad timeout value is an error', async () => {
    expect((await sh('true', { timeout: 'soon' })).error).toContain('"timeout" must be a number of milliseconds');
  });
});

describe.skipIf(!hasDocker)('r5 executor: docker', () => {
  const rm = (...names: string[]) => { for (const name of names) spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' }); };
  const exists = (name: string) => spawnSync('docker', ['inspect', '--type', 'container', name], { stdio: 'ignore' }).status === 0;

  it('C-7: pullPolicy becomes --pull, and an unknown value is an error', async () => {
    const bad = await executeNodeTest('docker-run', { imageName: 'alpine', pullPolicy: 'sometimes' }, {}, noLog);
    expect(bad.error).toContain('"pullPolicy" must be');

    const lines: string[] = [];
    const log = (_level: string, message: string) => { lines.push(message); };
    const defaults = await executeNodeTest('docker-run', { imageName: 'alpine', imageTag: '3', command: 'true', name: 'r5fix-pull' }, {}, log);
    expect(defaults.status).toBe('success');
    expect(lines.join('\n')).toContain('--pull missing');

    // never: a missing tag fails at once instead of being pulled.
    const never = await executeNodeTest('docker-run', { imageName: 'alpine', imageTag: 'r5fix-none', pullPolicy: 'never', command: 'true', name: 'r5fix-pull' }, {}, noLog);
    expect(never.status).toBe('error');
    expect(never.error).toContain('No such image');
    rm('r5fix-pull');
  }, 60000);

  it('C-6: a failed detached start removes the container and frees its name', async () => {
    // Hold a free host port so docker's port mapping fails at start (exit 125).
    const blocker = http.createServer((_req, res) => res.end('r5fix'));
    await new Promise<void>((done, fail) => { blocker.once('error', fail); blocker.listen(0, '127.0.0.1', done); });
    const port = (blocker.address() as AddressInfo).port;
    const config = { imageName: 'alpine', imageTag: '3', detach: true, command: 'sleep', args: ['30'], ports: [`127.0.0.1:${port}:80`], name: 'r5fix-portconflict' };
    try {
      const failed = await executeNodeTest('docker-run', config, {}, noLog, { owner: 'r5fix-run-a' });
      expect(failed.status).toBe('error');
      expect((failed.output as { exitCode: number }).exitCode).toBe(125);
      expect(exists('r5fix-portconflict')).toBe(false);
      // The owner entry was dropped: another run may use the name now.
      const other = await executeNodeTest('docker-run', { ...config, ports: [] }, {}, noLog, { owner: 'r5fix-run-b' });
      expect(other.status).toBe('success');
    } finally {
      await new Promise<void>((done) => blocker.close(() => done()));
      releaseContainers('r5fix-run-a');
      releaseContainers('r5fix-run-b');
      rm('r5fix-portconflict');
    }
  }, 60000);

  it('C-3: docker-stop refuses a container another running plan started, by name or id', async () => {
    let generated = '';
    try {
      const named = await executeNodeTest('docker-run', { imageName: 'alpine', imageTag: '3', detach: true, command: 'sleep', args: ['30'], name: 'r5fix-owned' }, {}, noLog, { owner: 'r5fix-run-a' });
      expect(named.status).toBe('success');
      const id = (named.output as { containerId: string }).containerId;

      const byName = await executeNodeTest('docker-stop', { containerName: 'r5fix-owned' }, {}, noLog, { owner: 'r5fix-run-b' });
      expect(byName.status).toBe('error');
      expect(byName.error).toContain('in use by another running plan (r5fix-run-a)');
      const byId = await executeNodeTest('docker-stop', { containerId: id.slice(0, 12) }, {}, noLog, { owner: 'r5fix-run-b' });
      expect(byId.error).toContain('in use by another running plan (r5fix-run-a)');
      const noOwner = await executeNodeTest('docker-stop', { containerName: 'r5fix-owned' }, {}, noLog);
      expect(noOwner.status).toBe('error');
      expect(exists('r5fix-owned')).toBe(true);

      // A generated name is registered too.
      const unnamed = await executeNodeTest('docker-run', { imageName: 'alpine', imageTag: '3', detach: true, command: 'sleep', args: ['30'] }, {}, noLog, { owner: 'r5fix-run-a' });
      generated = (unnamed.output as { containerName: string }).containerName;
      const stopGenerated = await executeNodeTest('docker-stop', { containerName: generated }, {}, noLog, { owner: 'r5fix-run-b' });
      expect(stopGenerated.error).toContain('in use by another running plan (r5fix-run-a)');

      // The owner may stop its own container.
      const own = await executeNodeTest('docker-stop', { containerName: 'r5fix-owned' }, {}, noLog, { owner: 'r5fix-run-a' });
      expect(own.status).toBe('success');
      expect(exists('r5fix-owned')).toBe(false);
    } finally {
      releaseContainers('r5fix-run-a');
      rm('r5fix-owned', ...(generated ? [generated] : []));
    }
  }, 90000);
});
