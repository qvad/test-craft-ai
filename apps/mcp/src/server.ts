/**
 * TestCraft MCP server: tools and resources over the TestCraft REST API.
 * It does not run tests itself; every action is a REST call.
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  ClientRequestSchema,
  ErrorCode,
  McpError,
  type CallToolResult,
  type JSONRPCMessage,
  type MessageExtraInfo,
  type RequestId,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { ApiClient, type ApiResult } from './api-client.js';
import { ENDPOINTS, REPORT_FORMATS } from './endpoints.js';

export const SERVER_NAME = 'testcraft';
export const SERVER_VERSION = '1.0.0';

export interface ServerOptions {
  apiUrl: string;
  apiKey?: string;
  /** Delay between status polls in run_plan when wait is true. Default 1000 ms. */
  pollIntervalMs?: number;
  /** Per-request HTTP timeout. Default 60000 ms. */
  requestTimeoutMs?: number;
  /**
   * Aborted when the MCP connection ends (stdin EOF). run_plan then stops polling.
   * The API run is not cancelled: only a cancel of the request itself does that.
   */
  shutdownSignal?: AbortSignal;
}

interface PlanRunStatus {
  executionId: string;
  planName?: string;
  planVersion?: number;
  environment?: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | string;
  result?: 'success' | 'failed' | 'error' | 'cancelled';
  reason?: string;
  error?: string;
  warnings?: string[];
  totalTests?: number;
  passed?: number;
  failed?: number;
  skipped?: number;
  /** Transaction-controller parents (not in totalTests), when the plan has any. */
  transactions?: number;
  duration?: number;
  results?: Array<{
    nodeId: string;
    nodeName: string;
    nodeType: string;
    status: string;
    duration?: number;
    error?: string;
    assertions?: Array<{ name: string; passed: boolean; message?: string }>;
  }>;
}

interface SessionRun {
  executionId: string;
  planName?: string;
  source: string;
  startedAt: string;
}

const MAX_SESSION_RUNS = 50;
/** At most this many groups of failed steps in a summary. */
const MAX_FAILED_STEP_GROUPS = 20;
/** run_plan returns after this many seconds by default: below the 60 s request timeout of common MCP clients. */
const DEFAULT_WAIT_SEC = 50;
const DEFAULT_MAX_CHARS = 100_000;
const DEFAULT_RUN_LIMIT = 20;
/** JSON-RPC code for "resource not found" (MCP spec). SDK 1.32 ErrorCode has no name for it. */
const RESOURCE_NOT_FOUND = -32002;

/** Status and result vocabulary, repeated in every tool description that returns them. */
const STATUS_TEXT =
  'status is the run lifecycle: running, completed (ran to the end, whatever the test outcome), failed (the run itself stopped with an error, so tests may not have run) or cancelled. ' +
  'result is the verdict: success, failed (a step failed or no step passed), error or cancelled. ' +
  'To find runs with failing tests, filter result=failed. reason explains any result other than success. ' +
  'totalTests counts samples: skipped steps and transaction-controller parents are not in it; skipped and transactions (when the plan has transaction controllers) are given separately.';

/**
 * The largest MCP message the stdio transport reads (the SDK default, set explicitly in index.ts).
 * A longer message closes the connection. It is not raised: the API accepts at most 1 MB per
 * request anyway, and the SDK ReadBuffer copies the whole buffer on every chunk, so the cost grows
 * with the square of the size (measured: 10 MB 0.3 s, 32 MB 2.6 s, 64 MB 11 s).
 */
export const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;

/**
 * The API accepts request bodies up to 1 MB (HTTP 413 above that). One MCP message over 10 MB
 * closes the stdio connection, so a large file must not be sent inline.
 */
const LARGE_PLAN_TEXT = 'Pass large plans with filePath, never inline: an MCP message over 10 MB closes the connection. The API accepts at most 1 MB per request.';

/** Request methods this server answers. Others get the SDK reply (-32601 Method not found). */
const SERVED_METHODS = new Set([
  'initialize',
  'ping',
  'tools/list',
  'tools/call',
  'resources/list',
  'resources/templates/list',
  'resources/read',
]);
/** List methods: this server returns every item in one page and never issues a cursor. */
const LIST_METHODS = new Set(['tools/list', 'resources/list', 'resources/templates/list']);
/** The SDK schema of each client request method. */
const REQUEST_SCHEMAS = new Map(ClientRequestSchema.options.map((schema) => [schema.shape.method.value as string, schema]));

/**
 * An McpError whose message is the plain text. McpError puts "MCP error <code>: " in front of
 * the message, the SDK sends that message, and the client SDK adds the prefix a second time.
 */
export function protocolError(code: number, message: string): McpError {
  const error = new McpError(code, message);
  error.message = message;
  return error;
}

/** "params.protocolVersion: Invalid input; ..." for a zod error. */
function issuesText(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  return error.issues
    .map((issue) => `${issue.path.length ? issue.path.map(String).join('.') : 'request'}: ${issue.message}`)
    .join('; ');
}

function isZodError(error: unknown): boolean {
  return error instanceof Error && Array.isArray((error as { issues?: unknown }).issues);
}

/**
 * Wraps the transport to give the JSON-RPC errors that SDK 1.32 McpServer does not give:
 * - an unknown tool is -32602, not a tool result with isError (McpServer catches its own McpError);
 * - request params that fail the SDK schema (for example initialize without protocolVersion) are
 *   -32602 with one line per problem, not -32603 with a raw zod dump;
 * - a cursor on a list method is -32602 (this server issues no cursors);
 * - a frame that is not JSON is -32700 and a frame that is not a JSON-RPC 2.0 message is -32600
 *   (the SDK only calls onerror and sends nothing). These replies have no id: the id is unknown.
 * - error messages that start with "MCP error <code>: " lose that prefix, which the client adds again.
 */
class GuardedTransport implements Transport {
  onclose?: Transport['onclose'];
  onerror?: Transport['onerror'];
  onmessage?: Transport['onmessage'];
  setProtocolVersion?: Transport['setProtocolVersion'];

  constructor(
    private readonly inner: Transport,
    private readonly toolNames: ReadonlySet<string>,
  ) {
    inner.onclose = () => this.onclose?.();
    inner.onerror = (error) => {
      const reply = this.replyToBadFrame(error);
      // A zod error message is a multi-line JSON dump: pass on the one-line reply text instead.
      this.onerror?.(reply && isZodError(error) ? new Error(reply) : error);
    };
    inner.onmessage = (message: JSONRPCMessage, extra?: MessageExtraInfo) => {
      const reply = this.check(message);
      if (reply) {
        this.inner.send(reply).catch((err: unknown) => this.onerror?.(err instanceof Error ? err : new Error(String(err))));
        return;
      }
      this.onmessage?.(message, extra);
    };
    if (inner.setProtocolVersion) {
      this.setProtocolVersion = (version: string) => inner.setProtocolVersion?.(version);
    }
  }

  get sessionId(): string | undefined {
    return this.inner.sessionId;
  }

  start(): Promise<void> {
    return this.inner.start();
  }

  close(): Promise<void> {
    return this.inner.close();
  }

  send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    if ('error' in message) {
      const prefix = `MCP error ${message.error.code}: `;
      if (message.error.message.startsWith(prefix)) {
        message = { ...message, error: { ...message.error, message: message.error.message.slice(prefix.length) } };
      }
    }
    return this.inner.send(message, options);
  }

  /** The error reply for a request this server must refuse before the SDK sees it, else undefined. */
  private check(message: JSONRPCMessage): JSONRPCMessage | undefined {
    if (!('method' in message) || !('id' in message)) return undefined; // notifications and responses
    const { id, method } = message;
    const schema = REQUEST_SCHEMAS.get(method);
    if (!schema || !SERVED_METHODS.has(method)) return undefined;
    const parsed = schema.safeParse({ method, params: message.params });
    if (!parsed.success) {
      return errorReply(id, ErrorCode.InvalidParams, `Invalid params for ${method}: ${issuesText(parsed.error)}`);
    }
    const params = (message.params ?? {}) as { name?: unknown; cursor?: unknown };
    if (method === 'tools/call' && !this.toolNames.has(String(params.name))) {
      return errorReply(id, ErrorCode.InvalidParams, `Unknown tool: ${String(params.name)}. Call tools/list for the tool names.`);
    }
    if (LIST_METHODS.has(method) && params.cursor !== undefined) {
      return errorReply(id, ErrorCode.InvalidParams, `Invalid cursor for ${method}: this server returns every item in one page and issues no cursors.`);
    }
    return undefined;
  }

  /**
   * Answer a frame the transport could not read: -32700 for bad JSON, -32600 for a bad message.
   * Returns the reply text, or undefined for other errors (no reply).
   */
  private replyToBadFrame(error: Error): string | undefined {
    let code: number;
    let message: string;
    if (error instanceof SyntaxError) {
      code = ErrorCode.ParseError;
      message = `Parse error: ${error.message}`;
    } else if (isZodError(error)) {
      code = ErrorCode.InvalidRequest;
      message =
        'Invalid Request: the frame is not one JSON-RPC 2.0 request, notification or response (batches are not supported, id must be a string or a number).';
    } else {
      return undefined;
    }
    this.inner.send(errorReply(undefined, code, message)).catch(() => undefined);
    return message;
  }
}

function errorReply(id: RequestId | undefined, code: number, message: string): JSONRPCMessage {
  return { jsonrpc: '2.0', ...(id !== undefined ? { id } : {}), error: { code, message } };
}

function text(data: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data) }],
  };
}

/** The text of `data`, cut at maxChars with a second text item that says so. */
function cappedText(data: unknown, maxChars: number, hint: string): CallToolResult {
  const full = typeof data === 'string' ? data : JSON.stringify(data);
  if (full.length <= maxChars) return text(full);
  return {
    content: [
      { type: 'text', text: full.slice(0, maxChars) },
      { type: 'text', text: `Truncated: the output is ${full.length} characters; showing the first ${maxChars}. ${hint}` },
    ],
  };
}

function fail(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/** What to do about an API failure, for the codes an agent can fix itself. */
function apiHint(result: Extract<ApiResult, { ok: false }>): string {
  if (result.status === 401) {
    return ' Set TESTCRAFT_API_KEY to a valid API key (create one with POST /api/v1/auth/api-keys).';
  }
  if (result.status === 403) {
    const scope = /Required scope: ([\w-]+)/.exec(result.message)?.[1];
    if (scope) return ` The key in TESTCRAFT_API_KEY lacks the "${scope}" scope; use a key that has it.`;
  }
  return '';
}

function failApi(result: Extract<ApiResult, { ok: false }>): CallToolResult {
  return fail(result.message + apiHint(result));
}

/** Resolves after ms, or at once when any signal aborts. */
function sleep(ms: number, signals: Array<AbortSignal | undefined>): Promise<void> {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  return new Promise((done) => {
    if (active.some((signal) => signal.aborted)) return done();
    const finish = () => {
      clearTimeout(timer);
      for (const signal of active) signal.removeEventListener('abort', finish);
      done();
    };
    const timer = setTimeout(finish, ms);
    for (const signal of active) signal.addEventListener('abort', finish, { once: true });
  });
}

/**
 * Key for an uploaded CSV file: the path as the user gave it, with \ written as /.
 * It is not made absolute, so it can match the filename written in the plan.
 */
export function csvFileKey(path: string): string {
  return path.replace(/\\/g, '/');
}

export function createServer(options: ServerOptions): McpServer {
  const api = new ApiClient({
    baseUrl: options.apiUrl,
    apiKey: options.apiKey,
    timeoutMs: options.requestTimeoutMs,
  });
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const shutdownSignal = options.shutdownSignal;
  const sessionRuns: SessionRun[] = [];

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        'Tools for the TestCraft AI test platform. Typical flow: list_plans or import_hocon/import_jmx, ' +
        'validate_plan, run_plan (waits for the result by default), then get_run_report for details.',
    },
  );

  // The names of the registered tools, for the unknown-tool check in GuardedTransport.
  const toolNames = new Set<string>();
  const registerTool = server.registerTool.bind(server) as (...args: unknown[]) => ReturnType<McpServer['registerTool']>;
  server.registerTool = ((name: string, ...rest: unknown[]) => {
    toolNames.add(name);
    return registerTool(name, ...rest);
  }) as McpServer['registerTool'];
  // Every connection goes through GuardedTransport.
  const connect = server.connect.bind(server);
  server.connect = (transport: Transport) => connect(new GuardedTransport(transport, toolNames));

  /** Read HOCON from inline text, a local file, or a stored plan. */
  async function resolveHocon(input: {
    hoconContent?: string;
    filePath?: string;
    planId?: string;
  }): Promise<{ ok: true; hocon: string; source: string } | { ok: false; error: CallToolResult }> {
    const given = [input.hoconContent, input.filePath, input.planId].filter((v) => v !== undefined && v !== '');
    if (given.length !== 1) {
      return { ok: false, error: fail('Give exactly one of hoconContent, filePath or planId.') };
    }
    if (input.hoconContent) {
      return { ok: true, hocon: input.hoconContent, source: 'inline' };
    }
    if (input.filePath) {
      const file = await readLocalFile(input.filePath);
      return file.ok ? { ok: true, hocon: file.content, source: `file:${file.path}` } : file;
    }
    const exported = await api.get<{ hoconContent?: string }>(ENDPOINTS.planExport(input.planId!));
    if (!exported.ok) {
      return { ok: false, error: failApi(exported) };
    }
    if (typeof exported.data?.hoconContent !== 'string') {
      return { ok: false, error: fail(`Plan ${input.planId} export has no hoconContent.`) };
    }
    return { ok: true, hocon: exported.data.hoconContent, source: `plan:${input.planId}` };
  }

  async function readLocalFile(
    filePath: string,
  ): Promise<{ ok: true; content: string; path: string } | { ok: false; error: CallToolResult }> {
    const path = resolve(filePath);
    try {
      return { ok: true, content: await readFile(path, 'utf8'), path };
    } catch (err) {
      return { ok: false, error: fail(`Cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`) };
    }
  }

  /**
   * Totals plus the failed steps, grouped by node name and error: a run with 500 failures
   * of one request gives one group with count 500. At most MAX_FAILED_STEP_GROUPS groups.
   */
  function summarize(status: PlanRunStatus) {
    const groups = new Map<
      string,
      {
        nodeName: string;
        nodeType: string;
        error?: string;
        failedAssertions: Array<{ name: string; message?: string }>;
        count: number;
        firstNodeId: string;
      }
    >();
    for (const step of status.results ?? []) {
      if (step.status !== 'failed') continue;
      const key = JSON.stringify([step.nodeName, step.error ?? null]);
      const group = groups.get(key);
      if (group) {
        group.count++;
        continue;
      }
      groups.set(key, {
        nodeName: step.nodeName,
        nodeType: step.nodeType,
        error: step.error,
        failedAssertions: (step.assertions ?? [])
          .filter((assertion) => !assertion.passed)
          .map((assertion) => ({ name: assertion.name, message: assertion.message })),
        count: 1,
        firstNodeId: step.nodeId,
      });
    }
    const failedSteps = [...groups.values()];
    return {
      executionId: status.executionId,
      planName: status.planName,
      ...(status.planVersion !== undefined ? { planVersion: status.planVersion } : {}),
      environment: status.environment,
      status: status.status,
      result: status.result,
      ...(status.reason ? { reason: status.reason } : {}),
      error: status.error,
      ...(status.warnings?.length ? { warnings: status.warnings } : {}),
      totalTests: status.totalTests,
      passed: status.passed,
      failed: status.failed,
      skipped: status.skipped,
      ...(status.transactions !== undefined ? { transactions: status.transactions } : {}),
      durationMs: status.duration,
      failedSteps: failedSteps.slice(0, MAX_FAILED_STEP_GROUPS),
      ...(failedSteps.length > MAX_FAILED_STEP_GROUPS
        ? { failedStepGroupsOmitted: failedSteps.length - MAX_FAILED_STEP_GROUPS }
        : {}),
    };
  }

  // ---------------------------------------------------------------- tools
  // Every input schema is strict: an unknown or misspelled argument is an error, not dropped.

  server.registerTool(
    'testcraft_health',
    {
      title: 'TestCraft health',
      description:
        'Check that the TestCraft API is reachable and that TESTCRAFT_API_KEY works. Returns auth.status: ok, missing (no key and the API needs one), invalid (the API refused the key) or error; any status other than ok is an error result, because the other tools would then fail. detailed=true also reports database and Kubernetes runner status.',
      inputSchema: z
        .object({ detailed: z.boolean().optional().describe('Call /health/detailed instead of /health') })
        .strict(),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ detailed }) => {
      const result = await api.get(detailed ? ENDPOINTS.healthDetailed : ENDPOINTS.health);
      if (!result.ok) return failApi(result);
      const me = await api.get<{ email?: string; scopes?: string[]; authMethod?: string }>(ENDPOINTS.authMe);
      let auth: { status: 'ok' | 'missing' | 'invalid' | 'error'; user?: string; scopes?: string[]; authMethod?: string; message?: string };
      if (me.ok) {
        auth = { status: 'ok', user: me.data?.email, scopes: me.data?.scopes, authMethod: me.data?.authMethod };
      } else if (me.status === 401) {
        auth = { status: options.apiKey ? 'invalid' : 'missing', message: me.message };
      } else {
        auth = { status: 'error', message: me.message };
      }
      const body = { apiUrl: api.baseUrl, ...(result.data as object), auth };
      if (auth.status === 'ok') return text(body);
      return {
        ...text({
          ...body,
          problem:
            auth.status === 'error'
              ? 'The API is reachable, but checking the API key failed; other tools may fail too'
              : 'The API is reachable, but every other tool will fail with HTTP 401: set TESTCRAFT_API_KEY to a valid API key',
        }),
        isError: true,
      };
    },
  );

  server.registerTool(
    'list_plans',
    {
      title: 'List test plans',
      description: 'List stored test plans (id, name, version, tags, timestamps) with paging and optional search or tag filter.',
      inputSchema: z
        .object({
          search: z.string().optional().describe('Text to search in plan names and descriptions'),
          tags: z.array(z.string()).optional().describe('Only plans with these tags'),
          page: z.number().int().min(1).optional().describe('Page number, default 1'),
          limit: z.number().int().min(1).max(200).optional().describe('Items per page, default 20'),
        })
        .strict(),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ search, tags, page, limit }) => {
      const result = await api.get(ENDPOINTS.plans, {
        search,
        tags: tags?.length ? tags.join(',') : undefined,
        page,
        limit,
      });
      return result.ok ? text(result.data) : failApi(result);
    },
  );

  server.registerTool(
    'get_plan',
    {
      title: 'Get test plan',
      description: 'Get one stored test plan with its settings and nodes. includeHocon=true adds the HOCON source text.',
      inputSchema: z
        .object({
          id: z.string().min(1).describe('Plan id'),
          includeHocon: z.boolean().optional().describe('Also return the HOCON text from /plans/:id/export'),
        })
        .strict(),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ id, includeHocon }) => {
      const result = await api.get<Record<string, unknown>>(ENDPOINTS.plan(id));
      if (!result.ok) return failApi(result);
      if (!includeHocon) return text(result.data);
      const exported = await api.get<{ hoconContent?: string }>(ENDPOINTS.planExport(id));
      if (!exported.ok) return failApi(exported);
      return text({ ...result.data, hoconContent: exported.data.hoconContent });
    },
  );

  server.registerTool(
    'import_hocon',
    {
      title: 'Import HOCON plan',
      description:
        `Store a HOCON test plan as a new plan. Give hoconContent or filePath (a local file path). name and tags replace the values in the file. ${LARGE_PLAN_TEXT}`,
      inputSchema: z
        .object({
          hoconContent: z.string().optional().describe('HOCON plan text'),
          filePath: z.string().optional().describe('Path to a local .conf/.hocon file'),
          name: z.string().optional().describe('Plan name to set instead of the name in the file'),
          tags: z.array(z.string()).optional().describe('Tags to set on the plan'),
        })
        .strict(),
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    async ({ hoconContent, filePath, name, tags }) => {
      const source = await resolveHocon({ hoconContent, filePath });
      if (!source.ok) return source.error;
      const imported = await api.post<Record<string, unknown> & { id: string; name?: string }>(ENDPOINTS.planImport, {
        hoconContent: source.hocon,
        nameOverride: name,
        tags,
      });
      return imported.ok ? text(imported.data) : failApi(imported);
    },
  );

  server.registerTool(
    'import_jmx',
    {
      title: 'Import JMeter plan',
      description:
        'Convert a JMeter .jmx plan to TestCraft HOCON. Give jmxContent or filePath. csvFiles are local CSV files used by CSV Data Set Config elements; their content is embedded in the plan. ' +
        'Each file is matched to a data set by the path as you give it (use the path written in the JMX filename), then by path suffix, then by a unique file name; two data sets with the same file name need paths that tell them apart. ' +
        `save=true (default) also stores the plan. Returns hoconContent, a plan summary, warnings and the id when saved. ${LARGE_PLAN_TEXT}`,
      inputSchema: z
        .object({
          jmxContent: z.string().optional().describe('JMX (XML) text'),
          filePath: z.string().optional().describe('Path to a local .jmx file'),
          csvFiles: z
            .array(z.string())
            .optional()
            .describe('Paths to local CSV files the plan reads, written as in the JMX filename (for example data/a/users.csv)'),
          name: z.string().optional().describe('Plan name'),
          save: z.boolean().optional().describe('Store the converted plan, default true'),
        })
        .strict(),
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    async ({ jmxContent, filePath, csvFiles, name, save }) => {
      if ((jmxContent ? 1 : 0) + (filePath ? 1 : 0) !== 1) {
        return fail('Give exactly one of jmxContent or filePath.');
      }
      let content = jmxContent;
      if (filePath) {
        const file = await readLocalFile(filePath);
        if (!file.ok) return file.error;
        content = file.content;
      }
      const files: Record<string, string> = {};
      for (const csvPath of csvFiles ?? []) {
        const key = csvFileKey(csvPath);
        if (key in files) return fail(`csvFiles lists ${key} twice.`);
        const file = await readLocalFile(csvPath);
        if (!file.ok) return file.error;
        files[key] = file.content;
      }
      const result = await api.post(ENDPOINTS.planImportJmx, { jmxContent: content, name, save: save ?? true, files });
      return result.ok ? text(result.data) : failApi(result);
    },
  );

  server.registerTool(
    'validate_plan',
    {
      title: 'Validate plan',
      description:
        'Validate a HOCON plan without running it. Give hoconContent, filePath or planId. Returns valid, errors, warnings and an execution preview (nodes; variables that are used but neither defined by the plan or its nodes nor provided). ' +
        `Warnings name problems that make a run fail or behave differently, including nodes the current API key may not run. ${LARGE_PLAN_TEXT}`,
      inputSchema: z
        .object({
          hoconContent: z.string().optional().describe('HOCON plan text'),
          filePath: z.string().optional().describe('Path to a local HOCON file'),
          planId: z.string().optional().describe('Id of a stored plan'),
          environment: z.string().optional().describe('Environment name for the preview'),
          variables: z.record(z.string(), z.string()).optional().describe('Variables to check against the plan'),
        })
        .strict(),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ hoconContent, filePath, planId, environment, variables }) => {
      const source = await resolveHocon({ hoconContent, filePath, planId });
      if (!source.ok) return source.error;
      const result = await api.post(ENDPOINTS.planValidate, { hoconContent: source.hocon, environment, variables });
      if (result.ok) return text(result.data);
      // A parse failure comes back as HTTP 400 with { valid: false, errors }: that is a validation result.
      const body = result.data as { valid?: boolean } | undefined;
      if (result.status === 400 && body && typeof body === 'object' && body.valid === false) {
        return text(body);
      }
      return failApi(result);
    },
  );

  server.registerTool(
    'run_plan',
    {
      title: 'Run plan',
      description:
        'Run a test plan on the TestCraft API. Give planId, hoconContent or filePath. ' +
        `With wait=true (default) it polls the run status until the run ends or timeoutSec (default ${DEFAULT_WAIT_SEC}) passes, then returns the executionId, totals and the failed steps grouped by node and error. ` +
        'If the run is still going, the result has timedOut: true: follow it with get_run_status; calling run_plan again starts a second run. ' +
        'With wait=false it returns the executionId at once. Cancelling this request cancels the run. ' +
        `${STATUS_TEXT} The result is an error (isError) only when result is error: the plan could not run as written. Failed tests are a normal result. ${LARGE_PLAN_TEXT}`,
      inputSchema: z
        .object({
          planId: z.string().optional().describe('Id of a stored plan'),
          hoconContent: z.string().optional().describe('HOCON plan text'),
          filePath: z.string().optional().describe('Path to a local HOCON file'),
          environment: z.string().optional().describe('Environment name'),
          variables: z.record(z.string(), z.string()).optional().describe('Variable values that replace plan values'),
          wait: z.boolean().optional().describe('Wait for the run to end, default true'),
          timeoutSec: z
            .number()
            .int()
            .min(1)
            .max(86_400)
            .optional()
            .describe(`Max wait in seconds, default ${DEFAULT_WAIT_SEC}. Raise it only if your client allows requests that long.`),
        })
        .strict(),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ planId, hoconContent, filePath, environment, variables, wait, timeoutSec }, extra) => {
      const source = await resolveHocon({ hoconContent, filePath, planId });
      if (!source.ok) return source.error;

      const started = await api.post<{ executionId: string; planName?: string } & Record<string, unknown>>(
        ENDPOINTS.planExecute,
        planId ? { planId, environment, variables } : { hoconContent: source.hocon, environment, variables },
      );
      if (!started.ok) return failApi(started);
      const { executionId } = started.data;

      sessionRuns.unshift({
        executionId,
        planName: started.data.planName,
        source: source.source,
        startedAt: new Date().toISOString(),
      });
      sessionRuns.length = Math.min(sessionRuns.length, MAX_SESSION_RUNS);

      if (wait === false) return text(started.data);

      const waitSec = timeoutSec ?? DEFAULT_WAIT_SEC;
      const deadline = Date.now() + waitSec * 1000;
      const progressToken = extra?._meta?.progressToken;
      let polls = 0;
      let last: PlanRunStatus | undefined;
      for (;;) {
        // Checked first: when the connection closes, the SDK also aborts every request signal.
        if (shutdownSignal?.aborted) {
          // The connection ended: stop polling and leave the run on the API.
          return fail(`The MCP connection closed; run ${executionId} keeps running on the API.`);
        }
        if (extra?.signal.aborted) {
          // The client cancelled this request: cancel the run it started (a 409 means it has
          // ended already). The SDK drops the response.
          await api.post(ENDPOINTS.runCancel(executionId), {});
          return fail(`Request cancelled; run ${executionId} was cancelled.`);
        }
        const status = await api.get<PlanRunStatus>(ENDPOINTS.runStatus(executionId));
        if (!status.ok) {
          return fail(`Run ${executionId} started, but reading its status failed: ${status.message}${apiHint(status)}`);
        }
        last = status.data;
        if (last.status !== 'running') {
          const summary = summarize(last);
          return last.result === 'error' ? { ...text(summary), isError: true } : text(summary);
        }
        if (progressToken !== undefined) {
          // progress counts the polls, so it grows with every notification as the spec requires;
          // the message carries the step counts.
          const done = (last.passed ?? 0) + (last.failed ?? 0) + (last.skipped ?? 0);
          await extra
            .sendNotification({
              method: 'notifications/progress',
              params: { progressToken, progress: ++polls, message: `running: ${done} steps done` },
            })
            .catch(() => undefined);
        }
        // Poll until the deadline itself; the last sleep is shortened to end on it
        const now = Date.now();
        if (now >= deadline) {
          return text({
            ...summarize(last),
            timedOut: true,
            note: `Still running after ${waitSec} s. Call get_run_status with this executionId; run_plan again would start a second run`,
          });
        }
        await sleep(Math.min(pollIntervalMs, deadline - now), [extra?.signal, shutdownSignal]);
      }
    },
  );

  server.registerTool(
    'get_run_status',
    {
      title: 'Get run status',
      description:
        `Get the status of a run: status, result, reason, totals and the failed steps grouped by node and error. ${STATUS_TEXT} ` +
        'full=true returns every step instead of the summary; the text is cut at maxChars (default 100000).',
      inputSchema: z
        .object({
          executionId: z.string().min(1).describe('executionId returned by run_plan'),
          full: z.boolean().optional().describe('Return every step instead of the summary'),
          maxChars: z
            .number()
            .int()
            .min(1)
            .max(10_000_000)
            .optional()
            .describe(`Cut the text after this many characters, default ${DEFAULT_MAX_CHARS}`),
        })
        .strict(),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ executionId, full, maxChars }) => {
      const result = await api.get<PlanRunStatus>(ENDPOINTS.runStatus(executionId));
      if (!result.ok) return failApi(result);
      const data = result.data;
      // GET /executions/:id also serves code executions, which have no step results.
      const body = full || !Array.isArray(data?.results) ? data : summarize(data);
      return cappedText(body, maxChars ?? DEFAULT_MAX_CHARS, 'Use full=false for a summary, or raise maxChars.');
    },
  );

  server.registerTool(
    'get_run_report',
    {
      title: 'Get run report',
      description: `Get the report of a finished run as text. format: ${REPORT_FORMATS.join(', ')} (default markdown, the shortest; json and html can be very large). The text is cut at maxChars (default ${DEFAULT_MAX_CHARS}) and a second item then says so. Fails with HTTP 409 while the run is still running.`,
      inputSchema: z
        .object({
          executionId: z.string().min(1).describe('executionId returned by run_plan'),
          format: z.enum(REPORT_FORMATS).optional().describe('Report format, default markdown'),
          maxChars: z
            .number()
            .int()
            .min(1)
            .max(10_000_000)
            .optional()
            .describe(`Cut the report after this many characters, default ${DEFAULT_MAX_CHARS}`),
        })
        .strict(),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ executionId, format, maxChars }) => {
      const result = await api.get(ENDPOINTS.runReport(executionId), { format: format ?? 'markdown' });
      if (!result.ok) return failApi(result);
      return cappedText(result.data, maxChars ?? DEFAULT_MAX_CHARS, 'Use format=markdown or csv, or raise maxChars.');
    },
  );

  server.registerTool(
    'list_runs',
    {
      title: 'List runs',
      description:
        'List recent plan runs on the server, newest first, including running ones (GET /api/v1/plans/executions; kept in memory since the API started). Also returns runsStartedThisSession (runs started by run_plan in this MCP session). ' +
        STATUS_TEXT,
      inputSchema: z
        .object({
          planId: z.string().optional().describe('Only runs of this stored plan'),
          status: z
            .enum(['running', 'completed', 'failed', 'cancelled', 'all'])
            .optional()
            .describe('Lifecycle filter. failed here means the run itself stopped with an error; use result=failed for failing tests'),
          result: z
            .enum(['success', 'failed', 'error', 'cancelled'])
            .optional()
            .describe('Verdict filter. failed = a step failed or no step passed'),
          limit: z
            .number()
            .int()
            .min(1)
            .max(200)
            .optional()
            .describe('Most runs to return, newest first (default 20). totalMatching gives the full count'),
        })
        .strict(),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ planId, status, result: verdict, limit }) => {
      const result = await api.get<{ items: Array<Record<string, unknown>> }>(ENDPOINTS.planRuns);
      if (!result.ok) {
        // Nothing to show without the server: report the failure as a tool error.
        if (sessionRuns.length === 0) return failApi(result);
        // Keep the runs this session started, and say that the server list is missing.
        return text({
          runsStartedThisSession: sessionRuns,
          runs: null,
          serverRunsError: `Could not list server runs, only runs started in this session are shown: ${result.message}${apiHint(result)}`,
        });
      }
      const matching = (result.data.items ?? []).filter(
        (run) =>
          (!planId || run.planId === planId) &&
          (!status || status === 'all' || run.status === status) &&
          (!verdict || run.result === verdict),
      );
      const runs = matching.slice(0, limit ?? DEFAULT_RUN_LIMIT);
      return text({ runsStartedThisSession: sessionRuns, totalMatching: matching.length, runs });
    },
  );

  server.registerTool(
    'cancel_run',
    {
      title: 'Cancel run',
      description:
        'Stop a running plan. In-flight requests, shell commands and docker-run containers are stopped, no new steps start, then teardown thread groups run. ' +
        'Returns status cancelling, or status teardown with a message when the run was already cancelled and its teardown is running: a repeated cancel does not stop the teardown. ' +
        'force=true stops the teardown too (use it only when the teardown hangs: cleanup may then be left undone). Fails with HTTP 409 when the run has ended.',
      inputSchema: z
        .object({
          executionId: z.string().min(1).describe('executionId returned by run_plan'),
          force: z.boolean().optional().describe('Also stop a running teardown, default false'),
        })
        .strict(),
      annotations: { destructiveHint: true },
    },
    async ({ executionId, force }) => {
      const result = await api.post(ENDPOINTS.runCancel(executionId), force ? { force: true } : {});
      return result.ok ? text(result.data) : failApi(result);
    },
  );

  server.registerTool(
    'list_node_types',
    {
      title: 'List node types',
      description: 'List the node types the API can test, grouped by category (samplers, controllers, timers, assertions, ...).',
      inputSchema: z.object({}).strict(),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => {
      const result = await api.get(ENDPOINTS.nodeTypes);
      return result.ok ? text(result.data) : failApi(result);
    },
  );

  server.registerTool(
    'test_node',
    {
      title: 'Test one node',
      description:
        'Run one node configuration on the API (POST /api/v1/test/node) and return its status, output, extracted values and logs. Useful to check a sampler or assertion before adding it to a plan. ' +
        'The result is an error (isError) when status is error, failed or timeout, for example for an unsupported node type.',
      inputSchema: z
        .object({
          nodeType: z.string().min(1).describe('Node type, see list_node_types'),
          config: z.record(z.string(), z.unknown()).describe('Node config'),
          inputs: z.record(z.string(), z.unknown()).optional().describe('Input variables, default {}'),
        })
        .strict(),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    async ({ nodeType, config, inputs }) => {
      const result = await api.post<{ status?: string }>(ENDPOINTS.testNode, { nodeType, config, inputs: inputs ?? {} });
      if (result.ok) {
        const failed = ['error', 'failed', 'timeout'].includes(String(result.data?.status));
        return failed ? { ...text(result.data), isError: true } : text(result.data);
      }
      // A node that throws comes back as HTTP 500 with the full TestNodeResult body.
      if (result.status === 500 && result.data && typeof result.data === 'object') {
        return { ...text(result.data), isError: true };
      }
      return failApi(result);
    },
  );

  // ------------------------------------------------------------ resources

  /** JSON-RPC error for a failed API call: -32002 for 404, else -32603. */
  function resourceError(result: Extract<ApiResult, { ok: false }>, uri: string): McpError {
    if (result.status === 404) return protocolError(RESOURCE_NOT_FOUND, `Resource not found: ${uri}`);
    return protocolError(ErrorCode.InternalError, result.message + apiHint(result));
  }

  server.registerResource(
    'plans',
    'testcraft://plans',
    { title: 'Test plans', description: 'Stored test plans (first 200)', mimeType: 'application/json' },
    async (uri) => {
      const result = await api.get(ENDPOINTS.plans, { page: 1, limit: 200 });
      if (!result.ok) throw resourceError(result, uri.href);
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(result.data) }] };
    },
  );

  server.registerResource(
    'plan',
    new ResourceTemplate('testcraft://plans/{id}', {
      list: async () => {
        const result = await api.get<{ items?: Array<{ id: string; name?: string | null; description?: string | null }> }>(
          ENDPOINTS.plans,
          { page: 1, limit: 200 },
        );
        if (!result.ok) {
          // An empty list would read as "no plans": fail the listing instead.
          console.error(`testcraft-mcp: resources/list failed: ${result.message}`);
          throw protocolError(ErrorCode.InternalError, `Cannot list plans: ${result.message}${apiHint(result)}`);
        }
        return {
          resources: (result.data.items ?? []).map((plan) => ({
            uri: `testcraft://plans/${encodeURIComponent(plan.id)}`,
            // The database sends null for an empty name or description; MCP allows only a string or no field
            name: plan.name ?? plan.id,
            description: plan.description ?? undefined,
            mimeType: 'text/plain',
          })),
        };
      },
    }),
    { title: 'Test plan HOCON', description: 'HOCON source of one stored plan', mimeType: 'text/plain' },
    async (uri, variables) => {
      const id = decodeURIComponent(String(variables.id));
      const result = await api.get<{ hoconContent?: string }>(ENDPOINTS.planExport(id));
      if (!result.ok) throw resourceError(result, uri.href);
      return { contents: [{ uri: uri.href, mimeType: 'text/plain', text: result.data.hoconContent ?? '' }] };
    },
  );

  // McpServer declares listChanged: true, but this server never changes its tools or resources
  // after start and sends no list_changed notification.
  server.server.registerCapabilities({ tools: { listChanged: false }, resources: { listChanged: false } });

  return server;
}
