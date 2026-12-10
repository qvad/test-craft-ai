/**
 * Events of the run stream (WebSocket /api/v1/executions/:id/stream) and a
 * pure reducer that folds them into what the editor shows.
 */

import type { PlanRunStatus as ServerRunStatus } from '../api/api-types';

export interface AssertionOutcome {
  name: string;
  passed: boolean;
  message?: string;
}

export interface StepRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface StepResponse {
  statusCode: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
}

export type StepStatus = 'passed' | 'failed' | 'skipped';

export type ExecutionEvent =
  | { type: 'execution:started'; executionId: string; planName: string }
  | {
      type: 'node:started';
      nodeId: string;
      sourceNodeId: string;
      nodeName: string;
      nodeType: string;
      thread: string;
      iteration: number;
    }
  | {
      type: 'node:completed';
      nodeId: string;
      sourceNodeId: string;
      nodeName: string;
      nodeType: string;
      thread: string;
      status: StepStatus;
      duration: number;
      responseTime?: number;
      error?: string;
      assertions: AssertionOutcome[];
      output?: string;
      extractedVariables?: Record<string, unknown>;
      request?: StepRequest;
      response?: StepResponse;
      /** A sub-result of a transaction parent sample: not counted as a step. */
      subResult?: boolean;
      /** The parent sample of a transaction controller: not counted as a step. */
      transactionParent?: boolean;
      /** A sub-result sent again as a top-level step: counted, not shown twice. */
      promoted?: boolean;
    }
  | { type: 'log'; level: string; message: string; sourceNodeId?: string; thread?: string }
  | {
      type: 'execution:completed';
      executionId: string;
      status: 'success' | 'failed' | 'cancelled' | 'error';
      reason?: string;
      planVersion?: number;
      error?: string;
      totalTests: number;
      passed: number;
      failed: number;
      skipped: number;
      duration: number;
    }
  | { type: 'execution:error'; executionId: string; error: string };

export type StepCompletedEvent = Extract<ExecutionEvent, { type: 'node:completed' }>;

/** One executed step (a node run on one thread in one iteration). */
export interface ExecutionStep extends StepCompletedEvent {
  /** Order of completion, used as a stable row key. */
  seq: number;
}

export type RunStatus =
  | 'idle'
  | 'starting'
  | 'running'
  | 'reconnecting'
  | 'cancelling'
  | 'success'
  | 'failed'
  | 'cancelled'
  | 'error';

/** Status of a tree node, aggregated over all its steps. */
export type NodeRunStatus = 'running' | 'passed' | 'failed' | 'skipped';

export interface RunLog {
  seq: number;
  level: string;
  message: string;
  sourceNodeId?: string;
  thread?: string;
}

export interface RunSummary {
  status: 'success' | 'failed' | 'cancelled' | 'error';
  totalTests: number;
  passed: number;
  failed: number;
  skipped: number;
  duration: number;
}

/** Live step counters, kept apart from the capped step list (A-12). */
export interface RunCounts {
  passed: number;
  failed: number;
  skipped: number;
}

export interface RunState {
  executionId: string | null;
  planName: string;
  status: RunStatus;
  /** The last MAX_STEPS steps. */
  steps: ExecutionStep[];
  /** True when older steps were dropped from `steps`. */
  stepsCapped: boolean;
  /** Counts of every step, also the dropped ones; the final totals after the run. */
  counts: RunCounts;
  /** Steps received on the stream (sub-results and transaction parents not included). */
  received: number;
  /** Steps started but not completed, keyed by step nodeId. */
  openSteps: Record<string, string>;
  /** Per source node: counts of step outcomes. */
  nodeCounts: Record<string, RunCounts>;
  logs: RunLog[];
  summary: RunSummary | null;
  /** Why the result is not success (from execution:completed). */
  reason: string | null;
  planVersion: number | null;
  error: string | null;
}

export const MAX_STEPS = 5000;
export const MAX_LOGS = 5000;

export function initialRunState(): RunState {
  return {
    executionId: null,
    planName: '',
    status: 'idle',
    steps: [],
    stepsCapped: false,
    counts: { passed: 0, failed: 0, skipped: 0 },
    received: 0,
    openSteps: {},
    nodeCounts: {},
    logs: [],
    summary: null,
    reason: null,
    planVersion: null,
    error: null,
  };
}

let seq = 0;
function nextSeq(): number {
  seq += 1;
  return seq;
}

const KNOWN_EVENTS = new Set(['execution:started', 'node:started', 'node:completed', 'log', 'execution:completed', 'execution:error']);

/** Applies one event to a state whose arrays and maps are private copies. */
function applyInPlace(state: RunState, event: ExecutionEvent): void {
  switch (event.type) {
    case 'execution:started':
      state.executionId = event.executionId;
      state.planName = event.planName;
      if (state.status !== 'cancelling') state.status = 'running';
      return;

    case 'node:started':
      state.openSteps[event.nodeId] = event.sourceNodeId;
      return;

    case 'node:completed': {
      delete state.openSteps[event.nodeId];
      if (!event.subResult && !event.transactionParent) {
        state.counts = { ...state.counts, [event.status]: state.counts[event.status] + 1 };
        state.received += 1;
      }
      if (event.promoted) return; // shown already as a sub-result
      const counts = state.nodeCounts[event.sourceNodeId] ?? { passed: 0, failed: 0, skipped: 0 };
      state.nodeCounts[event.sourceNodeId] = { ...counts, [event.status]: counts[event.status] + 1 };
      const { type: _type, ...step } = event;
      state.steps.push({ type: 'node:completed', ...step, seq: nextSeq() });
      return;
    }

    case 'log':
      state.logs.push({ seq: nextSeq(), level: event.level, message: event.message, sourceNodeId: event.sourceNodeId, thread: event.thread });
      return;

    case 'execution:completed':
      state.status = event.status;
      state.openSteps = {};
      state.reason = event.reason ?? null;
      state.planVersion = event.planVersion ?? state.planVersion;
      if (event.error) state.error = event.error;
      state.counts = { passed: event.passed, failed: event.failed, skipped: event.skipped };
      state.summary = {
        status: event.status,
        totalTests: event.totalTests,
        passed: event.passed,
        failed: event.failed,
        skipped: event.skipped,
        duration: event.duration,
      };
      return;

    case 'execution:error':
      // The server sends execution:completed after it; the run is not over yet.
      state.error = event.error;
      return;
  }
}

/**
 * Folds a batch of events into the state with one copy of each list, so a
 * live run with thousands of steps does not copy the step list per event.
 */
export function reduceRunEvents(state: RunState, events: ExecutionEvent[]): RunState {
  const known = events.filter((e) => KNOWN_EVENTS.has(e?.type));
  if (known.length === 0) return state;
  const next: RunState = {
    ...state,
    steps: state.steps.slice(),
    logs: state.logs.slice(),
    openSteps: { ...state.openSteps },
    nodeCounts: { ...state.nodeCounts },
  };
  for (const event of known) applyInPlace(next, event);
  if (next.steps.length > MAX_STEPS) {
    next.steps.splice(0, next.steps.length - MAX_STEPS);
    next.stepsCapped = true;
  }
  if (next.logs.length > MAX_LOGS) next.logs.splice(0, next.logs.length - MAX_LOGS);
  return next;
}

export function reduceRunEvent(state: RunState, event: ExecutionEvent): RunState {
  return reduceRunEvents(state, [event]);
}

/**
 * Fills the step list from GET /executions/:id when the stream did not
 * deliver every step (the server keeps no node events of a finished run).
 */
export function applyRunStatus(state: RunState, status: ServerRunStatus): RunState {
  const results = status.results ?? [];
  const steps: ExecutionStep[] = [];
  const nodeCounts: Record<string, RunCounts> = {};
  const start = Math.max(0, results.length - MAX_STEPS);
  results.forEach((result, index) => {
    const sourceNodeId = result.sourceNodeId ?? '';
    if (sourceNodeId) {
      const counts = nodeCounts[sourceNodeId] ?? { passed: 0, failed: 0, skipped: 0 };
      nodeCounts[sourceNodeId] = { ...counts, [result.status]: counts[result.status] + 1 };
    }
    if (index < start) return;
    steps.push({
      type: 'node:completed',
      nodeId: result.nodeId,
      sourceNodeId,
      nodeName: result.nodeName,
      nodeType: result.nodeType,
      thread: result.thread ?? '',
      status: result.status,
      duration: result.duration,
      responseTime: result.responseTime,
      error: result.error,
      assertions: result.assertions ?? [],
      output: result.output,
      seq: nextSeq(),
    });
  });
  return { ...state, steps, stepsCapped: start > 0, nodeCounts };
}

/** Builds the end state of a run from GET /executions/:id (used when the stream is gone). */
export function finishFromRunStatus(state: RunState, status: ServerRunStatus): RunState {
  const result = status.result ?? (status.status === 'cancelled' ? 'cancelled' : status.status === 'completed' ? 'success' : 'failed');
  const ended: RunState = {
    ...state,
    executionId: status.executionId,
    planName: status.planName || state.planName,
    status: result,
    openSteps: {},
    reason: status.reason ?? null,
    planVersion: status.planVersion ?? state.planVersion,
    error: status.error ?? state.error,
    counts: { passed: status.passed, failed: status.failed, skipped: status.skipped },
    summary: {
      status: result,
      totalTests: status.totalTests,
      passed: status.passed,
      failed: status.failed,
      skipped: status.skipped,
      duration: status.duration,
    },
  };
  return applyRunStatus(ended, status);
}

/** True when the stream delivered fewer steps than the run recorded. */
export function missesSteps(state: RunState): boolean {
  const summary = state.summary;
  if (!summary) return false;
  return state.received < summary.passed + summary.failed + summary.skipped;
}

/**
 * Status per tree node id: failed if any step failed, running while a step
 * is open, passed if steps passed, skipped if every step was skipped.
 */
export function nodeStatuses(state: RunState): Record<string, NodeRunStatus> {
  const result: Record<string, NodeRunStatus> = {};
  for (const [sourceNodeId, counts] of Object.entries(state.nodeCounts)) {
    if (counts.failed > 0) result[sourceNodeId] = 'failed';
    else if (counts.passed > 0) result[sourceNodeId] = 'passed';
    else result[sourceNodeId] = 'skipped';
  }
  for (const sourceNodeId of Object.values(state.openSteps)) {
    if (result[sourceNodeId] !== 'failed') result[sourceNodeId] = 'running';
  }
  return result;
}

export function isTerminal(status: RunStatus): boolean {
  return status === 'success' || status === 'failed' || status === 'cancelled' || status === 'error';
}
