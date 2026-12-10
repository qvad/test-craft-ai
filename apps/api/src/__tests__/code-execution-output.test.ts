/**
 * Code execution output (POST /api/v1/executions, /sync, /test/:language).
 *
 * - The runner result parser against each runner.sh output format.
 * - K8sClient.execInPod captures stdout/stderr through the real client-node
 *   Exec with a fake websocket, so no cluster is needed.
 * - The orchestrator and the /sync route return the program output.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as querystring from 'node:querystring';
import * as k8s from '@kubernetes/client-node';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  parseRunnerOutput,
  mapRunnerResult,
  RESULT_BEGIN_MARKER,
  RESULT_END_MARKER,
} from '../modules/containers/runner-output.js';
import { k8sClient, exitCodeFromStatus } from '../modules/containers/k8s-client.js';
import { orchestrator } from '../modules/containers/orchestrator.js';
import { ExecTimeoutError, SUPPORTED_LANGUAGES } from '../modules/containers/types.js';
import { executionRoutes } from '../modules/execution/routes.js';

const RUNNERS_DIR = fileURLToPath(new URL('../../../../docker/runners', import.meta.url));

/** The result block exactly as runner.sh prints it (heredoc JSON, 4-space indent). */
function block(json: { status: string; language: string; duration_ms?: number; output: string; exit_code: number; error?: string }): string {
  const lines = [
    '{',
    `    "status": "${json.status}",`,
    `    "language": "${json.language}",`,
    ...(json.error ? [`    "error": "${json.error}",`] : []),
    ...(json.duration_ms !== undefined ? [`    "duration_ms": ${json.duration_ms},`] : []),
    `    "output": ${JSON.stringify(json.output)},`,
    `    "exit_code": ${json.exit_code}`,
    '}',
  ];
  return `${RESULT_BEGIN_MARKER}\n${lines.join('\n')}\n${RESULT_END_MARKER}\n`;
}

// ---------------------------------------------------------------------------
// 1. Runner scripts and the parser
// ---------------------------------------------------------------------------

describe('runner.sh output contract', () => {
  it.each(SUPPORTED_LANGUAGES)('%s prints every result between the markers, last', (lang) => {
    const script = readFileSync(join(RUNNERS_DIR, lang, 'runner.sh'), 'utf8');
    const lines = script.split('\n').map((l) => l.trim());
    const cats = lines.flatMap((l, i) => (l === 'cat "$OUTPUT_FILE"' ? [i] : []));
    expect(cats.length).toBeGreaterThan(0);
    for (const i of cats) {
      expect(lines[i - 1]).toBe(`echo "${RESULT_BEGIN_MARKER}"`);
      expect(lines[i + 1]).toBe(`echo "${RESULT_END_MARKER}"`);
      // Nothing is printed after the result in the same branch.
      for (const l of lines.slice(i + 2)) {
        if (l === 'else') break;
        expect(l).not.toMatch(/^(echo|cat|printf)\b/);
      }
    }
  });
});

/**
 * stdout of each runner, built from the echo lines in its runner.sh. Build
 * tools print to the same stdout (2>&1) before the result.
 */
const RUNNER_STDOUT: Array<{ lang: string; stdout: string; exitCode: number; output: string; log: string; error?: string }> = [
  { lang: 'python', stdout: 'Executing Python code...\n' + block({ status: '0', language: 'python', duration_ms: 0, output: 'Hello from Python!\n', exit_code: 0 }), exitCode: 0, output: 'Hello from Python!\n', log: 'Executing Python code...' },
  { lang: 'javascript', stdout: 'Executing JavaScript code...\n' + block({ status: '0', language: 'javascript', duration_ms: 0, output: 'Hello from JavaScript!\n', exit_code: 0 }), exitCode: 0, output: 'Hello from JavaScript!\n', log: 'Executing JavaScript code...' },
  { lang: 'typescript', stdout: 'Executing TypeScript code with tsx...\n' + block({ status: '0', language: 'typescript', duration_ms: 1000, output: 'Hello from TypeScript!\n', exit_code: 0 }), exitCode: 0, output: 'Hello from TypeScript!\n', log: 'Executing TypeScript code with tsx...' },
  { lang: 'ruby', stdout: 'Executing Ruby code...\n' + block({ status: '0', language: 'ruby', duration_ms: 0, output: 'Hello from Ruby!\n', exit_code: 0 }), exitCode: 0, output: 'Hello from Ruby!\n', log: 'Executing Ruby code...' },
  { lang: 'php', stdout: 'Executing PHP code...\n' + block({ status: '0', language: 'php', duration_ms: 0, output: 'Hello from PHP!\n', exit_code: 0 }), exitCode: 0, output: 'Hello from PHP!\n', log: 'Executing PHP code...' },
  { lang: 'java', stdout: 'Compiling Main.java...\nCompilation successful\nExecuting Main...\n' + block({ status: '0', language: 'java', duration_ms: 1000, output: 'Hello from Java!\n', exit_code: 0 }), exitCode: 0, output: 'Hello from Java!\n', log: 'Compiling Main.java...\nCompilation successful\nExecuting Main...' },
  {
    lang: 'java (compilation failed)',
    stdout: "Compiling Main.java...\n/app/code/Main.java:1: error: ';' expected\n1 error\nCompilation failed\n" + block({ status: 'error', language: 'java', error: 'compilation_failed', output: '\n', exit_code: 1 }),
    exitCode: 1, output: '\n', error: 'compilation_failed',
    log: "Compiling Main.java...\n/app/code/Main.java:1: error: ';' expected\n1 error\nCompilation failed",
  },
  { lang: 'kotlin', stdout: 'Compiling Kotlin code...\nCompilation successful\n' + block({ status: '0', language: 'kotlin', duration_ms: 1000, output: 'Hello from Kotlin!\n', exit_code: 0 }), exitCode: 0, output: 'Hello from Kotlin!\n', log: 'Compiling Kotlin code...\nCompilation successful' },
  {
    lang: 'kotlin (compilation failed)',
    stdout: 'Compiling Kotlin code...\nMain.kt:1:1: error: expecting a top level declaration\nCompilation failed\n' + block({ status: 'error', language: 'kotlin', error: 'compilation_failed', output: 'Compilation failed', exit_code: 1 }),
    exitCode: 1, output: 'Compilation failed', error: 'compilation_failed',
    log: 'Compiling Kotlin code...\nMain.kt:1:1: error: expecting a top level declaration\nCompilation failed',
  },
  { lang: 'csharp', stdout: 'Building C# project...\nBuild successful, executing...\n' + block({ status: '0', language: 'csharp', duration_ms: 3000, output: 'Hello from C#!\n', exit_code: 0 }), exitCode: 0, output: 'Hello from C#!\n', log: 'Building C# project...\nBuild successful, executing...' },
  {
    lang: 'csharp (build failed)',
    stdout: "Building C# project...\n/app/code/project/Program.cs(1,1): error CS1022: Type or namespace definition, or end-of-file expected\n" + block({ status: '1', language: 'csharp', duration_ms: 2000, output: 'Build failed\n', exit_code: 1 }),
    exitCode: 1, output: 'Build failed\n', error: 'Exited with code 1',
    log: "Building C# project...\n/app/code/project/Program.cs(1,1): error CS1022: Type or namespace definition, or end-of-file expected",
  },
  { lang: 'go', stdout: 'Building and executing Go code...\n' + block({ status: '0', language: 'go', duration_ms: 1000, output: 'Hello from Go!\n', exit_code: 0 }), exitCode: 0, output: 'Hello from Go!\n', log: 'Building and executing Go code...' },
  {
    lang: 'rust',
    stdout: 'Building and executing Rust code...\n   Compiling runner v0.1.0 (/app/code)\n    Finished release [optimized] target(s) in 1.20s\n' + block({ status: '0', language: 'rust', duration_ms: 2000, output: 'Hello from Rust!\n', exit_code: 0 }),
    exitCode: 0, output: 'Hello from Rust!\n',
    log: 'Building and executing Rust code...\n   Compiling runner v0.1.0 (/app/code)\n    Finished release [optimized] target(s) in 1.20s',
  },
];

describe('parseRunnerOutput / mapRunnerResult', () => {
  it.each(RUNNER_STDOUT)('$lang', ({ stdout, exitCode, output, log, error }) => {
    const fields = mapRunnerResult({ stdout, stderr: '', exitCode: exitCode === 0 ? 0 : 1 });
    expect(fields.exitCode).toBe(exitCode);
    expect(fields.status).toBe(exitCode === 0 ? 'success' : 'error');
    expect(fields.output).toBe(output);
    expect(fields.log).toBe(log);
    expect(fields.error).toBe(error);
  });

  it('a non-zero program exit code is an error with the code from the JSON', () => {
    const stdout = 'Executing Python code...\n' + block({ status: '3', language: 'python', duration_ms: 0, output: 'boom\npartial\n', exit_code: 3 });
    const fields = mapRunnerResult({ stdout, stderr: '', exitCode: 1 });
    expect(fields).toMatchObject({ status: 'error', exitCode: 3, output: 'boom\npartial\n', error: 'Exited with code 3' });
  });

  it.each([124, 143])('exit code %i (timeout) maps to status timeout', (code) => {
    const stdout = 'Executing Python code...\n' + block({ status: String(code), language: 'python', duration_ms: 1000, output: 'start\n', exit_code: code });
    const fields = mapRunnerResult({ stdout, stderr: '', exitCode: 1 });
    expect(fields.status).toBe('timeout');
    expect(fields.exitCode).toBe(code);
    expect(fields.output).toBe('start\n');
    expect(fields.error).toContain('Timed out');
  });

  it('uses the last result block when build output contains a marker', () => {
    const fake = `${RESULT_BEGIN_MARKER}\n{"exit_code": 7, "output": "fake"}\n${RESULT_END_MARKER}\n`;
    const stdout = 'Compiling...\n' + fake + block({ status: '0', language: 'go', output: 'real\n', exit_code: 0 });
    const parsed = parseRunnerOutput(stdout);
    expect(parsed.result?.exit_code).toBe(0);
    expect(parsed.result?.output).toBe('real\n');
  });

  it('keeps marker-like text inside the program output', () => {
    const programOutput = `line\n${RESULT_BEGIN_MARKER}\n{"exit_code": 9}\n`;
    const stdout = 'Executing Ruby code...\n' + block({ status: '0', language: 'ruby', output: programOutput, exit_code: 0 });
    const fields = mapRunnerResult({ stdout, stderr: '', exitCode: 0 });
    expect(fields.status).toBe('success');
    expect(fields.output).toBe(programOutput);
  });

  it('parses runner images built before the markers (JSON printed last)', () => {
    const stdout = 'Executing Python code...\n{\n    "status": "0",\n    "language": "python",\n    "duration_ms": 0,\n    "output": "hi\\n",\n    "exit_code": 0\n}\n';
    const fields = mapRunnerResult({ stdout, stderr: '', exitCode: 0 });
    expect(fields).toMatchObject({ status: 'success', exitCode: 0, output: 'hi\n', log: 'Executing Python code...' });
  });

  it('without a result JSON, the exec exit code decides and the raw stdout is kept', () => {
    const fields = mapRunnerResult({ stdout: 'Executing Python code...\n', stderr: 'runner.sh: line 30: jq: command not found\n', exitCode: 127 });
    expect(fields.status).toBe('error');
    expect(fields.exitCode).toBe(127);
    expect(fields.output).toBe('Executing Python code...\n');
    expect(fields.error).toBe('runner.sh: line 30: jq: command not found');
  });

  it('exit code 0 without a result JSON is still an error', () => {
    const fields = mapRunnerResult({ stdout: 'hello\n', stderr: '', exitCode: 0 });
    expect(fields.status).toBe('error');
    expect(fields.error).toBe('Runner printed no result JSON');
  });
});

// Run the real runner scripts where the toolchain exists on this machine.
const has = (bin: string) => spawnSync('sh', ['-c', `command -v ${bin}`]).status === 0;
const canRun = has('bash') && has('jq') && has('timeout');

describe.skipIf(!canRun)('real runner.sh output (local toolchain)', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'tc-runner-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function run(lang: string, file: string, code: string, timeout = '10') {
    mkdirSync(join(dir, 'code'));
    writeFileSync(join(dir, 'code', file), code);
    const res = spawnSync('bash', [join(RUNNERS_DIR, lang, 'runner.sh')], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, CODE_DIR: join(dir, 'code'), OUTPUT_DIR: join(dir, 'out'), TIMEOUT: timeout },
    });
    return mapRunnerResult({ stdout: res.stdout, stderr: res.stderr, exitCode: res.status ?? 1 });
  }

  it.skipIf(!has('python'))('python: success with UTF-8 output', () => {
    const fields = run('python', 'main.py', 'print("Hello from Python!")\nprint("h\\u00e9llo \\u2713")\n');
    expect(fields).toMatchObject({ status: 'success', exitCode: 0, output: 'Hello from Python!\nhéllo ✓\n', log: 'Executing Python code...' });
  });

  it.skipIf(!has('python'))('python: exit 3 keeps output and code', () => {
    const fields = run('python', 'main.py', 'import sys\nprint("partial", flush=True)\nsys.exit(3)\n');
    expect(fields).toMatchObject({ status: 'error', exitCode: 3, output: 'partial\n' });
  });

  it.skipIf(!has('python'))('python: TIMEOUT stops the program, status timeout', () => {
    const fields = run('python', 'main.py', 'import time\nprint("start", flush=True)\ntime.sleep(5)\n', '1');
    expect(fields.status).toBe('timeout');
    expect(fields.output).toBe('start\n');
  });

  it('javascript: stdout and stderr in output', () => {
    const fields = run('javascript', 'main.js', 'console.log("Hello from JavaScript!");\nconsole.error("warn line");\n');
    expect(fields.status).toBe('success');
    expect(fields.output).toContain('Hello from JavaScript!\n');
    expect(fields.output).toContain('warn line\n');
    expect(fields.log).toBe('Executing JavaScript code...');
  });
});

// ---------------------------------------------------------------------------
// 2. execInPod through the real client-node Exec with a fake websocket
// ---------------------------------------------------------------------------

class FakeSocket extends EventEmitter {
  stdin: Buffer[] = [];
  closed = false;
  send(frame: Buffer) {
    this.stdin.push(frame.subarray(1)); // byte 0 is the stream number
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    setImmediate(() => this.emit('close'));
  }
}

type Emit = (stream: number, data: Buffer | string) => void;
type Script = (command: string[], socket: FakeSocket, emit: Emit) => void;

const STDOUT = 1;
const STDERR = 2;
const STATUS = 3;
const success = JSON.stringify({ status: 'Success', metadata: {} });
const failure = (code: number) =>
  JSON.stringify({
    status: 'Failure',
    reason: 'NonZeroExitCode',
    message: `command terminated with non-zero exit code: error executing command [/app/runner.sh], exit code ${code}`,
    details: { causes: [{ reason: 'ExitCode', message: String(code) }] },
  });

/** client-node's WebSocketInterface (not exported from the package index). */
type WebSocketInterface = NonNullable<ConstructorParameters<typeof k8s.Exec>[1]>;

/** A WebSocketInterface that runs `script` instead of a pod. */
function fakeWebSocket(script: Script): WebSocketInterface {
  return {
    connect: async (path: string, _text: unknown, binary: ((stream: number, buff: Buffer) => boolean) | null) => {
      const query = querystring.parse(path.split('?')[1]);
      const command = ([] as string[]).concat(query.command as string | string[]);
      const socket = new FakeSocket();
      const emit: Emit = (stream, data) => {
        if (socket.closed) return;
        // Same as WebSocketHandler.connect: a false return closes the socket.
        if (binary && !binary(stream, Buffer.isBuffer(data) ? data : Buffer.from(data))) socket.close();
      };
      setImmediate(() => script(command, socket, emit));
      return socket as unknown as Awaited<ReturnType<WebSocketInterface['connect']>>;
    },
  } as WebSocketInterface;
}

let originalClients: unknown;
function useFakeCluster(script: Script, core: Partial<Record<string, unknown>> = {}) {
  (k8sClient as unknown as { clients: unknown }).clients = {
    kc: new k8s.KubeConfig(),
    coreApi: core,
    exec: new k8s.Exec(new k8s.KubeConfig(), fakeWebSocket(script)),
    log: undefined,
  };
}

beforeAll(() => { originalClients = (k8sClient as unknown as { clients: unknown }).clients; });
afterAll(() => { (k8sClient as unknown as { clients: unknown }).clients = originalClients; });

describe('K8sClient.execInPod', () => {
  it('captures stdout and stderr, joins a UTF-8 character split across frames', async () => {
    const text = 'héllo ✓\n';
    const bytes = Buffer.from(text, 'utf8');
    useFakeCluster((_cmd, _s, emit) => {
      emit(STDOUT, 'Executing...\n');
      emit(STDOUT, bytes.subarray(0, 2)); // "h" + first byte of "é"
      emit(STDOUT, bytes.subarray(2));
      emit(STDERR, 'warn\n');
      emit(STATUS, success);
    });
    const res = await k8sClient.execInPod('pod-1', 'ns', ['/app/runner.sh']);
    expect(res).toEqual({ stdout: 'Executing...\n' + text, stderr: 'warn\n', exitCode: 0 });
  });

  it('reads the exit code from the Failure status', async () => {
    useFakeCluster((_cmd, _s, emit) => {
      emit(STDOUT, 'out\n');
      emit(STATUS, failure(3));
    });
    const res = await k8sClient.execInPod('pod-1', 'ns', ['/app/runner.sh']);
    expect(res.exitCode).toBe(3);
    expect(res.stdout).toBe('out\n');
  });

  it('rejects when the socket closes before a status arrives', async () => {
    useFakeCluster((_cmd, socket, emit) => {
      emit(STDOUT, 'partial');
      socket.close();
    });
    await expect(k8sClient.execInPod('pod-1', 'ns', ['/app/runner.sh'])).rejects.toThrow(/closed before the command reported an exit status/);
  });

  it('rejects with ExecTimeoutError and closes the socket when no status arrives in time', async () => {
    let socket: FakeSocket | undefined;
    useFakeCluster((_cmd, s) => { socket = s; });
    const err = await k8sClient.execInPod('pod-1', 'ns', ['/app/runner.sh'], undefined, { timeoutMs: 50 }).catch((e) => e);
    expect(err).toBeInstanceOf(ExecTimeoutError);
    expect(socket?.closed).toBe(true);
  });

  it('copyToPod sends the code as UTF-8 bytes and checks the written size', async () => {
    const files = new Map<string, Buffer>();
    useFakeCluster((cmd, socket, emit) => {
      const script = cmd[2] ?? '';
      if (script.startsWith('cat > ')) {
        // client-node closes the socket when stdin ends; the file holds what was sent.
        socket.once('close', () => files.set(script.slice(6), Buffer.concat(socket.stdin)));
      } else if (script.startsWith('wc -c < ')) {
        emit(STDOUT, `${files.get(script.slice(8))?.length ?? 0}\n`);
        emit(STATUS, success);
      }
    });
    const code = 'print("héllo ✓")\n';
    await k8sClient.copyToPod('pod-1', 'ns', code, '/app/code/main.py');
    expect(files.get('/app/code/main.py')?.toString('utf8')).toBe(code);
  });

  it('copyToPod fails when the written size does not match', async () => {
    useFakeCluster((cmd, _socket, emit) => {
      if ((cmd[2] ?? '').startsWith('wc -c')) {
        emit(STDOUT, '3\n');
        emit(STATUS, success);
      }
    });
    await expect(k8sClient.copyToPod('pod-1', 'ns', 'print(1)\n', '/app/code/main.py')).rejects.toThrow(/wrote 3 of 9 bytes/);
  });

  it('exitCodeFromStatus defaults to 1 for a Failure without an ExitCode cause', () => {
    expect(exitCodeFromStatus({ status: 'Failure', reason: 'InternalError' })).toBe(1);
    expect(exitCodeFromStatus({ status: 'Success' })).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 3. Orchestrator and routes return the program output
// ---------------------------------------------------------------------------

const readyPod = (name: string) => ({
  metadata: { name },
  status: { phase: 'Running', containerStatuses: [{ name: 'runner', ready: true }] },
});

/** A pod that accepts code via `cat >`, answers `wc -c`, and runs runner.sh with `runnerStdout`. */
function fakeRunnerPod(runnerStdout: string, runnerExit: number, seen: string[][] = []): Script {
  const files = new Map<string, number>();
  return (cmd, socket, emit) => {
    seen.push(cmd);
    const script = cmd[2] ?? '';
    if (script.startsWith('cat > ')) {
      socket.once('close', () => files.set(script.slice(6), Buffer.concat(socket.stdin).length));
    } else if (script.startsWith('wc -c < ')) {
      emit(STDOUT, `${files.get(script.slice(8)) ?? 0}\n`);
      emit(STATUS, success);
    } else if (cmd[0] === '/app/runner.sh') {
      const bytes = Buffer.from(runnerStdout, 'utf8');
      // Several frames, like a real exec stream.
      for (let i = 0; i < bytes.length; i += 16) emit(STDOUT, bytes.subarray(i, i + 16));
      emit(STATUS, runnerExit === 0 ? success : failure(runnerExit));
    }
  };
}

describe('orchestrator', () => {
  const pythonOk = 'Executing Python code...\n' + block({ status: '0', language: 'python', duration_ms: 0, output: 'Hello from Python!\nhéllo ✓\n', exit_code: 0 });
  const pythonFail = 'Executing Python code...\n' + block({ status: '3', language: 'python', duration_ms: 0, output: 'boom\npartial\n', exit_code: 3 });

  it('warm pool: returns the program output, exit code and log', async () => {
    const seen: string[][] = [];
    useFakeCluster(fakeRunnerPod(pythonOk, 0, seen), {
      listNamespacedPod: async () => ({ body: { items: [readyPod('warm-python-1')] } }),
    });
    const result = await orchestrator.executeWithWarmPool({ executionId: 'e1', language: 'python', code: 'print("x")\n', timeout: 10 });
    expect(result).toMatchObject({
      executionId: 'e1',
      status: 'success',
      language: 'python',
      output: 'Hello from Python!\nhéllo ✓\n',
      exitCode: 0,
      log: 'Executing Python code...',
      podName: 'warm-python-1',
    });
    expect(result.error).toBeUndefined();
    expect(result.duration).toBeGreaterThanOrEqual(0);
    expect(seen.map((c) => c[0])).toEqual(['sh', 'sh', '/app/runner.sh']);
  });

  it('warm pool: a failing program is status error with its exit code and output', async () => {
    useFakeCluster(fakeRunnerPod(pythonFail, 1), {
      listNamespacedPod: async () => ({ body: { items: [readyPod('warm-python-1')] } }),
    });
    const result = await orchestrator.executeWithWarmPool({ executionId: 'e2', language: 'python', code: 'x', timeout: 10 });
    expect(result).toMatchObject({ status: 'error', exitCode: 3, output: 'boom\npartial\n', error: 'Exited with code 3' });
  });

  it('cold start: returns the output and deletes the pod', async () => {
    const deleted: string[] = [];
    useFakeCluster(fakeRunnerPod(pythonOk, 0), {
      listNamespacedPod: async () => ({ body: { items: [] } }),
      createNamespacedPod: async (_ns: string, pod: k8s.V1Pod) => ({ body: pod }),
      readNamespacedPod: async (name: string) => ({ body: readyPod(name) }),
      deleteNamespacedPod: async (name: string) => { deleted.push(name); return { body: {} }; },
    });
    const result = await orchestrator.executeWithWarmPool({ executionId: 'e3', language: 'python', code: 'x', timeout: 10 });
    expect(result).toMatchObject({ status: 'success', output: 'Hello from Python!\nhéllo ✓\n', exitCode: 0, podName: 'runner-e3' });
    expect(deleted).toEqual(['runner-e3']);
  });
});

describe('POST /api/v1/executions/sync', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify();
    await app.register(executionRoutes, { prefix: '/api/v1/executions' });
    await app.ready();
  });
  afterAll(async () => { await app.close(); });

  it('responds with the program output', async () => {
    const stdout = 'Executing JavaScript code...\n' + block({ status: '0', language: 'javascript', duration_ms: 0, output: 'Hello from JavaScript!\n', exit_code: 0 });
    useFakeCluster(fakeRunnerPod(stdout, 0), {
      listNamespacedPod: async () => ({ body: { items: [readyPod('warm-js-1')] } }),
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/executions/sync',
      payload: { language: 'javascript', code: 'console.log("Hello from JavaScript!")', timeout: 10 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'success', exitCode: 0, output: 'Hello from JavaScript!\n', language: 'javascript' });
  });
});
