/**
 * Plan runner
 *
 * Runs a test plan the way JMeter runs a .jmx: thread groups start their
 * threads over the ramp-up period, each thread loops over the group's
 * children, and config elements, timers, pre/post-processors and assertions
 * apply to every sampler in their scope (their level and below).
 *
 * Runs are kept in memory (the last MAX_RUNS, and at most MAX_KEPT_STEPS steps over
 * all finished runs). A running run records its events, so a client that connects late
 * receives the full event list; a finished run keeps only its start, log, error and
 * completed events, and its long step outputs compressed.
 *
 * Limits: at most MAX_THREADS threads per run and MAX_STEPS recorded steps;
 * this is a functional test runner, not a load generator.
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { executeNodeTest, evaluateControllerCondition, buildHttpUrl, releaseContainers } from '../testing/executor.js';
import type { NodeResult } from '../testing/executor.js';
import { logger } from '../../common/logger.js';
import { buildExecutionReport, ReportGenerator } from '../reporting/report-generator.js';
import { recordPlanRun, forgetRecordedRun, getExecutionData, MAX_KEPT_RUNS } from '../reporting/routes.js';
import type { AssertionResult, LogEntry, ReportFormat, StepResult } from '../reporting/types.js';
import { resolveString, resolveValue, type FunctionContext } from './jmeter-functions.js';
import { isTrue, THROUGHPUT_STYLES } from '../../common/booleans.js';
import { parseDurationMs } from '../../common/durations.js';

export interface PlanRunEvent {
  type: string;
  [key: string]: unknown;
}

export interface PlanNode {
  id?: string;
  name?: string;
  type?: string;
  enabled?: boolean;
  /** ms, or a duration string ("5s"); ${...} is resolved first. */
  timeout?: number | string;
  retries?: number | string;
  /** Wait between attempts: ms or a duration string. */
  retryDelay?: number | string;
  continueOnError?: boolean;
  config?: Record<string, unknown>;
  children?: PlanNode[];
}

type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled';

interface PlanRun {
  executionId: string;
  planId?: string;
  /** The stored plan version that ran, when the run started from a stored plan. */
  planVersion?: number;
  planName: string;
  environment: string;
  status: RunStatus;
  startTime: Date;
  endTime?: Date;
  events: PlanRunEvent[];
  listeners: Set<(event: PlanRunEvent) => void>;
  steps: StepResult[];
  stepCounter: number;
  error?: string;
  abort: AbortController;
  stopOnError: boolean;
  properties: Record<string, string>;
  /** Shared state of config elements and controllers, keyed by node id. */
  shared: Map<string, unknown>;
  skippedOnce: Set<string>;
  /** Keys of warnings already emitted, so a warning shows once per node per run. */
  warned: Set<string>;
  /** Every enabled jdbc-connection-config in the plan, in tree order. */
  dataSources: PlanNode[];
  /** Validator warnings passed by the execute route; emitted after execution:started. */
  planWarnings: string[];
  /** Steps that failed because the API host ran out of a resource (EMFILE and similar). */
  hostErrors: number;
  /** The first such error code, for the run error text. */
  hostErrorCode?: string;
  /** Raw settings.stopOnError; resolved in execute() once variables and properties are known. */
  stopOnErrorSetting: unknown;
  /**
   * Set just before execution:completed. Safety net: steps and events that arrive later
   * (they should not) are dropped, so the stored result and reports never change.
   */
  finalized?: boolean;
  /** Callers with the admin scope may point DB samplers at the TestCraft database (B-1). */
  allowAppDatabase?: boolean;
  /** 'teardown' while teardown thread groups run after the main phase. */
  phase: 'main' | 'teardown';
  /** A cancel with force: true was received; teardown is stopped (or not started). */
  forceStop?: boolean;
}

interface Cookie {
  name: string;
  value: string;
  /** Empty: a user-defined cookie without a domain, sent to every host. */
  domain: string;
  path: string;
  expires?: number;
  secure?: boolean;
}

interface ThreadState {
  run: PlanRun;
  name: string;
  /** Id of the thread group node (CSV shareMode.group keys by it). */
  group: string;
  num: number;
  vars: Record<string, unknown>;
  cookies: Map<string, Cookie>;
  iteration: number;
  state: Map<string, unknown>;
  lastSampleOk: boolean;
  lastSampleStart: number;
  stopped: boolean;
  onSampleError: string;
  deadline?: number;
  /**
   * Set inside a transaction controller with generateParentSample: steps recorded here are
   * sub-results of the transaction's parent step, not top-level steps.
   */
  collect?: StepResult[];
}

/** Elements that apply to the samplers in their scope. */
interface ScopeElements {
  config: PlanNode[];
  timers: PlanNode[];
  pre: PlanNode[];
  post: PlanNode[];
  assertions: PlanNode[];
  /** Id of the current entry into the nearest enclosing looping controller; once-only controllers reset per entry. */
  loop?: number;
}

interface SampleOutcome {
  status: 'passed' | 'failed';
  duration: number;
  timerTime: number;
  /** When the sampler's timers started (epoch ms); they ran until timerStart + timerTime. */
  timerStart?: number;
  /** The sample of a transaction controller: an enclosing transaction does not count it again. */
  transaction?: boolean;
}

/** One limit for the run lookup here and the reports store, so both describe the same runs. */
const MAX_RUNS = MAX_KEPT_RUNS;
/** Steps one run may record. The validator warns about plans that would reach it. */
export const MAX_STEPS = 10000;
/** Threads of all thread groups of one run. The validator warns about plans over it. */
export const MAX_THREADS = 200;
/** Steps kept over all finished runs; the oldest finished runs are dropped first. */
const MAX_KEPT_STEPS = 100_000;
/** Plan runs that may run at once (POST /plans/execute answers 429 above it). */
export const MAX_CONCURRENT_RUNS = Number(process.env.PLAN_MAX_CONCURRENT_RUNS) || 20;
const MAX_LOOPS_WITHOUT_LIMIT = 1000;
/** Executor errors that mean the API host ran out of a resource, not that the target failed. */
const HOST_RESOURCE_ERROR = /\b(EMFILE|ENFILE|EADDRNOTAVAIL|ENOBUFS)\b/;
const runs = new Map<string, PlanRun>();

const CONFIG_TYPES = new Set([
  'http-request-defaults', 'http-header-manager', 'http-cookie-manager', 'http-authorization-manager',
  'csv-data-set', 'counter', 'random-variable', 'user-defined-variables', 'jdbc-connection-config',
]);
const THREAD_GROUPS = new Set(['thread-group', 'setup-thread-group', 'teardown-thread-group']);
const CONTAINERS = new Set(['test-plan', 'test-fragment', 'root']);

type Kind = 'config' | 'timer' | 'pre' | 'post' | 'assertion' | 'controller' | 'thread-group' | 'sampler';

function kindOf(type: string): Kind {
  if (CONFIG_TYPES.has(type)) return 'config';
  if (THREAD_GROUPS.has(type)) return 'thread-group';
  if (type.endsWith('-timer')) return 'timer';
  if (type.endsWith('-assertion')) return 'assertion';
  if (type.endsWith('-extractor') || type === 'jsr223-postprocessor') return 'post';
  if (type === 'jsr223-preprocessor') return 'pre';
  if (type.endsWith('-controller') || CONTAINERS.has(type)) return 'controller';
  return 'sampler';
}

class Cancelled extends Error {
  constructor() {
    super('Run cancelled');
  }
}

class ThreadStop extends Error {}

class StartNextLoop extends Error {}

function checkCancelled(run: PlanRun): void {
  if (run.abort.signal.aborted) throw new Cancelled();
}

function wait(run: PlanRun, ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      run.abort.signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Cancelled());
    };
    if (run.abort.signal.aborted) onAbort();
    else run.abort.signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Resolve a promise, or reject when the run is cancelled or `timeoutMs` passes.
 * `onTimeout` runs when the time is up, so the caller can stop the work (a process, a request).
 */
function guard<T>(run: PlanRun, promise: Promise<T>, timeoutMs?: number, onTimeout?: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(new Cancelled());
    };
    if (run.abort.signal.aborted) return onAbort();
    run.abort.signal.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        run.abort.signal.removeEventListener('abort', onAbort);
        onTimeout?.();
        reject(new Error(`Node timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    }
    promise.then(
      (value) => {
        if (timer) clearTimeout(timer);
        run.abort.signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        if (timer) clearTimeout(timer);
        run.abort.signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/** How long the runner waits for a timed-out attempt to stop before it retries (C-2). */
export const SETTLE_GRACE_MS = 5000;

/** True when `promise` settles within `ms`. */
function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    promise.then(
      () => { clearTimeout(timer); resolve(true); },
      () => { clearTimeout(timer); resolve(true); }
    );
  });
}

function setVariable(vars: Record<string, unknown>, name: string, value: unknown): void {
  vars[name] = value;
  vars[`variables.${name}`] = value;
}

/**
 * Plan variables are `name = value` or `name { default = ... }`.
 * Request variables replace plan values.
 */
function resolveVariables(planVariables: unknown, overrides: Record<string, string>): Record<string, unknown> {
  const vars: Record<string, unknown> = {};
  if (planVariables && typeof planVariables === 'object' && !Array.isArray(planVariables)) {
    for (const [name, definition] of Object.entries(planVariables as Record<string, unknown>)) {
      let value: unknown = definition;
      if (definition && typeof definition === 'object' && !Array.isArray(definition)) {
        const def = definition as Record<string, unknown>;
        // `env` is not read: a plan must not see the API server's environment.
        value = def.default ?? def.value;
      }
      if (value !== undefined) setVariable(vars, name, value);
    }
  }
  for (const [name, value] of Object.entries(overrides)) setVariable(vars, name, value);
  return vars;
}

function functionContext(thread: ThreadState): FunctionContext {
  return { vars: thread.vars, properties: thread.run.properties, threadNum: thread.num };
}

function resolveConfig(node: PlanNode, thread: ThreadState): Record<string, unknown> {
  return resolveValue({ ...(node.config ?? {}) }, functionContext(thread));
}

/** Older HOCON plans: `url`, `baseUrl`, `body` and `timeout` on HTTP requests. */
function normalizeConfig(type: string, config: Record<string, unknown>, vars: Record<string, unknown>): Record<string, unknown> {
  if (type === 'http-request') {
    if (!config.url && !config.serverName && typeof vars.baseUrl === 'string' && !/^https?:/i.test(String(config.path ?? ''))) {
      config.url = vars.baseUrl.replace(/\/$/, '') + String(config.path ?? '/');
    }
    config.method = String(config.method ?? 'GET').toUpperCase();
    if (config.bodyData === undefined && config.body !== undefined) {
      config.bodyData = typeof config.body === 'string' ? config.body : JSON.stringify(config.body);
    }
    // A number written as "05000" in HOCON arrives as text: read any numeric value.
    if (config.responseTimeout === undefined && config.timeout !== undefined && config.timeout !== null
      && String(config.timeout).trim() !== '' && Number.isFinite(Number(config.timeout))) {
      config.responseTimeout = Number(config.timeout);
    }
  }
  if (type === 'response-assertion') {
    if (config.patterns === undefined && config.testStrings === undefined && config.pattern !== undefined) {
      config.patterns = [String(config.pattern)];
    }
    if (config.testType === undefined && config.testField === 'response-code') {
      config.testType = 'equals';
    }
  }
  return config;
}

/**
 * Older HOCON plans: `config.assertions = [{ type = "status", expected = 200 }]`
 * and `config.extract = [{ name, type = "json-path", path }]` become child nodes.
 */
function inlineChildren(node: PlanNode): PlanNode[] {
  const config = node.config ?? {};
  const nodes: PlanNode[] = [];
  const base = node.id ?? 'node';
  const assertions = Array.isArray(config.assertions) ? (config.assertions as Record<string, unknown>[]) : [];
  assertions.forEach((item, index) => {
    const id = `${base}/assert-${index}`;
    switch (item.type) {
      case 'status':
        nodes.push({
          id,
          name: `status = ${item.expected}`,
          type: 'response-assertion',
          config: { testField: 'response-code', testType: 'equals', patterns: [String(item.expected)], assumeSuccess: true },
        });
        break;
      case 'json-path':
        nodes.push({
          id,
          name: `${item.path} ${item.pattern !== undefined ? 'matches' : '='} ${item.pattern ?? item.expected}`,
          type: 'json-assertion',
          config: { jsonPath: item.path, expectedValue: item.pattern ?? item.expected, isRegex: item.pattern !== undefined },
        });
        break;
      case 'response-time':
        nodes.push({ id, name: `response time <= ${item.maxMs}ms`, type: 'duration-assertion', config: { maxDuration: item.maxMs } });
        break;
      default:
        nodes.push({ id, name: `assertion ${String(item.type)}`, type: `inline-${String(item.type)}-assertion`, config: {} });
    }
  });
  const extracts = Array.isArray(config.extract) ? (config.extract as Record<string, unknown>[]) : [];
  extracts.forEach((item, index) => {
    const id = `${base}/extract-${index}`;
    if (item.type === 'json-path') {
      nodes.push({ id, name: `extract ${item.name}`, type: 'json-extractor', config: { variableName: item.name, jsonPath: item.path, defaultValue: item.default } });
    } else {
      nodes.push({ id, name: `extract ${String(item.name)}`, type: `inline-${String(item.type)}-extractor`, config: {} });
    }
  });
  return nodes;
}

/**
 * Give every node an id that is unique in the run. Runtime state (CSV cursors, counters,
 * controller state) is keyed by node id, so a repeated id would share it: the second node
 * with id "cnt" runs as "cnt~2", the third as "cnt~3", and their children get the new prefix.
 */
function assignIds(nodes: PlanNode[], prefix: string, seen: Set<string>): void {
  nodes.forEach((node, index) => {
    const base = node.id ? String(node.id) : `${prefix}${index}`;
    let id = base;
    for (let n = 2; seen.has(id); n++) id = `${base}~${n}`;
    seen.add(id);
    node.id = id;
    if (Array.isArray(node.children)) assignIds(node.children, `${id}.`, seen);
  });
}

function emit(run: PlanRun, event: PlanRunEvent): void {
  if (run.finalized && event.type !== 'execution:completed') {
    logger.warn({ executionId: run.executionId, eventType: event.type }, 'Plan run event after completion dropped');
    return;
  }
  run.events.push(event);
  for (const listener of run.listeners) {
    try {
      listener(event);
    } catch (err) {
      logger.warn({ err, executionId: run.executionId }, 'Plan run listener failed');
    }
  }
}

/** Emit a warning once per run for `key` (usually a node id). */
function warnOnce(run: PlanRun, key: string, message: string, sourceNodeId?: string, thread?: string): void {
  if (run.warned.has(key)) return;
  run.warned.add(key);
  emit(run, { type: 'log', level: 'warn', message, sourceNodeId, thread });
}

/**
 * An infinite loop without a duration stops at MAX_LOOPS_WITHOUT_LIMIT: say so, or the run looks complete.
 * With `node`, the warning is emitted once per node per run.
 */
function warnLoopCap(thread: ThreadState, where: string, node?: PlanNode, detail?: string): void {
  const message = `${where}: ${detail ?? `infinite loop stopped after ${MAX_LOOPS_WITHOUT_LIMIT} iterations; set a duration or a loop count`}`;
  if (node?.id) {
    warnOnce(thread.run, `loopcap:${node.id}`, message, node.id, thread.name);
    return;
  }
  emit(thread.run, { type: 'log', level: 'warn', message, thread: thread.name });
}

function nextStepId(run: PlanRun): string {
  if (run.stepCounter >= MAX_STEPS) {
    throw new Error(`Plan run stopped: more than ${MAX_STEPS} steps`);
  }
  return `step-${++run.stepCounter}`;
}

function trimText(value: unknown, max = 2000): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Keep the end of a long text: errors and stack traces are usually there. */
function tailText(value: unknown, max = 2000): string {
  const text = String(value ?? '').trimEnd();
  return text.length > max ? `[${text.length - max} characters cut]…${text.slice(-max)}` : text;
}

/**
 * Step output as text. Process samplers (shell-command, docker-run) show the exit code
 * and the last 2000 characters of stdout and of stderr; other outputs are cut at 2000.
 */
function outputText(output: unknown): string | undefined {
  if (output && typeof output === 'object' && ('stdout' in output || 'stderr' in output)) {
    const o = output as Record<string, unknown>;
    const parts: string[] = [];
    if (o.exitCode !== undefined && o.exitCode !== null) parts.push(`exit code: ${o.exitCode}`);
    if (o.containerName) parts.push(`container: ${o.containerName}`);
    if (String(o.stdout ?? '').trim()) parts.push(`stdout:\n${tailText(o.stdout)}`);
    if (String(o.stderr ?? '').trim()) parts.push(`stderr:\n${tailText(o.stderr)}`);
    if (Array.isArray(o.notes)) for (const note of o.notes) parts.push(`note: ${String(note)}`);
    return parts.join('\n');
  }
  return trimText(output);
}

function splitScope(children: PlanNode[]): { scope: ScopeElements; executables: PlanNode[] } {
  const scope: ScopeElements = { config: [], timers: [], pre: [], post: [], assertions: [] };
  const executables: PlanNode[] = [];
  for (const child of children) {
    if (child.enabled === false) {
      executables.push(child); // reported as skipped
      continue;
    }
    switch (kindOf(child.type ?? '')) {
      case 'config': scope.config.push(child); break;
      case 'timer': scope.timers.push(child); break;
      case 'pre': scope.pre.push(child); break;
      case 'post': scope.post.push(child); break;
      case 'assertion': scope.assertions.push(child); break;
      default: executables.push(child);
    }
  }
  return { scope, executables };
}

function mergeScopes(outer: ScopeElements, inner: ScopeElements): ScopeElements {
  return {
    config: [...outer.config, ...inner.config],
    timers: [...outer.timers, ...inner.timers],
    pre: [...outer.pre, ...inner.pre],
    post: [...outer.post, ...inner.post],
    assertions: [...outer.assertions, ...inner.assertions],
    loop: inner.loop ?? outer.loop,
  };
}

/**
 * JMeter removes disabled elements from the tree before a run, so controllers that pick
 * a child by position or at random must not see them. They are still reported as skipped.
 */
function enabledOnly(thread: ThreadState, nodes: PlanNode[]): PlanNode[] {
  const enabled: PlanNode[] = [];
  for (const node of nodes) {
    if (node.enabled === false) recordSkipped(thread, node);
    else enabled.push(node);
  }
  return enabled;
}

let loopEntries = 0;

/**
 * The scope for one entry into a looping controller (loop, while, foreach, runtime), shared
 * by all its iterations. A once-only controller runs again when its nearest loop is re-entered.
 */
function enterLoop(scope: ScopeElements): ScopeElements {
  return { ...scope, loop: ++loopEntries };
}

const EMPTY_SCOPE: ScopeElements = { config: [], timers: [], pre: [], post: [], assertions: [] };

// ---------------------------------------------------------------------------
// Config elements that change variables when their scope is entered
// ---------------------------------------------------------------------------

interface CsvState {
  rows: string[][];
  /** The file's first line, when the element that parsed the data had no variableNames. */
  header?: string[];
  cursor: number;
}

/** With `quotedData` false (JMeter's default for imported plans), `"` is an ordinary character. */
function parseCsv(text: string, delimiter: string, quotedData = true): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (quotedData && ch === '"' && field === '') {
      quoted = true;
    } else if (text.startsWith(delimiter, i)) {
      row.push(field);
      field = '';
      i += delimiter.length - 1;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

/**
 * JMeter CSVDataSet share modes: `all` shares one cursor per file across the run, `group` one
 * per file and thread group, `thread` one per element and thread; any other value is a custom
 * key (file name plus that value). With no file name (data pasted into a native plan) the node
 * id stands for it. The first node that uses a key parses the data; later nodes share its cursor.
 */
function csvState(thread: ThreadState, node: PlanNode, config: Record<string, unknown>): { state: CsvState; names: string[] } {
  const shareMode = String(config.shareMode ?? '').trim();
  const mode = shareMode.replace(/^sharemode\./i, '').toLowerCase();
  const file = String(config.filename ?? '').trim() || String(node.id);
  let store = thread.run.shared;
  let key: string;
  if (mode === 'thread') {
    store = thread.state;
    key = `csv:${node.id}`;
  } else if (mode === 'all' || mode === '') {
    key = `csv:file:${file}`;
  } else if (mode === 'group') {
    key = `csv:group:${thread.group}:${file}`;
  } else {
    key = `csv:custom:${shareMode}:${file}`;
  }
  const delimiter = String(config.delimiter || ',').replace('\\t', '\t');
  let state = store.get(key) as CsvState | undefined;
  if (!state) {
    if (typeof config.data !== 'string') {
      throw new Error(`CSV Data Set "${node.name}": no data attached for ${config.filename ?? 'the file'}; import the CSV file with the plan or paste it into the data field`);
    }
    const rows = parseCsv(config.data, delimiter, isTrue(config.quotedData, true));
    let header: string[] | undefined;
    if (!String(config.variableNames ?? '').trim()) {
      header = (rows.shift() ?? []).map((n) => n.trim());
    } else if (isTrue(config.ignoreFirstLine)) {
      rows.shift();
    }
    state = { rows, header, cursor: 0 };
    store.set(key, state);
  }
  // Each element names the columns itself; without names it uses the file's first line.
  const names = String(config.variableNames ?? '').split(delimiter === '\t' ? /[\t,]/ : ',').map((n) => n.trim()).filter(Boolean);
  return { state, names: names.length > 0 ? names : (state.header ?? []) };
}

/** Mulberry32 (public domain): a small seeded generator returning numbers in [0, 1). */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Add one to a string of decimal digits ("199" -> "200", "99" -> "100"). */
function incrementDigits(digits: string): string {
  const chars = digits.split('');
  for (let i = chars.length - 1; i >= 0; i--) {
    if (chars[i] !== '9') {
      chars[i] = String(Number(chars[i]) + 1);
      return chars.join('');
    }
    chars[i] = '0';
  }
  return `1${chars.join('')}`;
}

/**
 * java.text.DecimalFormat for the patterns used in a Counter's "Number format" and a Random
 * Variable's "Output format" (JMeter passes both to DecimalFormat): "000" -> 006,
 * "USER_000" -> USER_006, "ID-000" -> ID-001, "#,##0.00" -> 1,500.00.
 * Supported: literal prefix and suffix ('...' quotes text, '' is a quote), minimum integer
 * digits (the 0s before "."), grouping (digits after the last ","), minimum and maximum
 * fraction digits, HALF_EVEN rounding, the first ";" subpattern only. A pattern with E, %,
 * per-mille or currency signs, or one DecimalFormat would reject, gives the plain number
 * (JMeter then uses Long.toString).
 */
export function decimalFormat(value: number, pattern: string): string {
  const plain = String(value);
  if (!pattern || !Number.isFinite(value)) return plain;
  let prefix = '';
  let numberPart = '';
  let suffix = '';
  let phase: 'prefix' | 'number' | 'suffix' = 'prefix';
  const addLiteral = (text: string) => {
    if (phase === 'number') phase = 'suffix';
    if (phase === 'prefix') prefix += text;
    else suffix += text;
  };
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "'") {
      if (pattern[i + 1] === "'") {
        addLiteral("'");
        i++;
        continue;
      }
      let literal = '';
      let j = i + 1;
      for (; j < pattern.length; j++) {
        if (pattern[j] === "'") {
          if (pattern[j + 1] === "'") {
            literal += "'";
            j++;
            continue;
          }
          break;
        }
        literal += pattern[j];
      }
      if (j >= pattern.length) return plain; // unclosed quote
      addLiteral(literal);
      i = j;
      continue;
    }
    if (ch === ';') break;
    if ('%‰¤'.includes(ch)) return plain;
    // "E" right after the digits is an exponent (not supported); in the prefix or suffix it is
    // a literal letter, as in "USER_000".
    if (ch === 'E' && phase === 'number') return plain;
    if ('0#,.'.includes(ch)) {
      // addLiteral may have moved to the suffix (TypeScript cannot see the closure's write).
      if ((phase as string) === 'suffix') return plain; // digits after the suffix
      phase = 'number';
      numberPart += ch;
      continue;
    }
    addLiteral(ch);
  }

  const dot = numberPart.indexOf('.');
  if (dot !== numberPart.lastIndexOf('.')) return plain;
  const intPattern = dot < 0 ? numberPart : numberPart.slice(0, dot);
  const fracPattern = dot < 0 ? '' : numberPart.slice(dot + 1);
  if (!/^#*0*$/.test(intPattern.replace(/,/g, '')) || !/^0*#*$/.test(fracPattern)) return plain;
  const lastComma = intPattern.lastIndexOf(',');
  const grouping = lastComma < 0 ? 0 : intPattern.length - lastComma - 1;
  if (lastComma >= 0 && grouping === 0) return plain;
  const minInt = (intPattern.match(/0/g) ?? []).length;
  const minFrac = (fracPattern.match(/0/g) ?? []).length;
  const maxFrac = fracPattern.length;

  const text = String(Math.abs(value));
  if (/e/i.test(text)) return plain;
  let [intDigits, fracDigits = ''] = text.split('.');
  if (fracDigits.length > maxFrac) {
    const all = intDigits + fracDigits.slice(0, maxFrac);
    const rest = fracDigits.slice(maxFrac);
    const lastOdd = Number(all[all.length - 1]) % 2 === 1;
    const roundUp = rest[0] > '5' || (rest[0] === '5' && (/[1-9]/.test(rest.slice(1)) || lastOdd));
    const digits = roundUp ? incrementDigits(all) : all;
    intDigits = digits.slice(0, digits.length - maxFrac);
    fracDigits = digits.slice(digits.length - maxFrac);
  }
  while (fracDigits.length > minFrac && fracDigits.endsWith('0')) fracDigits = fracDigits.slice(0, -1);
  fracDigits = fracDigits.padEnd(minFrac, '0');
  intDigits = intDigits.replace(/^0+/, '').padStart(minInt, '0');
  if (intDigits === '' && fracDigits === '') intDigits = '0';
  if (grouping > 0) intDigits = intDigits.replace(new RegExp(`\\B(?=(\\d{${grouping}})+$)`, 'g'), ',');
  const showDot = fracDigits.length > 0 || (dot >= 0 && fracPattern === '');
  return `${value < 0 ? '-' : ''}${prefix}${intDigits}${showDot ? '.' : ''}${fracDigits}${suffix}`;
}

function applyConfigElements(thread: ThreadState, nodes: PlanNode[]): void {
  for (const node of nodes) {
    const config = resolveConfig(node, thread);
    switch (node.type) {
      case 'user-defined-variables': {
        const variables = config.variables;
        const list = Array.isArray(variables)
          ? (variables as Array<{ name: string; value: unknown }>)
          : Object.entries((variables as Record<string, unknown>) ?? {}).map(([name, value]) => ({ name, value }));
        for (const item of list) {
          if (item?.name) setVariable(thread.vars, String(item.name), item.value);
        }
        break;
      }
      case 'csv-data-set': {
        const { state, names } = csvState(thread, node, config);
        if (state.cursor >= state.rows.length) {
          if (!isTrue(config.recycle, true)) {
            if (isTrue(config.stopThread)) throw new ThreadStop(`CSV Data Set "${node.name}" reached end of file`);
            for (const name of names) setVariable(thread.vars, name, '<EOF>');
            break;
          }
          state.cursor = 0;
        }
        const row = state.rows[state.cursor++] ?? [];
        names.forEach((name, index) => setVariable(thread.vars, name, row[index] ?? ''));
        break;
      }
      case 'counter': {
        const perThread = isTrue(config.perThread);
        const store = perThread ? thread.state : thread.run.shared;
        const key = `counter:${node.id}`;
        const startNumber = Number(config.start ?? 1);
        const start = Number.isFinite(startNumber) ? startNumber : 0;
        // JMeter CounterConfig: an increment of 0 keeps the value.
        const incrementNumber = Number(config.increment ?? 1);
        const increment = Number.isFinite(incrementNumber) ? incrementNumber : 1;
        const end = config.end === undefined || config.end === '' ? Number.MAX_SAFE_INTEGER : Number(config.end);
        // JMeter resets a per-user counter at each thread group iteration when asked to.
        const resetEachIteration = perThread && isTrue(config.resetOnThreadGroupIteration);
        const stored = store.get(key) as { value: number; iteration: number } | undefined;
        let value = stored && !(resetEachIteration && stored.iteration !== thread.iteration)
          ? stored.value + increment
          : start;
        if (value > end) value = start;
        store.set(key, { value, iteration: thread.iteration });
        const text = decimalFormat(value, String(config.format ?? ''));
        if (config.variableName) setVariable(thread.vars, String(config.variableName), text);
        break;
      }
      case 'random-variable': {
        const min = Number(config.minimum ?? 0) || 0;
        const max = Number(config.maximum ?? 100);
        // JMeter RandomVariableConfig: perThread gives each thread its own generator; otherwise
        // all threads share one. With a seed, each generator starts from it (per thread: every
        // thread gets the same sequence). The numbers differ from JMeter's java.util.Random.
        const store = isTrue(config.perThread) ? thread.state : thread.run.shared;
        const key = `random:${node.id}`;
        let next = store.get(key) as (() => number) | undefined;
        if (!next) {
          const seed = config.seed === undefined || config.seed === null || config.seed === '' ? NaN : Number(config.seed);
          next = seededRandom(Number.isFinite(seed) ? seed : Math.floor(Math.random() * 2 ** 32));
          store.set(key, next);
        }
        const value = Math.floor(min + next() * (max - min + 1));
        const text = decimalFormat(value, String(config.outputFormat ?? ''));
        if (config.variableName) setVariable(thread.vars, String(config.variableName), text);
        break;
      }
      default:
        break; // read when a sampler runs
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP config merging: defaults, headers, cookies, authorization
// ---------------------------------------------------------------------------

function nameValues(value: unknown): Array<{ name: string; value: string; encode?: boolean; useEquals?: boolean }> {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item && typeof item === 'object' && (item as { name?: unknown }).name)
      .map((item) => {
        const entry = item as { name: unknown; value?: unknown; encode?: unknown; useEquals?: unknown };
        const pair: { name: string; value: string; encode?: boolean; useEquals?: boolean } = { name: String(entry.name), value: String(entry.value ?? '') };
        // Keep "send as written" (JMX always_encode = false) and "no =" when parameters are merged with defaults.
        if (entry.encode !== undefined && !isTrue(entry.encode, true)) pair.encode = false;
        if (entry.useEquals !== undefined && !isTrue(entry.useEquals, true)) pair.useEquals = false;
        return pair;
      });
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).map(([name, item]) => ({ name, value: String(item ?? '') }));
  }
  return [];
}

function prepareHttp(thread: ThreadState, config: Record<string, unknown>, scope: ScopeElements): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const node of scope.config.filter((c) => c.type === 'http-request-defaults')) {
    const defaults = resolveConfig(node, thread);
    for (const [key, value] of Object.entries(defaults)) {
      if (value !== undefined && value !== '') merged[key] = value;
    }
  }
  const defaultParams = nameValues(merged.parameters);
  for (const [key, value] of Object.entries(config)) {
    if (value !== undefined && value !== '') merged[key] = value;
  }
  if (config.url) {
    delete merged.serverName;
    delete merged.port;
    delete merged.protocol;
  }
  if (defaultParams.length > 0) {
    merged.parameters = [...defaultParams, ...nameValues(config.parameters)];
  }

  // Header names are case-insensitive: a later (more specific) entry replaces an earlier one.
  const headers: Record<string, string> = {};
  const setHeader = (name: string, value: string) => {
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing];
    }
    headers[name] = value;
  };
  for (const node of scope.config.filter((c) => c.type === 'http-header-manager')) {
    for (const header of nameValues(resolveConfig(node, thread).headers)) setHeader(header.name, header.value);
  }
  for (const header of nameValues(config.headers)) setHeader(header.name, header.value);

  let url: URL | undefined;
  try {
    url = buildHttpUrl(merged);
  } catch {
    url = undefined;
  }
  // Without a cookie manager, JMeter does not carry cookies between redirect hops either.
  merged.cookieManager = scope.config.some((c) => c.type === 'http-cookie-manager');
  if (url) {
    if (scope.config.some((c) => c.type === 'http-cookie-manager')) {
      loadPresetCookies(thread, scope);
      // JMeter (HTTPHC4Impl.setConnectionCookie): when the cookie manager has cookies for the
      // URL, its Cookie header replaces a header-manager Cookie; otherwise that one stays.
      const cookieHeader = cookiesFor(thread, url);
      if (cookieHeader) setHeader('Cookie', cookieHeader);
    }
    for (const node of scope.config.filter((c) => c.type === 'http-authorization-manager')) {
      const authorizations = (resolveConfig(node, thread).authorizations as Array<Record<string, unknown>>) ?? [];
      const match = authorizations.find((auth) => !auth.url || url!.toString().startsWith(String(auth.url)));
      if (match && !Object.keys(headers).some((h) => h.toLowerCase() === 'authorization')) {
        const mechanism = String(match.mechanism ?? 'BASIC').toUpperCase();
        if (mechanism !== 'BASIC' && mechanism !== 'BASIC_DIGEST') {
          throw new Error(`Authorization mechanism ${mechanism} is not supported (only BASIC)`);
        }
        headers.Authorization = `Basic ${Buffer.from(`${match.username ?? ''}:${match.password ?? ''}`).toString('base64')}`;
      }
    }
  }
  merged.headers = headers;
  return merged;
}

/**
 * RFC 6265 path match (HttpClient 4.5 BasicPathHandler.pathMatch): the paths are equal, or the
 * cookie path is "/", or the request path continues with "/" after the cookie path.
 * A trailing "/" on the cookie path is ignored. "/echo" matches "/echo/x" but not "/echoes".
 */
function cookiePathMatches(requestPath: string, cookiePath: string): boolean {
  let path = cookiePath || '/';
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  if (!requestPath.startsWith(path)) return false;
  return path === '/' || requestPath.length === path.length || requestPath[path.length] === '/';
}

function cookiesFor(thread: ThreadState, url: URL): string {
  const now = Date.now();
  const matched: Cookie[] = [];
  for (const [key, cookie] of thread.cookies) {
    if (cookie.expires !== undefined && cookie.expires <= now) {
      thread.cookies.delete(key);
      continue;
    }
    const host = url.hostname;
    const domainOk = cookie.domain === '' || host === cookie.domain || host.endsWith(`.${cookie.domain}`);
    if (cookie.secure && url.protocol !== 'https:') continue;
    if (domainOk && cookiePathMatches(url.pathname, cookie.path)) matched.push(cookie);
  }
  // RFC 6265 5.4: cookies with longer paths first (the sort is stable for equal lengths).
  matched.sort((a, b) => b.path.length - a.path.length);
  return matched.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
}

const PRESET_COOKIES = 'cookie-presets:';
/** thread.state key of the thread's open tcp-sampler connections. */
const CONNECTIONS = 'tcp-connections';

/**
 * JMeter CookieManager user-defined cookies (`cookies = [{ name, value, domain, path, secure }]`)
 * are in the thread's store from its first request. A server cookie with the same domain, path
 * and name replaces one. "Clear cookies each iteration" clears only server cookies, so the
 * user-defined ones are loaded again after a clear (see runThread).
 */
function loadPresetCookies(thread: ThreadState, scope: ScopeElements): void {
  for (const node of scope.config) {
    if (node.type !== 'http-cookie-manager') continue;
    const key = `${PRESET_COOKIES}${node.id}`;
    if (thread.state.has(key)) continue;
    thread.state.set(key, true);
    const list = resolveConfig(node, thread).cookies;
    if (!Array.isArray(list)) continue;
    for (const item of list as Array<Record<string, unknown>>) {
      if (!item || typeof item !== 'object' || !item.name) continue;
      const cookie: Cookie = {
        name: String(item.name),
        value: String(item.value ?? ''),
        domain: String(item.domain ?? '').trim().replace(/^\./, '').toLowerCase(),
        path: String(item.path || '/'),
        secure: isTrue(item.secure),
      };
      thread.cookies.set(`${cookie.domain}|${cookie.path}|${cookie.name}`, cookie);
    }
  }
}

/**
 * JMeter JDBC Connection Configuration: a jdbc-connection-config named like the request's
 * connectionRef (JMeter "Variable Name for created pool" / the sampler's dataSource) supplies
 * url, host, port, database, username and password. JMeter binds the pool when the test
 * starts, so a config anywhere in the plan works; one in the request's scope wins over a
 * same-named one elsewhere, and among those elsewhere the first in the plan wins.
 * Settings written on the jdbc-request itself win over the connection config.
 */
function prepareJdbc(thread: ThreadState, config: Record<string, unknown>, scope: ScopeElements): Record<string, unknown> {
  const ref = String(config.connectionRef ?? config.dataSource ?? '').trim();
  if (!ref) return config;
  const named = (nodes: PlanNode[]): Record<string, unknown> | undefined => {
    for (const node of nodes) {
      if (node.type !== 'jdbc-connection-config' || node.enabled === false) continue;
      const settings = resolveConfig(node, thread);
      if (String(settings.name ?? settings.variableName ?? settings.dataSource ?? '').trim() === ref) return settings;
    }
    return undefined;
  };
  const settings = named([...scope.config].reverse()) ?? named(thread.run.dataSources);
  if (!settings) return config;
  const merged: Record<string, unknown> = { ...config, connectionRef: ref };
  const set = (key: string) => config[key] !== undefined && config[key] !== null && config[key] !== '';
  const copy = (to: string, ...from: string[]) => {
    if (set(to)) return;
    const source = from.find((key) => settings[key] !== undefined && settings[key] !== null && settings[key] !== '');
    if (source) merged[to] = settings[source];
  };
  // A URL on the request defines the endpoint; only the credentials come from the config.
  if (!set('url') && !set('databaseUrl')) {
    copy('url', 'url', 'databaseUrl', 'dbUrl');
    copy('host', 'host');
    copy('port', 'port');
    copy('database', 'database');
  }
  if (!set('username')) copy('user', 'username', 'user');
  copy('password', 'password');
  copy('sslmode', 'sslmode');
  copy('sslRootCert', 'sslRootCert');
  return merged;
}

function collectDataSources(nodes: PlanNode[], found: PlanNode[] = []): PlanNode[] {
  for (const node of nodes) {
    if (node.enabled === false) continue;
    if (node.type === 'jdbc-connection-config') found.push(node);
    if (Array.isArray(node.children)) collectDataSources(node.children, found);
  }
  return found;
}

function storeCookies(thread: ThreadState, url: string | undefined, setCookies: unknown): void {
  if (!url || !Array.isArray(setCookies)) return;
  const target = new URL(url);
  for (const header of setCookies as string[]) {
    const [pair, ...attributes] = header.split(';');
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const cookie: Cookie = {
      name: pair.slice(0, eq).trim(),
      value: pair.slice(eq + 1).trim(),
      domain: target.hostname,
      path: '/',
    };
    for (const attribute of attributes) {
      const [rawKey, ...rest] = attribute.split('=');
      const key = rawKey.trim().toLowerCase();
      const value = rest.join('=').trim();
      if (key === 'domain' && value) cookie.domain = value.replace(/^\./, '');
      if (key === 'path' && value) cookie.path = value;
      if (key === 'max-age') cookie.expires = Date.now() + Number(value) * 1000;
      if (key === 'expires' && cookie.expires === undefined) {
        const time = Date.parse(value);
        if (!Number.isNaN(time)) cookie.expires = time;
      }
    }
    // A user-defined cookie without a domain (key "|path|name") is replaced too: JMeter's
    // HttpClient never sends a cookie with an empty domain next to the server's one.
    thread.cookies.delete(`|${cookie.path}|${cookie.name}`);
    thread.cookies.set(`${cookie.domain}|${cookie.path}|${cookie.name}`, cookie);
  }
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

function recordStep(
  thread: ThreadState,
  node: PlanNode,
  step: Omit<StepResult, 'id' | 'name' | 'type' | 'metrics' | 'logs'> & {
    responseTime?: number;
    request?: unknown;
    response?: unknown;
    /** A transaction-controller parent without generateParentSample: not counted as a sample. */
    transactionParent?: boolean;
  },
  stepId?: string
): string {
  const run = thread.run;
  if (run.finalized) {
    logger.warn({ executionId: run.executionId, node: node.name }, 'Plan run step after completion dropped');
    return stepId ?? 'dropped';
  }
  const id = stepId ?? nextStepId(run);
  const type = node.type ?? 'unknown';
  const name = node.name ?? type;
  const record: StepResult = {
    id,
    name,
    type,
    status: step.status,
    startTime: step.startTime,
    endTime: step.endTime,
    duration: step.duration,
    assertions: step.assertions,
    error: step.error,
    output: step.output,
    extractedVariables: step.extractedVariables,
    metrics: { startTime: step.startTime, endTime: step.endTime, duration: step.duration, responseTime: step.responseTime },
    logs: [],
  };
  if (step.transactionParent) (record as { transactionParent?: boolean }).transactionParent = true;
  (thread.collect ?? run.steps).push(record);
  emit(run, {
    type: 'node:completed',
    nodeId: id,
    sourceNodeId: node.id,
    nodeName: name,
    nodeType: type,
    thread: thread.name,
    iteration: thread.iteration,
    status: step.status,
    duration: step.duration,
    responseTime: step.responseTime,
    error: step.error?.message,
    assertions: step.assertions.map((a) => ({ name: a.name, passed: a.passed, message: a.message })),
    output: step.output,
    extractedVariables: step.extractedVariables,
    request: step.request,
    response: step.response,
    // A sub-result of a transaction parent sample: not a step of its own in totals and reports.
    subResult: thread.collect ? true : undefined,
    transactionParent: step.transactionParent ? true : undefined,
  });
  return id;
}

/**
 * Move the sub-results of a transaction parent sample that did not finish (or only has skipped
 * steps) to `outer`: the enclosing parent sample, or the run's step list. Steps that become
 * top-level steps are sent again as node:completed with the same nodeId, no subResult and
 * `promoted: true`, so stream clients count the same steps as the status endpoint.
 */
function promoteSubResults(thread: ThreadState, outer: StepResult[] | undefined, subResults: StepResult[]): void {
  const run = thread.run;
  if (run.finalized || subResults.length === 0) return;
  (outer ?? run.steps).push(...subResults);
  if (outer) return; // still sub-results of the enclosing parent sample
  for (const step of subResults) {
    let original: PlanRunEvent | undefined;
    for (let i = run.events.length - 1; i >= 0; i--) {
      const event = run.events[i];
      if (event.type === 'node:completed' && event.nodeId === step.id) {
        original = event;
        break;
      }
    }
    const event: PlanRunEvent = { ...(original ?? {
      type: 'node:completed',
      nodeId: step.id,
      nodeName: step.name,
      nodeType: step.type,
      thread: thread.name,
      iteration: thread.iteration,
      status: step.status,
      duration: step.duration,
      responseTime: step.metrics.responseTime,
      error: step.error?.message,
      assertions: step.assertions.map((a) => ({ name: a.name, passed: a.passed, message: a.message })),
      output: step.output,
      extractedVariables: step.extractedVariables,
    }), type: 'node:completed', nodeId: step.id, promoted: true };
    delete event.subResult;
    emit(run, event);
  }
}

function recordSkipped(thread: ThreadState, node: PlanNode): void {
  const key = node.id ?? '';
  if (thread.run.skippedOnce.has(key)) return;
  thread.run.skippedOnce.add(key);
  const now = new Date();
  recordStep(thread, node, { status: 'skipped', startTime: now, endTime: now, duration: 0, assertions: [] });
}

function recordFailure(thread: ThreadState, node: PlanNode, message: string): void {
  const now = new Date();
  recordStep(thread, node, { status: 'failed', startTime: now, endTime: now, duration: 0, assertions: [], error: { message } });
  afterFailure(thread, node);
}

function afterFailure(thread: ThreadState, node: PlanNode): void {
  thread.lastSampleOk = false;
  if (isTrue(node.continueOnError)) return;
  if (thread.run.stopOnError || thread.onSampleError === 'stoptest' || thread.onSampleError === 'stoptestnow') {
    emit(thread.run, { type: 'log', level: 'warn', message: `Stopping the run: "${node.name}" failed`, sourceNodeId: node.id, thread: thread.name });
    thread.run.abort.abort();
    throw new Cancelled();
  }
  if (thread.onSampleError === 'stopthread') {
    throw new ThreadStop(`Thread stopped: "${node.name}" failed`);
  }
  if (thread.onSampleError === 'startnextloop') {
    throw new StartNextLoop();
  }
}

/** The sampler result that assertions and post-processors read. */
function responseInput(result: NodeResult, duration: number): Record<string, unknown> {
  const output = result.output as Record<string, unknown> | null;
  if (output && typeof output === 'object' && typeof output.statusCode === 'number') {
    // Response assertions on request-headers and request-data read the request that was sent.
    const request = output.request && typeof output.request === 'object' ? (output.request as Record<string, unknown>) : undefined;
    const requestHeaders: Record<string, string> = {};
    if (request?.headers && typeof request.headers === 'object') {
      for (const [name, value] of Object.entries(request.headers as Record<string, unknown>)) {
        if (value !== undefined && value !== null) requestHeaders[name] = String(value);
      }
    }
    const requestBody = request?.body === undefined || request.body === null
      ? undefined
      : typeof request.body === 'string' ? request.body : JSON.stringify(request.body);
    return {
      statusCode: output.statusCode,
      statusText: output.statusText,
      headers: output.headers,
      body: typeof output.body === 'string' ? output.body : JSON.stringify(output.body ?? ''),
      duration: typeof output.duration === 'number' ? output.duration : duration,
      bodySize: output.bodySize,
      url: output.url,
      requestHeaders,
      requestBody,
    };
  }
  let body = '';
  if (typeof result.output === 'string') body = result.output;
  else if (output && typeof output === 'object' && typeof output.stdout === 'string') body = output.stdout;
  else if (result.output !== null && result.output !== undefined) body = JSON.stringify(result.output);
  return { body, duration };
}

async function runSampler(thread: ThreadState, node: PlanNode, scope: ScopeElements): Promise<SampleOutcome> {
  const run = thread.run;
  checkCancelled(run);
  const type = node.type ?? 'unknown';
  const own = splitScope([...inlineChildren(node), ...(node.children ?? [])]);
  const full = mergeScopes(scope, own.scope);

  // Config elements under a sampler (CSV, counters) apply to it alone.
  applyConfigElements(thread, own.scope.config);

  const stepId = nextStepId(run);
  emit(run, {
    type: 'node:started',
    nodeId: stepId,
    sourceNodeId: node.id,
    nodeName: node.name ?? type,
    nodeType: type,
    thread: thread.name,
    iteration: thread.iteration,
  });

  const assertions: AssertionResult[] = [];
  const extracted: Record<string, unknown> = {};
  let timerTime = 0;

  // Pre-processors, then timers, then the sampler (JMeter order).
  for (const pre of full.pre) {
    const result = await guard(run, executeNodeTest(pre.type!, resolveConfig(pre, thread), { ...thread.vars }, noopLog, { resolved: true }));
    if (result.status !== 'success') {
      assertions.push({ name: pre.name ?? pre.type!, type: pre.type!, passed: false, message: result.error });
    }
    for (const [key, value] of Object.entries(result.extractedValues ?? {})) setVariable(thread.vars, key, value);
  }
  const timerStart = Date.now();
  for (const timer of full.timers) {
    if (timer.type === 'constant-throughput-timer') {
      const perMinute = Number(resolveConfig(timer, thread).throughput) || 0;
      if (perMinute > 0 && thread.lastSampleStart > 0) {
        await wait(run, thread.lastSampleStart + 60000 / perMinute - Date.now());
      }
      continue;
    }
    const result = await guard(run, executeNodeTest(timer.type!, resolveConfig(timer, thread), {}, noopLog, { resolved: true }));
    if (result.status !== 'success') {
      assertions.push({ name: timer.name ?? timer.type!, type: timer.type!, passed: false, message: result.error });
    }
  }
  timerTime = Date.now() - timerStart;

  const startTime = new Date();
  thread.lastSampleStart = startTime.getTime();
  let config: Record<string, unknown>;
  let result: NodeResult;
  try {
    config = normalizeConfig(type, resolveConfig(node, thread), thread.vars);
    if (type === 'http-request') config = prepareHttp(thread, config, full);
    if (type === 'jdbc-request') config = prepareJdbc(thread, config, full);
    // timeout and retryDelay: a number of ms or a duration ("5s", "500 ms"), after ${...} (D-8).
    const nodeCtx = functionContext(thread);
    const nodeValue = (value: unknown) => (typeof value === 'string' ? resolveString(value, nodeCtx) : value);
    const timeoutMs = parseDurationMs(nodeValue(node.timeout));
    const retryDelayMs = parseDurationMs(nodeValue(node.retryDelay)) ?? 0;
    const attempts = Math.max(0, Math.floor(Number(nodeValue(node.retries)) || 0)) + 1;
    // An assumeSuccess assertion accepts any response, so a response ends the retries.
    const acceptsAnyStatus = attempts > 1
      && full.assertions.some((a) => isTrue(resolveConfig(a, thread).assumeSuccess));
    result = { status: 'error', output: null, error: 'not run' };
    const recordStopped = () => {
      // Show the step that was running when the run stopped, so reports do not lose it.
      const endTime = new Date();
      recordStep(thread, node, {
        status: 'skipped',
        startTime,
        endTime,
        duration: endTime.getTime() - startTime.getTime(),
        assertions: [],
        error: { message: 'Stopped while running: the run was cancelled' },
      });
    };
    let attempt = 1;
    for (; attempt <= attempts; attempt++) {
      // The step's own signal: aborted when the run stops or the node timeout passes, so a
      // timed-out process, request or query is stopped, not left running.
      const stepAbort = new AbortController();
      const runSignal = run.abort.signal;
      const onRunAbort = () => stepAbort.abort();
      if (runSignal.aborted) stepAbort.abort();
      else runSignal.addEventListener('abort', onRunAbort, { once: true });
      let stopRetries = false;
      const work = executeNodeTest(type, config, { ...thread.vars }, noopLog, {
        signal: stepAbort.signal,
        owner: run.executionId,
        resolved: true,
        connections: type === 'tcp-sampler' ? threadState(thread, CONNECTIONS, () => new Map<string, unknown>()) : undefined,
        allowAppDatabase: run.allowAppDatabase === true,
      });
      work.catch(() => { /* handled by guard, or ignored after a timeout */ });
      try {
        result = await guard(run, work, timeoutMs, () => stepAbort.abort());
      } catch (err) {
        if (err instanceof Cancelled) {
          recordStopped();
          throw err;
        }
        result = { status: 'timeout', output: null, error: err instanceof Error ? err.message : String(err) };
        // A retry starts only once the timed-out attempt has stopped (C-2).
        if (attempt < attempts && !(await settlesWithin(work, SETTLE_GRACE_MS))) {
          stopRetries = true;
          result = { ...result, error: `${result.error}; the request did not stop within ${SETTLE_GRACE_MS / 1000} s, so no retry was made` };
        }
      } finally {
        runSignal.removeEventListener('abort', onRunAbort);
      }
      if (result.status === 'success') break;
      if (acceptsAnyStatus && typeof (result.output as Record<string, unknown> | null)?.statusCode === 'number') break;
      if (stopRetries) break;
      if (attempt < attempts) {
        emit(run, { type: 'log', level: 'warn', message: `${node.name}: attempt ${attempt} failed (${result.error}); retrying`, sourceNodeId: node.id, thread: thread.name });
        if (retryDelayMs > 0) {
          try {
            await wait(run, retryDelayMs);
          } catch (err) {
            if (err instanceof Cancelled) recordStopped();
            throw err;
          }
        }
      }
    }
    if (result.status !== 'success' && attempts > 1 && attempt > attempts) {
      result = { ...result, error: `${result.error ?? `Node finished with status ${result.status}`} (after ${attempts} attempts)` };
    }
  } catch (err) {
    if (err instanceof Cancelled || err instanceof ThreadStop || err instanceof StartNextLoop) throw err;
    config = {};
    result = { status: 'error', output: null, error: err instanceof Error ? err.message : String(err) };
  }
  const endTime = new Date();
  const duration = endTime.getTime() - startTime.getTime();

  for (const [key, value] of Object.entries(result.extractedValues ?? {})) {
    extracted[key] = value;
    setVariable(thread.vars, key, value);
  }
  const output = result.output as Record<string, unknown> | null;
  if (type === 'http-request' && output && full.config.some((c) => c.type === 'http-cookie-manager')) {
    // Store each redirect hop's cookies under the URL that set them.
    const hops = output.cookieHops as Array<{ url: string; setCookies: string[] }> | undefined;
    if (Array.isArray(hops)) for (const hop of hops) storeCookies(thread, hop.url, hop.setCookies);
    else storeCookies(thread, output.url as string | undefined, output.setCookies);
  }
  if (output && Array.isArray(output.warnings)) {
    for (const warning of output.warnings) {
      warnOnce(run, `sample:${node.id ?? node.name}:${String(warning)}`, `${node.name ?? type}: ${String(warning)}`, node.id, thread.name);
    }
  }

  const response = responseInput(result, duration);
  const gotResponse = typeof response.statusCode === 'number';

  // Post-processors and extractors, then assertions.
  for (const post of full.post) {
    let postResult: NodeResult;
    try {
      postResult = await guard(run, executeNodeTest(post.type!, resolveConfig(post, thread), { ...thread.vars, response }, noopLog, { resolved: true }));
    } catch (err) {
      // A broken post-processor fails this step only; it must not end the whole run.
      if (err instanceof Cancelled) throw err;
      postResult = { status: 'error', output: null, error: `Post-processor failed: ${err instanceof Error ? err.message : String(err)}` };
    }
    for (const [key, value] of Object.entries(postResult.extractedValues ?? {})) {
      extracted[key] = value;
      setVariable(thread.vars, key, value);
    }
    if (postResult.status !== 'success') {
      assertions.push({ name: post.name ?? post.type!, type: post.type!, passed: false, message: postResult.error ?? 'Post-processor failed' });
    }
  }
  let assumeSuccess = false;
  for (const assertion of full.assertions) {
    const assertionConfig = normalizeConfig(assertion.type!, resolveConfig(assertion, thread), thread.vars);
    if (isTrue(assertionConfig.assumeSuccess)) assumeSuccess = true;
    const assertionResult = await guard(run, executeNodeTest(assertion.type!, assertionConfig, { ...thread.vars, response }, noopLog, { resolved: true }));
    for (const [key, value] of Object.entries(assertionResult.extractedValues ?? {})) setVariable(thread.vars, key, value);
    assertions.push({
      name: assertion.name ?? assertion.type!,
      type: assertion.type!,
      passed: assertionResult.status === 'success',
      message: assertionResult.error,
    });
  }

  let status: 'passed' | 'failed' = 'passed';
  let error: string | undefined;
  const failedAssertion = assertions.find((a) => !a.passed);
  if (result.status !== 'success' && !(assumeSuccess && gotResponse)) {
    status = 'failed';
    error = result.error ?? `Node finished with status ${result.status}`;
    // The API host ran out of a resource: the request was never sent, so this is not a
    // response of the system under test. The run result becomes error (see execute()).
    const host = HOST_RESOURCE_ERROR.exec(error);
    if (host && !gotResponse) {
      run.hostErrors++;
      run.hostErrorCode ??= host[1];
      error = `TestCraft host resource limit (${host[1]}), not a response from the system under test: ${error}`;
    }
  } else if (failedAssertion) {
    status = 'failed';
    error = `${failedAssertion.name}: ${failedAssertion.message ?? 'assertion failed'}`;
  }

  const request = output && typeof output === 'object' ? (output.request as Record<string, unknown> | undefined) : undefined;
  recordStep(thread, node, {
    status,
    startTime,
    endTime,
    duration,
    responseTime: typeof response.duration === 'number' ? response.duration : duration,
    assertions,
    error: error ? { message: error } : undefined,
    output: gotResponse ? trimText(response.body) : outputText(result.output),
    extractedVariables: Object.keys(extracted).length > 0 ? extracted : undefined,
    request,
    response: gotResponse
      ? { statusCode: response.statusCode, statusText: response.statusText, headers: response.headers, body: trimText(response.body) }
      : undefined,
  }, stepId);

  thread.lastSampleOk = status === 'passed';
  if (status === 'failed') afterFailure(thread, node);

  // Samplers and controllers placed under a sampler run after it (TestCraft extension).
  if (own.executables.length > 0) {
    await runLevel(thread, own.executables, full);
  }
  return { status, duration, timerTime, timerStart };
}

/**
 * Time covered by the samples' timers, counting overlapping intervals (parallel branches
 * that pause at the same time) once. A sample without timerStart adds its timerTime.
 */
export function pausedTime(samples: Array<Pick<SampleOutcome, 'timerTime' | 'timerStart'>>): number {
  let total = 0;
  const spans: Array<[number, number]> = [];
  for (const s of samples) {
    if (s.timerTime <= 0) continue;
    if (s.timerStart === undefined) total += s.timerTime;
    else spans.push([s.timerStart, s.timerStart + s.timerTime]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  let end = -Infinity;
  for (const [from, to] of spans) {
    if (to <= end) continue;
    total += to - Math.max(from, end);
    end = to;
  }
  return total;
}

/** The parent step output of a transaction with generateParentSample: one line per sub-result. */
function subResultsText(count: number, subResults: StepResult[]): string {
  const lines = [`Transaction (parent sample): ${count} samples`];
  for (const step of subResults.slice(0, 50)) {
    const error = step.error?.message ? `: ${step.error.message.split('\n')[0].slice(0, 200)}` : '';
    lines.push(`- ${step.name} (${step.type}): ${step.status}, ${step.duration ?? 0} ms${error}`);
  }
  if (subResults.length > 50) lines.push(`- ... ${subResults.length - 50} more`);
  return lines.join('\n');
}

function noopLog(): void {
  // Executor debug logs are not kept for plan runs.
}

// ---------------------------------------------------------------------------
// Controllers
// ---------------------------------------------------------------------------

function threadState<T>(thread: ThreadState, key: string, initial: () => T): T {
  if (!thread.state.has(key)) thread.state.set(key, initial());
  return thread.state.get(key) as T;
}

function sharedState<T>(run: PlanRun, key: string, initial: () => T): T {
  if (!run.shared.has(key)) run.shared.set(key, initial());
  return run.shared.get(key) as T;
}

/**
 * Loop count as JMeter reads it (LoopController.getLoops): a whole number; 0 runs no
 * iteration; a value that is not a whole number (also an unresolved "${var}") runs 0
 * iterations; a negative number repeats forever. `problem` explains a surprising value.
 */
function loopCount(value: unknown, fallback = 1): { count: number; problem?: string } {
  if (value === undefined || value === null) return { count: fallback };
  if (value === 'forever') return { count: -1 };
  const text = String(value).trim();
  if (!/^[+-]?\d+$/.test(text)) {
    return { count: 0, problem: `loops "${String(value)}" is not a whole number; running 0 iterations (JMeter behavior)` };
  }
  const n = Number(text);
  if (n < 0) return { count: -1, problem: n === -1 ? undefined : `loops ${n} is negative; treated as -1 (forever)` };
  return { count: n, problem: n === 0 ? 'loops is 0; children run 0 times' : undefined };
}

/** loopCount, with a warning (once per node per run) when the value is surprising. */
function loopsOf(run: PlanRun, node: PlanNode, value: unknown, fallback = 1): number {
  const { count, problem } = loopCount(value, fallback);
  if (problem) warnOnce(run, `loops:${node.id ?? node.name}`, `${node.name ?? node.type}: ${problem}`, node.id);
  return count;
}

function outOfTime(thread: ThreadState): boolean {
  return thread.deadline !== undefined && Date.now() >= thread.deadline;
}

/** Run the executable children of one tree level with the scope inherited from above. */
async function runLevel(thread: ThreadState, executables: PlanNode[], scope: ScopeElements): Promise<SampleOutcome[]> {
  const outcomes: SampleOutcome[] = [];
  for (const node of executables) {
    if (outOfTime(thread)) break;
    outcomes.push(...(await runExecutable(thread, node, scope)));
  }
  return outcomes;
}

/** Enter a container: apply its config elements and run its children. */
async function runContainer(thread: ThreadState, children: PlanNode[], scope: ScopeElements): Promise<SampleOutcome[]> {
  const level = splitScope(children);
  applyConfigElements(thread, level.scope.config);
  return runLevel(thread, level.executables, mergeScopes(scope, level.scope));
}

async function runExecutable(thread: ThreadState, node: PlanNode, scope: ScopeElements): Promise<SampleOutcome[]> {
  checkCancelled(thread.run);
  if (node.enabled === false) {
    recordSkipped(thread, node);
    return [];
  }
  const type = node.type ?? 'unknown';
  if (kindOf(type) === 'sampler') {
    return [await runSampler(thread, node, scope)];
  }
  if (kindOf(type) === 'thread-group') {
    recordFailure(thread, node, 'A thread group can only be at the top level of a plan');
    return [];
  }
  return runController(thread, node, scope);
}

async function runController(thread: ThreadState, node: PlanNode, scope: ScopeElements): Promise<SampleOutcome[]> {
  const type = node.type ?? 'unknown';
  const children = node.children ?? [];
  const config = resolveConfig(node, thread);
  const key = node.id ?? type;
  const outcomes: SampleOutcome[] = [];

  switch (type) {
    case 'simple-controller':
    case 'test-fragment':
    case 'test-plan':
    case 'root':
      return runContainer(thread, children, scope);

    case 'loop-controller': {
      const count = loopsOf(thread.run, node, config.loops ?? config.loopCount);
      const limit = count < 0 ? MAX_LOOPS_WITHOUT_LIMIT : count;
      const inLoop = enterLoop(scope);
      let i = 0;
      for (; i < limit && !outOfTime(thread); i++) {
        outcomes.push(...(await runContainer(thread, children, inLoop)));
      }
      if (count < 0 && i >= limit) warnLoopCap(thread, node.name ?? 'loop-controller', node);
      return outcomes;
    }

    case 'if-controller': {
      let result: boolean;
      try {
        // The condition is evaluated as written: it may hold ${__jexl3(...)} with nested variables.
        result = evaluateControllerCondition(resolveValue(String(node.config?.condition ?? ''), functionContext(thread)), {});
      } catch (err) {
        recordFailure(thread, node, `Condition could not be evaluated: ${err instanceof Error ? err.message : err}`);
        return [];
      }
      if (result) return runContainer(thread, children, scope);
      emit(thread.run, { type: 'log', level: 'debug', message: `${node.name}: condition false, children skipped`, sourceNodeId: node.id, thread: thread.name });
      return [];
    }

    case 'while-controller': {
      const userMax = Number(config.maxIterations) || 0;
      const max = userMax > 0 ? userMax : MAX_LOOPS_WITHOUT_LIMIT;
      const raw = String(node.config?.condition ?? '').trim();
      const inLoop = enterLoop(scope);
      let i = 0;
      for (; i < max && !outOfTime(thread); i++) {
        let proceed: boolean;
        // JMeter WhileController: blank = enter, then exit when the last sample fails;
        // LAST (any case) also checks the sample before the loop and does not enter after a failure.
        if (raw === '') {
          proceed = i === 0 || thread.lastSampleOk;
        } else if (raw.toUpperCase() === 'LAST') {
          proceed = thread.lastSampleOk;
        } else {
          try {
            proceed = evaluateControllerCondition(resolveValue(raw, functionContext(thread)), {});
          } catch (err) {
            recordFailure(thread, node, `Condition could not be evaluated: ${err instanceof Error ? err.message : err}`);
            return outcomes;
          }
        }
        if (!proceed) return outcomes;
        outcomes.push(...(await runContainer(thread, children, inLoop)));
      }
      if (userMax <= 0 && i >= max) warnLoopCap(thread, node.name ?? 'while-controller', node);
      return outcomes;
    }

    case 'foreach-controller': {
      const prefix = String(config.inputVariable ?? '');
      const output = String(config.outputVariable ?? '');
      const separator = isTrue(config.useSeparator, true) ? '_' : '';
      const start = Number(config.startIndex ?? 0) || 0; // exclusive, as in JMeter
      const end = config.endIndex === undefined || config.endIndex === '' ? Number.MAX_SAFE_INTEGER : Number(config.endIndex);
      const inLoop = enterLoop(scope);
      for (let i = start + 1; i <= end && !outOfTime(thread); i++) {
        const value = thread.vars[`${prefix}${separator}${i}`];
        if (value === undefined) break;
        setVariable(thread.vars, output, value);
        outcomes.push(...(await runContainer(thread, children, inLoop)));
      }
      return outcomes;
    }

    case 'switch-controller': {
      const value = String(config.switchValue ?? '').trim();
      const level = splitScope(children);
      const candidates = enabledOnly(thread, level.executables);
      let selected: PlanNode | undefined;
      // JMeter SwitchController: an empty or out-of-range number (also a negative one) selects the first child.
      if (/^([+-]?\d+)?$/.test(value)) {
        const index = value === '' ? 0 : Number(value);
        selected = candidates[index] ?? candidates[0];
      } else {
        selected = candidates.find((c) => c.name === value) ?? candidates.find((c) => c.name?.toLowerCase() === 'default');
      }
      if (!selected) return [];
      applyConfigElements(thread, level.scope.config);
      return runExecutable(thread, selected, mergeScopes(scope, level.scope));
    }

    case 'transaction-controller': {
      const started = new Date();
      // JMeter "Generate parent sample": the transaction is the only sample; the child samples
      // become its sub-results. Here the child steps go into the parent step's output instead of
      // the run's step list, so run totals and every report count the transaction once.
      const parentSample = isTrue(config.generateParentSample);
      const outer = thread.collect;
      const subResults: StepResult[] = [];
      if (parentSample) thread.collect = subResults;
      let inner: SampleOutcome[];
      try {
        inner = await runContainer(thread, children, scope);
      } catch (err) {
        // Stopped part way (cancel, stop thread, start next loop): keep the child steps visible.
        if (parentSample) promoteSubResults(thread, outer, subResults);
        throw err;
      } finally {
        if (parentSample) thread.collect = outer;
      }
      const ended = new Date();
      const includeTimers = isTrue(config.includeTimers);
      // JMeter TransactionController ignores transaction samples of nested transactions
      // (SampleEvent.isTransactionSampleEvent), so their samples are not counted twice.
      const samples = inner.filter((o) => !o.transaction);
      // JMeter measures the transaction by the wall clock and, without "Include duration of
      // timer", subtracts the time spent in timers. Timers of parallel branches can pause at
      // the same time, so the subtracted time is the union of the timer intervals.
      const timers = pausedTime(samples);
      const wall = ended.getTime() - started.getTime();
      const duration = includeTimers ? wall : Math.max(0, wall - timers);
      const failedCount = samples.filter((o) => o.status === 'failed').length;
      const failed = failedCount > 0;
      if (samples.length > 0) {
        let message = `${failedCount} of ${samples.length} samples failed`;
        const firstFailed = subResults.find((s) => s.status === 'failed');
        if (firstFailed) message += `; first: "${firstFailed.name}": ${firstFailed.error?.message ?? 'failed'}`;
        recordStep(thread, node, {
          status: failed ? 'failed' : 'passed',
          startTime: started,
          endTime: ended,
          duration,
          responseTime: duration,
          assertions: [],
          error: failed ? { message } : undefined,
          output: parentSample ? subResultsText(samples.length, subResults) : `Transaction: ${samples.length} samples`,
          // Without a parent sample the children are the samples; the parent is a transaction row.
          ...(parentSample ? {} : { transactionParent: true }),
        });
      } else if (parentSample) {
        promoteSubResults(thread, outer, subResults); // only skipped steps: show them as before
      }
      return [...inner, { status: failed ? 'failed' : 'passed', duration, timerTime: 0, transaction: true }];
    }

    case 'once-only-controller': {
      // JMeter: runs on the first iteration of its looping parent. Directly under a thread group
      // that is once per thread; under a loop controller, once each time the loop is entered.
      const entry = scope.loop ?? 0;
      const done = threadState(thread, `once:${key}`, () => ({ entry: -1 }));
      if (done.entry === entry) return [];
      done.entry = entry;
      return runContainer(thread, children, scope);
    }

    case 'random-controller': {
      const level = splitScope(children);
      const candidates = enabledOnly(thread, level.executables);
      if (candidates.length === 0) return [];
      applyConfigElements(thread, level.scope.config);
      const pick = candidates[Math.floor(Math.random() * candidates.length)];
      return runExecutable(thread, pick, mergeScopes(scope, level.scope));
    }

    case 'random-order-controller': {
      const level = splitScope(children);
      const shuffled = [...level.executables];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      applyConfigElements(thread, level.scope.config);
      return runLevel(thread, shuffled, mergeScopes(scope, level.scope));
    }

    case 'interleave-controller': {
      const level = splitScope(children);
      const candidates = enabledOnly(thread, level.executables);
      if (candidates.length === 0) return [];
      const counter = isTrue(config.accrossThreads) || isTrue(config.acrossThreads)
        ? sharedState(thread.run, `interleave:${key}`, () => ({ next: 0 }))
        : threadState(thread, `interleave:${key}`, () => ({ next: 0 }));
      const pick = candidates[counter.next % candidates.length];
      counter.next++;
      applyConfigElements(thread, level.scope.config);
      return runExecutable(thread, pick, mergeScopes(scope, level.scope));
    }

    case 'runtime-controller': {
      const seconds = Number(config.seconds ?? config.runtimeSeconds) || 0;
      const until = Date.now() + seconds * 1000;
      const inLoop = enterLoop(scope);
      let i = 0;
      for (; Date.now() < until && i < MAX_LOOPS_WITHOUT_LIMIT && !outOfTime(thread); i++) {
        outcomes.push(...(await runContainer(thread, children, inLoop)));
      }
      if (i >= MAX_LOOPS_WITHOUT_LIMIT && Date.now() < until) {
        warnLoopCap(thread, node.name ?? 'runtime-controller', node,
          `stopped after ${MAX_LOOPS_WITHOUT_LIMIT} iterations before its ${seconds} s runtime ended`);
      }
      return outcomes;
    }

    case 'throughput-controller': {
      const perThread = isTrue(config.perThread);
      const counter = perThread
        ? threadState(thread, `throughput:${key}`, () => ({ count: 0 }))
        : sharedState(thread.run, `throughput:${key}`, () => ({ count: 0 }));
      const n = counter.count++;
      const style = String(config.style ?? 'percent').trim().toLowerCase();
      if (!THROUGHPUT_STYLES.includes(style)) {
        warnOnce(thread.run, `style:${key}`, `${node.name ?? type}: unknown style "${String(config.style)}"; using percent. Use ${THROUGHPUT_STYLES.join(' or ')}`, node.id, thread.name);
      }
      let run: boolean;
      if (style === 'total') {
        run = n < (Number(config.maxThroughput) || 0);
      } else {
        const percent = Number(config.percentThroughput ?? 100);
        run = Math.floor(((n + 1) * percent) / 100) > Math.floor((n * percent) / 100);
      }
      return run ? runContainer(thread, children, scope) : [];
    }

    case 'parallel-controller': {
      const level = splitScope(children);
      applyConfigElements(thread, level.scope.config);
      const merged = mergeScopes(scope, level.scope);
      // bzm Parallel Controller: branches share variables, cookies and per-thread state, but each
      // has its own transaction scope (collect) and last-sample result. A branch starts with the
      // enclosing parent-sample collector, if any, so an outer transaction still collects it.
      const branches: ThreadState[] = level.executables.map(() => ({ ...thread, lastSampleOk: true, stopped: false }));
      // Wait for every branch: a stop in one branch takes effect after the others end, and no
      // branch keeps running (and recording) after the controller, the thread or the run ended.
      const settled = await Promise.allSettled(level.executables.map((child, i) => runExecutable(branches[i], child, merged)));
      // JMeter keeps the last sample result of whichever branch wrote last; AND is the
      // deterministic choice, so a while-controller with LAST sees a failure in any branch.
      thread.lastSampleOk = branches.every((b) => b.lastSampleOk);
      thread.lastSampleStart = Math.max(thread.lastSampleStart, ...branches.map((b) => b.lastSampleStart));
      const errors = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => r.reason as unknown);
      if (errors.length > 0) {
        throw errors.find((e) => e instanceof Cancelled)
          ?? errors.find((e) => e instanceof ThreadStop)
          ?? errors.find((e) => e instanceof StartNextLoop)
          ?? errors[0];
      }
      return settled.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
    }

    default:
      recordFailure(thread, node, `Controller "${type}" is not supported by TestCraft`);
      return [];
  }
}

// ---------------------------------------------------------------------------
// Thread groups
// ---------------------------------------------------------------------------

async function runThread(
  run: PlanRun,
  group: PlanNode,
  groupIndex: number,
  threadIndex: number,
  globals: Record<string, unknown>,
  planScope: { config: PlanNode[]; scope: ScopeElements },
  settings: { loops: number; duration: number; onSampleError: string; sameUserOnNextIteration: boolean },
  children: PlanNode[]
): Promise<void> {
  const thread: ThreadState = {
    run,
    name: `${group.name ?? 'Thread Group'} ${groupIndex}-${threadIndex + 1}`,
    group: String(group.id ?? 'plan'),
    num: threadIndex + 1,
    vars: { ...globals },
    cookies: new Map(),
    iteration: 0,
    state: new Map(),
    lastSampleOk: true,
    lastSampleStart: 0,
    stopped: false,
    onSampleError: settings.onSampleError,
    deadline: settings.duration > 0 ? Date.now() + settings.duration * 1000 : undefined,
  };
  const level = splitScope(children);
  const scope = mergeScopes(planScope.scope, level.scope);
  const cookieManagers = scope.config.filter((c) => c.type === 'http-cookie-manager');
  // JMeter: "Clear cookies each iteration", or a cookie manager controlled by the thread group
  // when the group's "Same user on each iteration" is off. Read after ${...} and __P() resolve.
  const clearCookies = () => cookieManagers.some((c) => {
    const config = resolveConfig(c, thread);
    return isTrue(config.clearEachIteration) || (isTrue(config.controlledByThreadGroup) && !settings.sameUserOnNextIteration);
  });
  const limit = settings.loops < 0 ? (settings.duration > 0 ? Number.MAX_SAFE_INTEGER : MAX_LOOPS_WITHOUT_LIMIT) : settings.loops;
  try {
    let i = 0;
    for (; i < limit && !outOfTime(thread); i++) {
      checkCancelled(run);
      thread.iteration = i + 1;
      if (cookieManagers.length > 0 && clearCookies()) {
        // User-defined cookies stay (JMeter clears only server cookies): load them again.
        thread.cookies.clear();
        for (const key of [...thread.state.keys()]) if (key.startsWith(PRESET_COOKIES)) thread.state.delete(key);
      }
      // Config elements of the plan and the group advance once per iteration.
      applyConfigElements(thread, planScope.config);
      applyConfigElements(thread, level.scope.config);
      try {
        await runLevel(thread, level.executables, scope);
      } catch (err) {
        if (err instanceof StartNextLoop) continue;
        throw err;
      }
    }
    if (settings.loops < 0 && !(settings.duration > 0) && i >= limit) warnLoopCap(thread, thread.name);
  } catch (err) {
    if (err instanceof ThreadStop) {
      emit(run, { type: 'log', level: 'warn', message: err.message, thread: thread.name });
      return;
    }
    throw err;
  } finally {
    // Sockets that tcp-sampler kept open for this thread (JMeter closes them at thread end).
    const connections = thread.state.get(CONNECTIONS) as Map<string, { destroy?: () => void }> | undefined;
    for (const socket of connections?.values() ?? []) socket.destroy?.();
    connections?.clear();
  }
}

async function runThreadGroup(
  run: PlanRun,
  group: PlanNode,
  groupIndex: number,
  globals: Record<string, unknown>,
  planScope: { config: PlanNode[]; scope: ScopeElements }
): Promise<void> {
  const config = resolveGroupConfig(group, globals, run.properties);
  const threads = threadCountOf(config);
  if (Number(config.threads ?? config.numThreads ?? config.users ?? 1) < 1) {
    emit(run, { type: 'log', level: 'warn', message: `${group.name}: thread count must be at least 1; using 1`, sourceNodeId: group.id });
  }
  const rampUp = Math.max(0, Number(config.rampUp ?? 0) || 0);
  const delay = Math.max(0, Number(config.delay ?? 0) || 0);
  const settings = {
    loops: loopsOf(run, group, config.loops),
    duration: Math.max(0, Number(config.duration ?? 0) || 0),
    onSampleError: String(config.onSampleError ?? 'continue').toLowerCase().replace(/[-_\s]/g, ''),
    sameUserOnNextIteration: isTrue(config.sameUserOnNextIteration, true),
  };
  emit(run, { type: 'log', level: 'info', message: `${group.name}: ${threads} thread(s), ramp-up ${rampUp}s, loops ${settings.loops < 0 ? 'forever' : settings.loops}`, sourceNodeId: group.id });
  await wait(run, delay * 1000);
  const tasks: Promise<void>[] = [];
  for (let i = 0; i < threads; i++) {
    const startAfter = threads > 1 ? (rampUp * 1000 * i) / threads : 0;
    tasks.push(
      wait(run, startAfter).then(() =>
        runThread(run, group, groupIndex, i, globals, planScope, settings, group.children ?? [])
      )
    );
  }
  const results = await Promise.allSettled(tasks);
  const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failure) throw failure.reason;
}

/** A thread group's config with ${...} and __P() resolved against the plan variables and properties. */
function resolveGroupConfig(group: PlanNode, globals: Record<string, unknown>, properties: Record<string, string>): Record<string, unknown> {
  const ctx: FunctionContext = { vars: { ...globals }, properties, threadNum: 0 };
  return resolveValue({ ...(group.config ?? {}) }, ctx);
}

/** The number of threads a group starts: threads, numThreads or users; at least 1. */
function threadCountOf(config: Record<string, unknown>): number {
  return Math.max(1, Math.floor(Number(config.threads ?? config.numThreads ?? config.users ?? 1) || 1));
}

/** Threads of all enabled top-level thread groups, counted the way runThreadGroup starts them. */
function countThreads(nodes: PlanNode[], globals: Record<string, unknown>, properties: Record<string, string>): number {
  return nodes
    .filter((n) => THREAD_GROUPS.has(n.type ?? '') && n.enabled !== false)
    .reduce((sum, n) => sum + threadCountOf(resolveGroupConfig(n, globals, properties)), 0);
}

// ---------------------------------------------------------------------------
// Run lifecycle
// ---------------------------------------------------------------------------

/** A transaction-controller parent step without generateParentSample: not a sample (D-1). */
function isTransactionParent(step: StepResult): boolean {
  return (step as { transactionParent?: boolean }).transactionParent === true;
}

/**
 * Counting rule (D-1, C-8): totalTests counts samples, that is recorded steps that are not a
 * transaction-controller parent, not skipped and not the synthetic `run` step. passed and
 * failed count samples; skipped and transactions (TC parents) are reported separately.
 */
function totals(run: PlanRun): { totalTests: number; passed: number; failed: number; skipped: number; transactions?: number } {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let samples = 0;
  let transactions = 0;
  for (const step of run.steps) {
    if (step.type === 'run') continue;
    if (isTransactionParent(step)) {
      transactions++;
      continue;
    }
    if (step.status === 'skipped') {
      skipped++;
      continue;
    }
    samples++;
    if (step.status === 'passed') passed++;
    else if (step.status === 'failed') failed++;
  }
  return { totalTests: samples, passed, failed, skipped, ...(transactions > 0 ? { transactions } : {}) };
}

function resultStatus(run: PlanRun): 'success' | 'failed' | 'cancelled' | 'error' {
  if (run.status === 'cancelled') return 'cancelled';
  if (run.error) return 'error';
  const count = totals(run);
  return count.failed === 0 && count.passed > 0 ? 'success' : 'failed';
}

/** Why a finished run's result is not success; undefined for a success or a running run. */
function resultReason(run: PlanRun): string | undefined {
  if (run.status === 'running') return undefined;
  const result = resultStatus(run);
  if (result === 'success') return undefined;
  if (result === 'cancelled') return 'The run was cancelled';
  if (result === 'error') return run.error ?? 'The run stopped with an error';
  const count = totals(run);
  if (count.failed > 0) return `${count.failed} of ${count.totalTests} steps failed`;
  if (count.skipped > 0 || count.totalTests > 0) return 'No step passed: every step was skipped or disabled';
  return 'No step ran';
}

const REPORT_STATUS = { success: 'success', failed: 'failed', cancelled: 'aborted', error: 'error' } as const;

/**
 * Steps for reports. A run that did not succeed but has no failed step (cancelled,
 * stopped by an error outside a sampler, nothing passed) gets one run-level error
 * step, so JUnit and CSV readers do not see it as green. run.steps is not changed.
 */
function reportSteps(run: PlanRun): StepResult[] {
  const result = resultStatus(run);
  if (result === 'success') return run.steps;
  if (result === 'failed' && run.steps.some((s) => s.status === 'failed' || s.status === 'error')) return run.steps;
  const at = run.endTime ?? new Date();
  const message = resultReason(run) ?? 'The run did not succeed';
  return [...run.steps, {
    id: 'run',
    name: result === 'cancelled' ? 'Run cancelled' : 'Run outcome',
    type: 'run',
    status: 'error',
    startTime: at,
    endTime: at,
    duration: 0,
    assertions: [],
    error: { message, type: result === 'cancelled' ? 'RunCancelled' : 'RunError' },
    metrics: { startTime: at },
    logs: [],
  }];
}

async function execute(run: PlanRun, plan: Record<string, unknown>, variables: Record<string, string>): Promise<void> {
  emit(run, { type: 'execution:started', executionId: run.executionId, planName: run.planName, planVersion: run.planVersion });
  // Validator warnings from the execute route, so CLI and MCP users see them without validate.
  for (const warning of run.planWarnings) emit(run, { type: 'log', level: 'warn', message: `Plan check: ${warning}` });
  try {
    const nodes = (Array.isArray(plan.nodes) ? plan.nodes : []) as PlanNode[];
    run.dataSources = collectDataSources(nodes);
    const globals = resolveVariables(plan.variables, variables);
    // Plan variable values are evaluated once, in order, before any thread starts (JMeter UDVs).
    // Substitution is single-pass, so a value is never parsed again later.
    const udvCtx: FunctionContext = { vars: globals, properties: run.properties, threadNum: 0 };
    for (const [name, value] of Object.entries(globals)) {
      if (typeof value === 'string' && !name.startsWith('variables.')) setVariable(globals, name, resolveString(value, udvCtx));
    }
    const top = splitScope(nodes);
    // Plan-level user-defined variables are read once, before any thread starts (JMeter behaviour).
    const bootstrap: ThreadState = {
      run, name: 'plan', group: 'plan', num: 0, vars: globals, cookies: new Map(), iteration: 0, state: new Map(),
      lastSampleOk: true, lastSampleStart: 0, stopped: false, onSampleError: 'continue',
    };
    applyConfigElements(bootstrap, top.scope.config.filter((c) => c.type === 'user-defined-variables'));
    // settings.stopOnError may be "true" or ${__P(stop,true)}: read it once the values are known.
    run.stopOnError = isTrue(resolveString(String(run.stopOnErrorSetting ?? ''), udvCtx));
    // The thread limit is checked on the values the groups will use: after ${...}, __P() and
    // plan variables are resolved, before any group starts.
    const threadCount = countThreads(nodes, globals, run.properties);
    if (threadCount > MAX_THREADS) {
      throw new Error(`The plan asks for ${threadCount} threads; the limit is ${MAX_THREADS}`);
    }
    const planScope = {
      config: top.scope.config.filter((c) => c.type !== 'user-defined-variables'),
      scope: top.scope,
    };

    const groups = top.executables.filter((n) => THREAD_GROUPS.has(n.type ?? ''));
    const loose = top.executables.filter((n) => !THREAD_GROUPS.has(n.type ?? ''));
    let groupIndex = 0;
    const runGroups = async (list: PlanNode[], parallel: boolean) => {
      const active = list.filter((g) => {
        if (g.enabled === false) {
          recordSkipped(bootstrap, g);
          return false;
        }
        return true;
      });
      const indexed = active.map((g) => ({ g, index: ++groupIndex }));
      if (parallel) {
        const results = await Promise.allSettled(indexed.map(({ g, index }) => runThreadGroup(run, g, index, globals, planScope)));
        const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
        if (failure) throw failure.reason;
      } else {
        for (const { g, index } of indexed) await runThreadGroup(run, g, index, globals, planScope);
      }
    };

    let mainError: unknown;
    try {
      // Samplers outside any thread group run first, in one thread (TestCraft plans).
      if (loose.length > 0) {
        await runThreadGroup(run, { id: 'plan', name: run.planName, type: 'thread-group', config: { threads: 1, loops: 1 }, children: loose }, ++groupIndex, globals, planScope);
      }
      await runGroups(groups.filter((g) => g.type === 'setup-thread-group'), false);
      await runGroups(groups.filter((g) => g.type === 'thread-group'), true);
    } catch (err) {
      mainError = err;
    }
    // Teardown groups release what setup created (containers, test data), so they also run
    // after a cancel, a stop-on-error or a failed setup. They get a fresh abort controller:
    // a repeated cancel only logs; a cancel with force: true stops the teardown itself.
    const teardown = groups.filter((g) => g.type === 'teardown-thread-group');
    if (teardown.length > 0 && run.forceStop) {
      emit(run, { type: 'log', level: 'warn', message: 'Teardown thread groups were not run (force cancel)' });
    } else if (teardown.length > 0) {
      if (run.abort.signal.aborted) {
        emit(run, { type: 'log', level: 'info', message: 'Running teardown thread groups after the stop' });
        run.abort = new AbortController();
      }
      run.phase = 'teardown';
      try {
        await runGroups(teardown, false);
      } catch (err) {
        mainError ??= err;
      }
    }
    if (mainError) throw mainError;

    run.endTime = new Date();
    run.status = 'completed';
  } catch (err) {
    run.endTime = new Date();
    if (err instanceof Cancelled) {
      // Stopped by "stop on error": the run completed with a failure.
      run.status = 'completed';
    } else {
      run.status = 'failed';
      run.error = err instanceof Error ? err.message : String(err);
      logger.error({ err, executionId: run.executionId }, 'Plan run failed');
      emit(run, { type: 'execution:error', executionId: run.executionId, error: run.error });
    }
  }
  if (run.shared.get('cancelRequested')) run.status = 'cancelled';
  if (run.hostErrors > 0 && !run.error) {
    // The failures describe the API host, not the system under test: the result is error.
    const code = run.hostErrorCode ?? 'EMFILE';
    emit(run, { type: 'log', level: 'warn', message: `Host resource limit reached on the TestCraft server (${code}); ${run.hostErrors} steps could not send their request` });
    run.error = `Host resource limit reached on the TestCraft server (${code}): ${run.hostErrors} steps could not send their request; the results do not describe the system under test`;
  }
  releaseContainers(run.executionId);
  run.finalized = true;
  emit(run, {
    type: 'execution:completed',
    executionId: run.executionId,
    status: resultStatus(run),
    reason: resultReason(run),
    planVersion: run.planVersion,
    ...totals(run),
    duration: (run.endTime ?? new Date()).getTime() - run.startTime.getTime(),
    error: run.error,
  });
  run.listeners.clear();
  run.shared.clear();
  try {
    recordPlanRun(run.executionId, {
      planName: run.planName,
      planId: run.planId,
      planVersion: run.planVersion,
      steps: reportSteps(run),
      status: REPORT_STATUS[resultStatus(run)],
      startTime: run.startTime,
      endTime: run.endTime ?? new Date(),
      environment: run.environment,
      logs: runLogs(run),
    });
  } catch (err) {
    logger.warn({ err, executionId: run.executionId }, 'Could not record plan run for reports');
  }
  // A finished run keeps its steps; its node events (which hold every output a second time)
  // are dropped. Late subscribers get start, logs, errors and the completed event.
  run.events = run.events.filter((e) => e.type !== 'node:started' && e.type !== 'node:completed');
  // Step outputs are most of what a finished run keeps; store the long ones compressed.
  const recorded = getExecutionData(run.executionId)?.steps;
  packOutputs(recorded ? [run.steps, recorded] : [run.steps]);
  evictFinishedRuns();
}

/** Step outputs of a finished run at least this long are kept compressed. */
const PACK_MIN_CHARS = 512;
/** Steps packed per event-loop turn, so a large run does not block the API. */
const PACK_BATCH = 500;

/** Where a packed step keeps its compressed output (one byte per character, latin1). */
const PACKED = Symbol('packedOutput');

// One getter and setter for all packed steps, so the copies share one hidden class.
function readPacked(this: Record<symbol, string>): string {
  return inflateRawSync(Buffer.from(this[PACKED], 'latin1')).toString('utf8');
}
function writePacked(this: object, value: unknown): void {
  Object.defineProperty(this, 'output', { value, enumerable: true, configurable: true, writable: true });
}

/**
 * Compress the long outputs of a finished run's steps. Each such step is replaced, in every
 * given list (the run's steps and the reports store's list of the same objects), by a copy
 * whose `output` is an enumerable getter that inflates the text on each read. Status, reports,
 * exports, spread and JSON see the same text. A copy, not a getter on the original object:
 * changing a data property to a getter turns the object into a large dictionary object.
 */
export function packOutputs(lists: StepResult[][], from = 0): void {
  const steps = lists[0];
  const end = Math.min(steps.length, from + PACK_BATCH);
  for (let i = from; i < end; i++) {
    const step = steps[i];
    const copy = packedCopy(step);
    if (!copy) continue;
    for (const list of lists) if (list[i] === step) list[i] = copy;
  }
  if (end < steps.length) setImmediate(() => packOutputs(lists, end));
}

function packedCopy(step: StepResult): StepResult | undefined {
  const text = step.output;
  // Lone surrogates (a cut at 2000 characters can split a pair) would not survive UTF-8.
  if (typeof text !== 'string' || text.length < PACK_MIN_CHARS || /\p{Cs}/u.test(text)) return undefined;
  const packed = deflateRawSync(text, { level: 1 });
  if (packed.length > text.length * 0.75) return undefined; // compresses badly: keep the text
  const copy: Record<string | symbol, unknown> = {};
  for (const key of Object.keys(step)) {
    if (key === 'output') Object.defineProperty(copy, 'output', { get: readPacked, set: writePacked, enumerable: true, configurable: true });
    else copy[key] = (step as unknown as Record<string, unknown>)[key];
  }
  Object.defineProperty(copy, PACKED, { value: packed.toString('latin1') });
  return copy as unknown as StepResult;
}

/**
 * Keep at most MAX_RUNS runs and MAX_KEPT_STEPS steps over all finished runs: the oldest
 * finished runs go first, from here and from the reports store. A running run is never removed.
 */
function evictFinishedRuns(): void {
  let keptSteps = 0;
  for (const run of runs.values()) if (run.status !== 'running') keptSteps += run.steps.length;
  for (const [id, old] of runs) {
    if (keptSteps <= MAX_KEPT_STEPS && runs.size <= MAX_RUNS) break;
    if (old.status === 'running') continue;
    keptSteps -= old.steps.length;
    runs.delete(id);
    forgetRecordedRun(id);
  }
}

/**
 * Start a plan run in the background.
 */
export function startPlanRun(
  executionId: string,
  plan: Record<string, unknown>,
  options: {
    environment?: string;
    variables?: Record<string, string>;
    planId?: string;
    planVersion?: number;
    planWarnings?: string[];
    /** True only for callers with the admin scope (dev mode included). */
    allowAppDatabase?: boolean;
  } = {}
): void {
  const copy = structuredClone(plan) as Record<string, unknown>;
  const nodes = (Array.isArray(copy.nodes) ? copy.nodes : []) as PlanNode[];
  assignIds(nodes, 'n', new Set());
  const settings = (copy.settings ?? {}) as Record<string, unknown>;
  const run: PlanRun = {
    executionId,
    planId: options.planId,
    planVersion: options.planVersion,
    planName: String(copy.name ?? 'Unnamed plan'),
    environment: options.environment ?? 'default',
    status: 'running',
    startTime: new Date(),
    events: [],
    listeners: new Set(),
    steps: [],
    stepCounter: 0,
    abort: new AbortController(),
    // A literal true works at once; strings and ${...} are resolved in execute().
    stopOnError: settings.stopOnError === true,
    stopOnErrorSetting: settings.stopOnError,
    properties: { ...(options.variables ?? {}) },
    shared: new Map(),
    skippedOnce: new Set(),
    warned: new Set(),
    dataSources: [],
    planWarnings: (options.planWarnings ?? []).map(String),
    hostErrors: 0,
    allowAppDatabase: options.allowAppDatabase === true,
    phase: 'main',
  };
  runs.set(executionId, run);
  evictFinishedRuns();
  setImmediate(() => {
    void execute(run, copy, options.variables ?? {});
  });
}

/**
 * Ask a running plan to stop. The first cancel stops the main phase; teardown thread groups
 * still run. A later cancel only logs, so a repeated request does not stop the teardown;
 * `force: true` stops the teardown too (or keeps it from starting).
 * Returns 'teardown' while teardown runs (or will run), 'cancelling' otherwise, and false for
 * an unknown or finished run.
 */
export function cancelPlanRun(executionId: string, options: { force?: boolean } = {}): 'cancelling' | 'teardown' | false {
  const run = runs.get(executionId);
  if (!run || run.status !== 'running') return false;
  const force = options.force === true;
  if (!run.shared.get('cancelRequested')) {
    run.shared.set('cancelRequested', true);
    // The main phase is over: a plain cancel lets the teardown finish (D4); only force stops it.
    if (run.phase === 'teardown' && !force) {
      emit(run, { type: 'log', level: 'warn', message: 'Cancel requested; teardown keeps running (send force: true to stop it)' });
      return 'teardown';
    }
    if (force) run.forceStop = true;
    emit(run, { type: 'log', level: 'warn', message: force ? 'Cancel requested (force: teardown is not run)' : 'Cancel requested' });
    run.abort.abort();
    return 'cancelling';
  }
  if (force) {
    if (!run.forceStop) {
      run.forceStop = true;
      emit(run, { type: 'log', level: 'warn', message: run.phase === 'teardown' ? 'Force cancel: stopping the teardown' : 'Force cancel: teardown is not run' });
    }
    run.abort.abort();
    return 'cancelling';
  }
  const inTeardown = run.phase === 'teardown' && !run.forceStop;
  emit(run, { type: 'log', level: 'info', message: inTeardown ? 'Cancel already requested; teardown keeps running (send force: true to stop it)' : 'Cancel already requested' });
  return inTeardown ? 'teardown' : 'cancelling';
}

/**
 * Cancel every running plan and wait until they end (teardown groups included), at most
 * `timeoutMs`. Used on API shutdown so containers started by a plan are not left running.
 * Returns the number of runs that were still running when the wait ended.
 */
export async function stopAllPlanRuns(timeoutMs: number): Promise<number> {
  const running = [...runs.values()].filter((run) => run.status === 'running');
  for (const run of running) cancelPlanRun(run.executionId);
  const until = Date.now() + timeoutMs;
  while (Date.now() < until && running.some((run) => run.status === 'running')) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return running.filter((run) => run.status === 'running').length;
}

export function isPlanRun(executionId: string): boolean {
  return runs.has(executionId);
}

/** True while the run exists and has not finished. */
export function isPlanRunRunning(executionId: string): boolean {
  return runs.get(executionId)?.status === 'running';
}

/** The number of plan runs that are running now. */
export function runningPlanCount(): number {
  let count = 0;
  for (const run of runs.values()) if (run.status === 'running') count++;
  return count;
}

/**
 * Remove a finished run from the run list and from the reports store.
 * Returns false for a running run (nothing is removed) or an unknown id.
 */
export function forgetPlanRun(executionId: string): boolean {
  const run = runs.get(executionId);
  if (run?.status === 'running') return false;
  runs.delete(executionId);
  forgetRecordedRun(executionId);
  return run !== undefined;
}

/**
 * Send every recorded event to `listener`, then every new event.
 * Returns a function that removes the listener, or undefined for an unknown run.
 */
export function subscribeToPlanRun(
  executionId: string,
  listener: (event: PlanRunEvent) => void
): (() => void) | undefined {
  const run = runs.get(executionId);
  if (!run) return undefined;
  for (const event of [...run.events]) listener(event);
  if (run.status === 'running') run.listeners.add(listener);
  return () => {
    run.listeners.delete(listener);
  };
}

/** Distinct warn and error log messages of a run (at most 20), so API, CLI and MCP clients see them. */
function runWarnings(run: PlanRun): string[] {
  const seen = new Set<string>();
  for (const event of run.events) {
    if (event.type === 'log' && (event.level === 'warn' || event.level === 'error') && typeof event.message === 'string') {
      seen.add(event.message);
      if (seen.size >= 20) break;
    }
  }
  return [...seen];
}

/** Run warnings as report log entries (JSON logs, HTML log section, JUnit system-out, Markdown Warnings). */
function runLogs(run: PlanRun): LogEntry[] {
  const at = run.endTime ?? new Date();
  return runWarnings(run).map((message) => ({ timestamp: at, level: 'warn', message }));
}

export function getPlanRunStatus(executionId: string): Record<string, unknown> | undefined {
  const run = runs.get(executionId);
  if (!run) return undefined;
  return {
    executionId,
    planId: run.planId,
    planVersion: run.planVersion,
    planName: run.planName,
    environment: run.environment,
    status: run.status,
    result: run.status === 'running' ? undefined : resultStatus(run),
    reason: resultReason(run),
    error: run.error,
    warnings: runWarnings(run),
    ...totals(run),
    duration: (run.endTime ?? new Date()).getTime() - run.startTime.getTime(),
    startTime: run.startTime,
    endTime: run.endTime,
    results: run.steps.map((step) => ({
      nodeId: step.id,
      nodeName: step.name,
      nodeType: step.type,
      status: step.status,
      duration: step.duration,
      responseTime: step.metrics.responseTime,
      error: step.error?.message,
      assertions: step.assertions,
      output: step.output,
      ...(isTransactionParent(step) ? { transactionParent: true } : {}),
    })),
  };
}

export function listPlanRuns(): Array<Record<string, unknown>> {
  return [...runs.values()]
    .sort((a, b) => b.startTime.getTime() - a.startTime.getTime())
    .map((run) => ({
      executionId: run.executionId,
      planId: run.planId,
      planVersion: run.planVersion,
      planName: run.planName,
      status: run.status,
      result: run.status === 'running' ? undefined : resultStatus(run),
      reason: resultReason(run),
      startTime: run.startTime,
      endTime: run.endTime,
      ...totals(run),
    }));
}

/**
 * Returns the report text, `undefined` for an unknown run, or `null` while the run is in progress.
 */
export function getPlanRunReport(executionId: string, format: ReportFormat): string | null | undefined {
  const run = runs.get(executionId);
  if (!run) return undefined;
  if (run.status === 'running' || !run.endTime) return null;
  const report = buildExecutionReport(executionId, run.planName, reportSteps(run), {
    status: REPORT_STATUS[resultStatus(run)],
    environment: run.environment,
    startTime: run.startTime,
    endTime: run.endTime,
    logs: runLogs(run),
  });
  return new ReportGenerator().generate(report, format);
}
