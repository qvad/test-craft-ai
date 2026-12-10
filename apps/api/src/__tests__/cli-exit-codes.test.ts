/**
 * CLI `run` exit codes (needs the built CLI: cd apps/cli && npm run build).
 * A run that never happened exits non-zero with or without --ci; --ci only decides
 * the exit code for test failures.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = fileURLToPath(new URL('../../../cli/dist/index.js', import.meta.url));
const runJs = fileURLToPath(new URL('../../../cli/dist/commands/run.js', import.meta.url));

function runCli(args: string[], cwd: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args], { cwd, timeout: 20000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0;
      resolve({ code, output: `${stdout}${stderr}` });
    });
  });
}

describe.skipIf(!existsSync(cli))('CLI run exit codes', () => {
  let dir: string;
  let server: Server;
  let apiUrl: string;
  let lastBody: any;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tc-cli-'));
    writeFileSync(join(dir, 'plan.conf'), 'testcraft { plan { name = "x", nodes = [] } }');
    // Fake API: every plan is rejected the way the real API rejects invalid HOCON.
    server = createServer((req, res) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => {
        try { lastBody = JSON.parse(data); } catch { lastBody = undefined; }
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Failed to parse HOCON' }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    apiUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  it('missing plan file exits 1 without --ci', async () => {
    const { code } = await runCli(['run', 'missing.conf', '-o', 'out', '--api-url', apiUrl], dir);
    expect(code).toBe(1);
  });

  it('unreachable API exits 1 without --ci', async () => {
    const { code } = await runCli(['run', 'plan.conf', '-o', 'out', '--api-url', 'http://127.0.0.1:59999'], dir);
    expect(code).toBe(1);
  });

  it('plan rejected by the API exits 1 without --ci', async () => {
    const { code, output } = await runCli(['run', 'plan.conf', '-o', 'out', '--api-url', apiUrl], dir);
    expect(code).toBe(1);
    expect(output).toContain('Failed to parse HOCON');
  });

  it('-v without "=" prints a warning and is not sent', async () => {
    const { output } = await runCli(['run', 'plan.conf', '-o', 'out', '--api-url', apiUrl, '-v', 'tok', 'a=b=c'], dir);
    expect(output).toMatch(/Warning: ignoring variable "tok"/);
    expect(lastBody.variables).toEqual({ a: 'b=c' });
  });

  it('exitCodeFor: --ci only controls test failures', async () => {
    const { exitCodeFor } = await import(pathToFileURL(runJs).href);
    expect(exitCodeFor('success', {})).toBe(0);
    expect(exitCodeFor('failed', {})).toBe(0);
    expect(exitCodeFor('failed', { ci: true })).toBe(1);
    expect(exitCodeFor('error', {})).toBe(1);
    expect(exitCodeFor('cancelled', {})).toBe(1);
    expect(exitCodeFor('cancelled', { interrupted: true })).toBe(130);
  });
});
