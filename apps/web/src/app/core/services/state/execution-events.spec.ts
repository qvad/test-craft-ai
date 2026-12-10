import {
  ExecutionEvent,
  MAX_LOGS,
  MAX_STEPS,
  RunState,
  StepCompletedEvent,
  applyRunStatus,
  finishFromRunStatus,
  initialRunState,
  isTerminal,
  missesSteps,
  nodeStatuses,
  reduceRunEvent,
  reduceRunEvents,
} from './execution-events';

function reduceAll(events: ExecutionEvent[], start: RunState = initialRunState()): RunState {
  return events.reduce(reduceRunEvent, start);
}

function started(nodeId: string, sourceNodeId: string, thread = 'T-1'): ExecutionEvent {
  return { type: 'node:started', nodeId, sourceNodeId, nodeName: sourceNodeId, nodeType: 'http-request', thread, iteration: 0 };
}

function completed(nodeId: string, sourceNodeId: string, status: StepCompletedEvent['status'], extra: Partial<StepCompletedEvent> = {}): ExecutionEvent {
  return {
    type: 'node:completed',
    nodeId,
    sourceNodeId,
    nodeName: sourceNodeId,
    nodeType: 'http-request',
    thread: 'T-1',
    status,
    duration: 12,
    assertions: [],
    ...extra,
  };
}

describe('execution-events', () => {
  it('execution:started sets id, plan name and running', () => {
    const s = reduceAll([{ type: 'execution:started', executionId: 'e1', planName: 'Plan' }]);
    expect(s.executionId).toBe('e1');
    expect(s.planName).toBe('Plan');
    expect(s.status).toBe('running');
  });

  it('keeps cancelling when the started event arrives after a stop request', () => {
    const s = reduceAll([{ type: 'execution:started', executionId: 'e1', planName: 'P' }], { ...initialRunState(), status: 'cancelling' });
    expect(s.status).toBe('cancelling');
  });

  it('records completed steps with request, response and assertions', () => {
    const s = reduceAll([
      started('s1', 'req'),
      completed('s1', 'req', 'failed', {
        error: 'status 500',
        assertions: [{ name: 'code', passed: false, message: 'expected 200' }],
        request: { method: 'GET', url: 'http://x', headers: {} },
        response: { statusCode: 500, statusText: 'ERR', headers: {}, body: 'boom' },
      }),
    ]);
    expect(s.steps).toHaveLength(1);
    expect(s.steps[0].error).toBe('status 500');
    expect(s.steps[0].response?.statusCode).toBe(500);
    expect(s.steps[0].assertions[0].passed).toBe(false);
    expect(s.openSteps).toEqual({});
  });

  it('gives steps increasing seq numbers', () => {
    const s = reduceAll([completed('a', 'n', 'passed'), completed('b', 'n', 'passed')]);
    expect(s.steps[1].seq).toBeGreaterThan(s.steps[0].seq);
  });

  describe('nodeStatuses (aggregated by sourceNodeId)', () => {
    it('is running while a step is open', () => {
      expect(nodeStatuses(reduceAll([started('s1', 'req')]))).toEqual({ req: 'running' });
    });

    it('is passed when every step passed', () => {
      const s = reduceAll([completed('s1', 'req', 'passed'), completed('s2', 'req', 'passed')]);
      expect(nodeStatuses(s)).toEqual({ req: 'passed' });
    });

    it('is failed when any step on any thread failed, even while another runs', () => {
      const s = reduceAll([completed('s1', 'req', 'passed'), completed('s2', 'req', 'failed'), started('s3', 'req', 'T-2')]);
      expect(nodeStatuses(s)).toEqual({ req: 'failed' });
    });

    it('is skipped when every step was skipped', () => {
      expect(nodeStatuses(reduceAll([completed('s1', 'req', 'skipped')]))).toEqual({ req: 'skipped' });
    });

    it('passed wins over skipped', () => {
      const s = reduceAll([completed('s1', 'req', 'skipped'), completed('s2', 'req', 'passed')]);
      expect(nodeStatuses(s)).toEqual({ req: 'passed' });
    });

    it('tracks several nodes independently', () => {
      const s = reduceAll([completed('s1', 'a', 'passed'), completed('s2', 'b', 'failed'), started('s3', 'c')]);
      expect(nodeStatuses(s)).toEqual({ a: 'passed', b: 'failed', c: 'running' });
    });
  });

  it('collects logs and caps them', () => {
    let s = initialRunState();
    for (let i = 0; i < MAX_LOGS + 5; i++) {
      s = reduceRunEvent(s, { type: 'log', level: 'info', message: `m${i}` });
    }
    expect(s.logs).toHaveLength(MAX_LOGS);
    expect(s.logs[s.logs.length - 1].message).toBe(`m${MAX_LOGS + 4}`);
  });

  it('execution:completed sets the summary and clears open steps', () => {
    const s = reduceAll([
      started('s1', 'req'),
      { type: 'execution:completed', executionId: 'e1', status: 'failed', totalTests: 3, passed: 2, failed: 1, skipped: 0, duration: 900 },
    ]);
    expect(s.status).toBe('failed');
    expect(s.summary).toEqual({ status: 'failed', totalTests: 3, passed: 2, failed: 1, skipped: 0, duration: 900 });
    expect(s.openSteps).toEqual({});
    expect(isTerminal(s.status)).toBe(true);
  });

  it('execution:error records the error; execution:completed ends the run', () => {
    // Round 7 (A-12): the server sends execution:completed after execution:error.
    const s = reduceAll([
      { type: 'execution:started', executionId: 'e1', planName: 'p' },
      { type: 'execution:error', executionId: 'e1', error: 'executor crashed' },
    ]);
    expect(s.status).toBe('running');
    expect(s.error).toBe('executor crashed');
    const end = reduceRunEvent(s, {
      type: 'execution:completed', executionId: 'e1', status: 'error', error: 'executor crashed',
      totalTests: 0, passed: 0, failed: 0, skipped: 0, duration: 1,
    });
    expect(end.status).toBe('error');
    expect(end.error).toBe('executor crashed');
  });

  describe('r7-web round 7', () => {
    it('r7-web A-12: counters keep counting past the step cap; the list keeps the last MAX_STEPS', () => {
      const events: ExecutionEvent[] = [];
      for (let i = 0; i < MAX_STEPS + 10; i++) events.push(completed(`s${i}`, 'req', i % 2 ? 'failed' : 'passed'));
      const s = reduceRunEvents(initialRunState(), events);
      expect(s.steps).toHaveLength(MAX_STEPS);
      expect(s.stepsCapped).toBe(true);
      expect(s.counts.passed + s.counts.failed).toBe(MAX_STEPS + 10);
      expect(s.steps[s.steps.length - 1].nodeId).toBe(`s${MAX_STEPS + 9}`);
    });

    it('r7-web A-12: execution:completed sets the final counts', () => {
      const s = reduceAll([
        completed('s1', 'req', 'passed'),
        { type: 'execution:completed', executionId: 'e1', status: 'success', totalTests: 10000, passed: 10000, failed: 0, skipped: 3, duration: 1 },
      ]);
      expect(s.counts).toEqual({ passed: 10000, failed: 0, skipped: 3 });
    });

    it('r7-web A-13: keeps reason and planVersion from execution:completed', () => {
      const s = reduceAll([
        { type: 'execution:completed', executionId: 'e1', status: 'failed', reason: 'no step passed', planVersion: 4, totalTests: 0, passed: 0, failed: 0, skipped: 0, duration: 1 },
      ]);
      expect(s.reason).toBe('no step passed');
      expect(s.planVersion).toBe(4);
    });

    it('r7-web A-15: one batch gives the same state as one event at a time', () => {
      const events: ExecutionEvent[] = [
        { type: 'execution:started', executionId: 'e1', planName: 'p' },
        started('s1', 'req'),
        completed('s1', 'req', 'passed'),
        { type: 'log', level: 'info', message: 'hello' },
        completed('s2', 'req2', 'failed'),
      ];
      const batched = reduceRunEvents(initialRunState(), events);
      const single = reduceAll(events);
      const strip = (s: RunState) => ({ ...s, steps: s.steps.map(({ seq: _s, ...rest }) => rest), logs: s.logs.map(({ seq: _s, ...rest }) => rest) });
      expect(strip(batched)).toEqual(strip(single));
    });

    it('r7-web A-15: a batch of 5 000 events copies the step list once (fast)', () => {
      const events: ExecutionEvent[] = [];
      for (let i = 0; i < MAX_STEPS; i++) events.push(completed(`s${i}`, `n${i % 50}`, 'passed'));
      const startedAt = performance.now();
      let s = initialRunState();
      for (let i = 0; i < events.length; i += 100) s = reduceRunEvents(s, events.slice(i, i + 100));
      expect(s.steps).toHaveLength(MAX_STEPS);
      expect(performance.now() - startedAt).toBeLessThan(1000);
    });

    it('r7-web: sub-results and transaction parents are not counted; a promoted step is counted once', () => {
      const s = reduceAll([
        completed('s1', 'req', 'passed', { subResult: true }),
        completed('t1', 'tc', 'passed', { transactionParent: true }),
        completed('s1', 'req', 'passed', { promoted: true }),
      ]);
      expect(s.counts.passed).toBe(1);
      expect(s.received).toBe(1);
      expect(s.steps.map((x) => x.nodeId)).toEqual(['s1', 't1']);
    });

    it('r7-web A-11: missesSteps and applyRunStatus fill the steps from GET /executions/:id', () => {
      const ended = reduceAll([
        { type: 'execution:completed', executionId: 'e1', status: 'failed', totalTests: 2, passed: 1, failed: 1, skipped: 0, duration: 1 },
      ]);
      expect(missesSteps(ended)).toBe(true);
      const filled = applyRunStatus(ended, {
        executionId: 'e1', planName: 'p', status: 'completed', totalTests: 2, passed: 1, failed: 1, skipped: 0, duration: 1,
        results: [
          { nodeId: 'step-1', sourceNodeId: 'a', nodeName: 'A', nodeType: 'http-request', status: 'passed', duration: 1 },
          { nodeId: 'step-2', sourceNodeId: 'b', nodeName: 'B', nodeType: 'http-request', status: 'failed', duration: 1, error: 'boom' },
        ],
      });
      expect(filled.steps.map((x) => [x.nodeId, x.status, x.error])).toEqual([['step-1', 'passed', undefined], ['step-2', 'failed', 'boom']]);
      expect(nodeStatuses(filled)).toEqual({ a: 'passed', b: 'failed' });
      expect(filled.status).toBe('failed');
    });

    it('r7-web A-14: finishFromRunStatus builds the end state when the stream is gone', () => {
      const s = finishFromRunStatus(
        { ...initialRunState(), executionId: 'e1', status: 'reconnecting' },
        { executionId: 'e1', planName: 'p', status: 'cancelled', result: 'cancelled', reason: 'cancelled by user', totalTests: 1, passed: 1, failed: 0, skipped: 0, duration: 5, results: [] }
      );
      expect(s.status).toBe('cancelled');
      expect(s.reason).toBe('cancelled by user');
      expect(s.summary?.passed).toBe(1);
    });
  });

  it('ignores unknown events', () => {
    const before = initialRunState();
    expect(reduceRunEvent(before, { type: 'unknown' } as unknown as ExecutionEvent)).toBe(before);
  });

  it('isTerminal', () => {
    expect(['success', 'failed', 'cancelled', 'error'].every((s) => isTerminal(s as RunState['status']))).toBe(true);
    expect(['idle', 'starting', 'running', 'reconnecting', 'cancelling'].some((s) => isTerminal(s as RunState['status']))).toBe(false);
  });
});
