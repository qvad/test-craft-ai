/**
 * Round 7 CLI fixes: C-5 (a dropped stream is followed by polling), C-6 (a stalled stream is
 * found by ping/pong), D-6 (SIGTERM cancels the run and exits 143), D-7 (-f and -o checked before
 * the run; the summary printed before the reports), C-7 (a second Ctrl-C sends force), the
 * counting change (skipped and transactions outside Total Tests) and D-14 (the flat error shape).
 */
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AxiosError, AxiosHeaders } from 'axios';
import { WebSocketServer, type WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  LostContactError,
  UsageError,
  parseReportFormats,
  prepareOutputDir,
  printSummary,
  watchExecution,
  type WatchTimings,
} from '../commands/run.js';
import { errorMessage } from '../errors.js';

const CLI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FAST: WatchTimings = { pingIntervalMs: 150, pollIntervalMs: 30, pollTimeoutMs: 150, lostContactMs: 800 };

// ---------------------------------------------------------------- fake API

interface Request {
  method: string;
  path: string;
  body: string;
}

let api: Server;
let apiUrl: string;
let requests: Request[] = [];
/** HTTP routes of the current test; return false to fall through to 404. */
let route: (req: Request, res: ServerResponse) => boolean | void = () => false;
/** What the run stream does with a new connection. */
let onStream: (ws: WebSocket) => void = () => undefined;
let pong = true;
const sockets = new Set<Socket>();
const wss = new WebSocketServer({ noServer: true });
const wssNoPong = new WebSocketServer({ noServer: true, autoPong: false });

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  api = createServer((req: IncomingMessage, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const r = { method: req.method ?? 'GET', path: new URL(req.url ?? '/', 'http://x').pathname, body };
      requests.push(r);
      if (route(r, res) === false && !res.headersSent) json(res, 404, { statusCode: 404, error: 'Not Found', message: 'no route' });
    });
  });
  api.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  api.on('upgrade', (req, socket, head) => {
    const server = pong ? wss : wssNoPong;
    server.handleUpgrade(req, socket, head, (ws) => onStream(ws));
  });
  await new Promise<void>((done) => api.listen(0, '127.0.0.1', done));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise((done) => api.close(done));
});

afterEach(() => {
  requests = [];
  route = () => false;
  onStream = () => undefined;
  pong = true;
  for (const ws of [...wss.clients, ...wssNoPong.clients]) ws.terminate();
  vi.restoreAllMocks();
});

const started = (id: string) => ({ type: 'execution:started', executionId: id });
const nodeDone = (name: string) => ({ type: 'node:completed', nodeId: name, nodeName: name, status: 'passed', duration: 5 });
const finalStatus = (id: string) => ({
  executionId: id,
  status: 'completed',
  result: 'success',
  totalTests: 40,
  passed: 40,
  failed: 0,
  skipped: 1,
  transactions: 2,
  duration: 40_000,
  results: [],
});

function quiet(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void lines.push(args.join(' ')));
  return lines;
}

// ---------------------------------------------------------------- stream loss (C-5, C-6)

describe('watchExecution: stream loss', () => {
  it('C-5: a dropped stream is followed by polling and gives the run result', async () => {
    const lines = quiet();
    onStream = (ws) => {
      ws.send(JSON.stringify(started('exec-c5')));
      ws.send(JSON.stringify(nodeDone('d')));
      setTimeout(() => ws.terminate(), 50);
    };
    let polls = 0;
    route = (req, res) => {
      if (req.path !== '/api/v1/executions/exec-c5') return false;
      polls++;
      json(res, 200, polls < 3 ? { executionId: 'exec-c5', status: 'running' } : finalStatus('exec-c5'));
    };
    const result = await watchExecution(apiUrl, 'exec-c5', false, FAST);
    expect(result).toMatchObject({ status: 'success', totalTests: 40, passed: 40, skipped: 1, transactions: 2 });
    expect(polls).toBe(3);
    expect(lines.filter((l) => l.includes('Stream lost; following the run by polling'))).toHaveLength(1);
  });

  it('C-6: a stream that stops answering pings is found and followed by polling', async () => {
    quiet();
    pong = false;
    onStream = (ws) => ws.send(JSON.stringify(started('exec-c6'))); // then silence, no pongs, no close
    route = (req, res) => {
      if (req.path !== '/api/v1/executions/exec-c6') return false;
      json(res, 200, finalStatus('exec-c6'));
    };
    const t0 = Date.now();
    const result = await watchExecution(apiUrl, 'exec-c6', false, FAST);
    expect(result.status).toBe('success');
    // 2 ping intervals find the dead stream; without the ping this never returns
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('gives up with LostContactError, naming the run, when the server stays unreachable', async () => {
    quiet();
    onStream = (ws) => setTimeout(() => ws.terminate(), 20);
    route = (req) => {
      // A status poll that never answers (a stalled connection)
      if (req.path === '/api/v1/executions/exec-gone') return true;
      return false;
    };
    const t0 = Date.now();
    const error = await watchExecution(apiUrl, 'exec-gone', false, FAST).catch((e) => e);
    expect(error).toBeInstanceOf(LostContactError);
    expect(error.message).toBe('Lost contact with the server; run exec-gone may still be running there');
    expect(Date.now() - t0).toBeLessThan(FAST.lostContactMs + 1000);
  });

  it('a 404 while polling (the API lost the run) ends the wait at once', async () => {
    quiet();
    onStream = (ws) => setTimeout(() => ws.terminate(), 20);
    const error = await watchExecution(apiUrl, 'exec-404', false, FAST).catch((e) => e);
    expect(error).not.toBeInstanceOf(LostContactError);
    expect(error.message).toContain('Reading the status of run exec-404 failed');
  });

  it('a normal stream still resolves on execution:completed with transactions', async () => {
    quiet();
    onStream = (ws) => {
      ws.send(JSON.stringify(started('exec-ok')));
      ws.send(
        JSON.stringify({ type: 'execution:completed', status: 'failed', totalTests: 3, passed: 2, failed: 1, skipped: 4, transactions: 1, duration: 9 })
      );
    };
    const result = await watchExecution(apiUrl, 'exec-ok', false, FAST);
    expect(result).toMatchObject({ status: 'failed', totalTests: 3, skipped: 4, transactions: 1 });
    expect(requests.filter((r) => r.path.startsWith('/api/v1/executions/exec-ok'))).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- option checks (D-7)

describe('report options are checked before the run', () => {
  it('parseReportFormats splits commas and rejects unknown formats', () => {
    expect(parseReportFormats(['junit,json', 'html'])).toEqual(['junit', 'json', 'html']);
    expect(parseReportFormats(['json', 'json'])).toEqual(['json']);
    expect(() => parseReportFormats(['json', 'pdf', 'junit'])).toThrow(UsageError);
    expect(() => parseReportFormats(['bogus'])).toThrow('Unknown report format "bogus"; use one of json, junit, html, markdown, csv');
  });

  it('prepareOutputDir creates the directory and refuses a file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'r7-cli-'));
    try {
      await prepareOutputDir(path.join(dir, 'a/b'));
      expect((await fs.stat(path.join(dir, 'a/b'))).isDirectory()).toBe(true);
      await fs.writeFile(path.join(dir, 'afile'), 'x');
      await expect(prepareOutputDir(path.join(dir, 'afile'))).rejects.toThrow(UsageError);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------- counting rule

describe('summary', () => {
  it('prints skipped and transactions outside Total Tests', () => {
    const lines = quiet();
    printSummary({ executionId: 'e', status: 'success', totalTests: 3, passed: 3, failed: 0, skipped: 2, transactions: 1, duration: 5, results: [] });
    const text = lines.join('\n');
    expect(text).toContain('Total Tests: 3');
    expect(text).toMatch(/Skipped: 2 \(not in Total Tests\)/);
    expect(text).toMatch(/Transactions: 1 \(not in Total Tests\)/);
  });

  it('prints no Transactions line when the run has none', () => {
    const lines = quiet();
    printSummary({ executionId: 'e', status: 'success', totalTests: 1, passed: 1, failed: 0, skipped: 0, duration: 5, results: [] });
    expect(lines.join('\n')).not.toContain('Transactions');
  });
});

// ---------------------------------------------------------------- errors (D-14)

function axiosError(status: number, data: unknown): AxiosError {
  const config = { url: 'http://x/api/v1/plans', method: 'post', headers: new AxiosHeaders() };
  return new AxiosError('Request failed', 'ERR_BAD_RESPONSE', config, null, {
    status,
    statusText: '',
    data,
    headers: {},
    config,
  });
}

describe('errorMessage reads the flat error shape', () => {
  it('shows error, message and code', () => {
    const err = axiosError(415, {
      statusCode: 415,
      error: 'Unsupported Media Type',
      message: 'Unsupported Media Type: application/xml',
      code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE',
    });
    expect(errorMessage(err)).toBe('Unsupported Media Type: Unsupported Media Type: application/xml (FST_ERR_CTP_INVALID_MEDIA_TYPE)');
  });

  it('shows the request id of a 500 and validation details', () => {
    expect(
      errorMessage(axiosError(500, { statusCode: 500, error: 'Internal Server Error', message: 'An unexpected error occurred (request req-7)' }))
    ).toBe('Internal Server Error: An unexpected error occurred (request req-7)');
    expect(
      errorMessage(
        axiosError(400, {
          statusCode: 400,
          error: 'Bad Request',
          message: 'Validation failed',
          code: 'VALIDATION_ERROR',
          details: [{ path: ['page'], message: 'Number must be greater than or equal to 1' }],
        })
      )
    ).toBe('Bad Request: Validation failed (VALIDATION_ERROR)\n  page: Number must be greater than or equal to 1');
  });

  it('still reads the older nested shape', () => {
    expect(errorMessage(axiosError(404, { error: { code: 'NOT_FOUND', message: 'Route GET /x not found' } }))).toBe(
      'Route GET /x not found (NOT_FOUND)'
    );
  });
});

// ---------------------------------------------------------------- the CLI process (D-6, D-7, C-7)

interface CliRun {
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  output: () => string;
  waitFor: (text: string) => Promise<void>;
  kill: (signal: NodeJS.Signals) => void;
}

function cli(args: string[]): CliRun {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', ...args], {
    cwd: CLI_DIR,
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', TESTCRAFT_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
    child.on('exit', (code, signal) => done({ code, signal }))
  );
  return {
    exit,
    output: () => out,
    waitFor: async (text) => {
      const t0 = Date.now();
      while (!out.includes(text)) {
        if (Date.now() - t0 > 15_000) throw new Error(`no "${text}" in:\n${out}`);
        await new Promise((d) => setTimeout(d, 25));
      }
    },
    kill: (signal) => child.kill(signal),
  };
}

let planDir: string;
let planFile: string;
beforeAll(async () => {
  planDir = await fs.mkdtemp(path.join(os.tmpdir(), 'r7-cli-plan-'));
  planFile = path.join(planDir, 'plan.conf');
  await fs.writeFile(planFile, 'testcraft { plan { name = "p", nodes = [] } }\n');
});
afterAll(async () => {
  await fs.rm(planDir, { recursive: true, force: true });
});

/** The fake API side of a run: execute answers with exec-cli, cancel answers 202. */
function runRoutes(extra: (req: Request, res: ServerResponse) => boolean | void = () => false) {
  route = (req, res) => {
    if (req.path === '/api/v1/plans/execute') return json(res, 202, { executionId: 'exec-cli', status: 'running' });
    if (req.path === '/api/v1/executions/exec-cli/cancel') return json(res, 202, { executionId: 'exec-cli', status: 'cancelling' });
    return extra(req, res);
  };
}

describe('the run command', () => {
  it('D-7: -f bogus exits 2 before anything is sent', async () => {
    runRoutes();
    const run = cli(['run', planFile, '--api-url', apiUrl, '-f', 'json', 'bogus']);
    const { code } = await run.exit;
    expect(code).toBe(2);
    expect(run.output()).toContain('Unknown report format "bogus"');
    expect(requests).toHaveLength(0);
  }, 20_000);

  it('D-7: an -o that is a file exits 2 before the run is submitted', async () => {
    runRoutes();
    const run = cli(['run', planFile, '--api-url', apiUrl, '-o', planFile]);
    const { code } = await run.exit;
    expect(code).toBe(2);
    expect(run.output()).toContain(`Cannot write reports to ${planFile}`);
    expect(requests.filter((r) => r.path === '/api/v1/plans/execute')).toHaveLength(0);
  }, 20_000);

  it('D-7: the summary is printed before the reports; a report failure of a passed run exits 1', async () => {
    runRoutes((req, res) => {
      if (req.path === '/api/v1/executions/exec-cli/report') return json(res, 500, { statusCode: 500, error: 'Internal Server Error', message: 'An unexpected error occurred (request r1)' });
      return false;
    });
    onStream = (ws) =>
      ws.send(JSON.stringify({ type: 'execution:completed', status: 'success', totalTests: 1, passed: 1, failed: 0, skipped: 0, duration: 3 }));
    const run = cli(['run', planFile, '--api-url', apiUrl, '-o', path.join(planDir, 'out'), '-f', 'junit']);
    const { code } = await run.exit;
    const out = run.output();
    expect(code).toBe(1);
    expect(out).toContain('Status: SUCCESS');
    expect(out.indexOf('Execution Summary')).toBeLessThan(out.indexOf('Could not write reports'));
    expect(out).toContain('Could not write reports: Internal Server Error: An unexpected error occurred (request r1)');
    expect(out).not.toContain('Execution failed');
  }, 20_000);

  it('D-6: SIGTERM cancels the run on the server and exits 143', async () => {
    runRoutes();
    onStream = () => undefined; // a long run: the stream stays open
    const run = cli(['run', planFile, '--api-url', apiUrl, '--ci', '-o', path.join(planDir, 'out-term')]);
    await run.waitFor('Execution started: exec-cli');
    run.kill('SIGTERM');
    const { code, signal } = await run.exit;
    expect({ code, signal }).toEqual({ code: 143, signal: null });
    const cancels = requests.filter((r) => r.path === '/api/v1/executions/exec-cli/cancel');
    expect(cancels.map((r) => JSON.parse(r.body))).toEqual([{}]);
    expect(run.output()).toContain('Cancelling run exec-cli');
  }, 20_000);

  it('C-7: Ctrl-C cancels and keeps following; a second Ctrl-C sends force and exits 130', async () => {
    runRoutes();
    onStream = () => undefined;
    const run = cli(['run', planFile, '--api-url', apiUrl, '-o', path.join(planDir, 'out-int')]);
    await run.waitFor('Execution started: exec-cli');
    run.kill('SIGINT');
    await run.waitFor('Cancelling run exec-cli');
    // The first cancel is answered and the CLI still waits for the run (its teardown)
    const t0 = Date.now();
    while (requests.filter((r) => r.path.endsWith('/cancel')).length < 1 && Date.now() - t0 < 5000) {
      await new Promise((d) => setTimeout(d, 25));
    }
    await new Promise((d) => setTimeout(d, 200));
    run.kill('SIGINT');
    const { code } = await run.exit;
    expect(code).toBe(130);
    const cancels = requests.filter((r) => r.path === '/api/v1/executions/exec-cli/cancel');
    expect(cancels.map((r) => JSON.parse(r.body))).toEqual([{}, { force: true }]);
  }, 20_000);
});
