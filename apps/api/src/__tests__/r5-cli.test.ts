/**
 * Round 5 CLI fixes (needs the built CLI: cd apps/cli && npm run build):
 * B-12 validate --offline skips strings and comments when counting braces, gives the
 * ${__P(name,default)} advice and labels the count "Nodes (all levels)";
 * B-13 run prints sub-results indented, keeps them out of the results, and records
 * promoted events without printing them again.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';

const cli = fileURLToPath(new URL('../../../cli/dist/index.js', import.meta.url));
const validateJs = fileURLToPath(new URL('../../../cli/dist/commands/validate.js', import.meta.url));

function runCli(args: string[], cwd: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args], { cwd, timeout: 20000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0;
      resolve({ code, output: `${stdout}${stderr}` });
    });
  });
}

const count = (text: string, part: string) => text.split(part).length - 1;

describe.skipIf(!existsSync(cli))('r5 CLI', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'tc-cli-r5-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe('B-12 validate --offline', () => {
    const plan = [
      'testcraft {',
      '  version = "1.0"',
      '  # a comment with { and [',
      '  // another comment }',
      '  plan {',
      '    name = "Braces {in} a name"',
      '    nodes = [',
      '      { type = "http-request", name = "a", config { body = "{\\"k\\": [1, 2}" } }',
      '      { type = "jsr223-assertion", name = "b", config { script = """if (x) { return [1"""" } }',
      '      { type = "loop-controller", name = "c", children = [ { type = "http-request", name = "d" } ] }',
      '    ]',
      '  }',
      '}',
      '',
    ].join('\n');

    it('ignores braces and brackets in strings, triple-quoted strings and comments', async () => {
      const { checkLocally, stripStringsAndComments } = await import(pathToFileURL(validateJs).href);
      const result = checkLocally(plan);
      expect(result.errors).toEqual([]);
      expect(result.info.nodes).toBe(4);
      expect(stripStringsAndComments('a = "x\\"{" # }\nb = """{"""\nc { } // ]')).toBe('a = "" \nb = ""\nc { } ');
      // Real imbalance is still found
      expect(checkLocally('testcraft { plan { name = "x", version = 1, nodes = [ ] }').errors).toContain(
        'Unbalanced braces: 2 open, 1 close'
      );
    });

    it('prints the __P advice and "Nodes (all levels)"', async () => {
      writeFileSync(join(dir, 'b12.conf'), plan.replace('name = "a"', 'name = "${env.USER}"'));
      const { code, output } = await runCli(['validate', 'b12.conf', '--offline', '--api-url', 'http://127.0.0.1:59996'], dir);
      expect(code).toBe(0);
      expect(output).toContain('use ${__P(name,default)} and -v name=value');
      expect(output).not.toContain('${?NAME}');
      expect(output).toContain('Nodes (all levels): 4');
    });
  });

  describe('B-13 run with sub-results', () => {
    let server: Server;
    let wss: WebSocketServer;
    let apiUrl: string;
    let events: unknown[] = [];

    beforeAll(async () => {
      writeFileSync(join(dir, 'plan.conf'), 'testcraft { plan { name = "x", nodes = [] } }');
      server = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          if (req.method === 'GET' && req.url?.startsWith('/api/v1/executions/e-sub/report')) {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('<testsuites/>');
            return;
          }
          const ok = req.method === 'POST' && req.url === '/api/v1/plans/execute';
          res.writeHead(ok ? 202 : 404, { 'content-type': 'application/json' });
          res.end(JSON.stringify(ok ? { executionId: 'e-sub' } : { error: 'not found' }));
        });
      });
      wss = new WebSocketServer({ server });
      wss.on('connection', (socket) => {
        for (const event of events) socket.send(JSON.stringify(event));
        setTimeout(() => socket.close(), 50);
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      apiUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    afterAll(async () => {
      wss.close();
      await new Promise((r) => server.close(r));
    });

    it('prints sub-results indented, lists only real failures, and does not print promoted events twice', async () => {
      events = [
        { type: 'execution:started', executionId: 'e-sub' },
        // Transaction with parent sample: its children are sub-results only
        { type: 'node:completed', nodeId: 'login', nodeName: 'Login', status: 'failed', duration: 4, error: 'HTTP 500', subResult: true },
        { type: 'node:completed', nodeId: 'tx', nodeName: 'Checkout TX', status: 'failed', duration: 9, error: '1 of 1 samples failed' },
        // Transaction without parent sample: the child is a sub-result, then promoted
        { type: 'node:completed', nodeId: 'cart', nodeName: 'Add to cart', status: 'failed', duration: 5, error: 'HTTP 404', subResult: true },
        { type: 'node:completed', nodeId: 'cart', nodeName: 'Add to cart', status: 'failed', duration: 5, error: 'HTTP 404', promoted: true },
        { type: 'execution:completed', executionId: 'e-sub', status: 'failed', totalTests: 2, passed: 0, failed: 2, skipped: 0, duration: 20 },
      ];
      const { code, output } = await runCli(['run', 'plan.conf', '-o', 'out-sub', '-f', 'junit', '--ci', '--api-url', apiUrl], dir);
      expect(code).toBe(1);
      expect(output).toContain('↳ ✗ Login (4ms)');
      expect(output).toContain('↳ ✗ Add to cart (5ms)');
      const failed = output.slice(output.indexOf('Failed Tests:'));
      expect(failed).toContain('Checkout TX');
      expect(failed).toContain('Add to cart');
      expect(failed).not.toContain('Login');
      // Once live, once in the Failed Tests list: the promoted event is not printed again
      expect(count(output, 'Add to cart')).toBe(2);
    });
  });
});
