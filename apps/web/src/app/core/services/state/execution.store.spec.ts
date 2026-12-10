import { TestBed } from '@angular/core/testing';
import { ExecutionStore, RUNNING_PREFIX } from './execution.store';
import { TestPlanStore } from './test-plan.store';
import { ExecutionApiService } from '../api/execution-api.service';
import { PlansApiService } from '../api/plans-api.service';
import { SettingsService } from '../settings/settings.service';
import { ExecutionEvent } from './execution-events';

/** Minimal stand-in for a browser WebSocket. */
class FakeSocket {
  readyState = 1;
  onmessage: ((m: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  close = vi.fn(() => {
    this.readyState = 3;
  });
  emit(event: ExecutionEvent): void {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function completedEvent(sourceNodeId: string, nodeId = 's1', status: 'passed' | 'failed' | 'skipped' = 'passed'): ExecutionEvent {
  return {
    type: 'node:completed', nodeId, sourceNodeId, nodeName: 'r', nodeType: 'http-request',
    thread: 'T-1', status, duration: 10, assertions: []
  };
}

describe('ExecutionStore', () => {
  let store: ExecutionStore;
  let planStore: TestPlanStore;
  let socket: FakeSocket;
  let sockets: FakeSocket[];
  let api: Record<'execute' | 'cancel' | 'openStream' | 'getRun' | 'listRuns', ReturnType<typeof vi.fn>>;
  let plansApi: Record<'create' | 'list' | 'update', ReturnType<typeof vi.fn>>;

  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    sockets = [];
    api = {
      execute: vi.fn().mockResolvedValue({ executionId: 'e1', status: 'running', planName: 'Plan', streamUrl: '/api/v1/executions/e1/stream' }),
      cancel: vi.fn().mockResolvedValue({ executionId: 'e1', status: 'cancelling' }),
      openStream: vi.fn(() => {
        socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      }),
      getRun: vi.fn().mockResolvedValue({ executionId: 'e1', planName: 'Plan', status: 'running', totalTests: 0, passed: 0, failed: 0, skipped: 0, duration: 0 }),
      listRuns: vi.fn().mockResolvedValue([])
    };
    plansApi = {
      create: vi.fn().mockResolvedValue({ id: 'p1', name: 'Plan', version: 1, createdAt: new Date().toISOString() }),
      list: vi.fn().mockResolvedValue({ items: [], total: 0, page: 1, limit: 100, totalPages: 0 }),
      update: vi.fn().mockResolvedValue({ id: 'p1', name: 'Plan', version: 2, updatedAt: new Date().toISOString() })
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: ExecutionApiService, useValue: api },
        { provide: PlansApiService, useValue: plansApi }
      ]
    });
    store = TestBed.inject(ExecutionStore);
    planStore = TestBed.inject(TestPlanStore);
    await planStore.createPlan('Plan');
    const tg = planStore.addNode(planStore.rootNode()!.id, 'thread-group');
    planStore.addNode(tg, 'http-request');
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('starts idle', () => {
    expect(store.status()).toBe('idle');
    expect(store.canRun()).toBe(true);
    expect(store.canStop()).toBe(false);
  });

  it('cannot run without a plan', () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [{ provide: ExecutionApiService, useValue: api }] });
    expect(TestBed.inject(ExecutionStore).canRun()).toBe(false);
  });

  it('execute sends the unsaved tree as {plan, planId} and opens the stream', async () => {
    await store.execute();
    const request = api.execute.mock.calls[0][0];
    expect(request.planId).toBe('p1');
    expect(request.plan.name).toBe('Plan');
    expect(request.plan.nodes[0].type).toBe('thread-group');
    expect(request.plan.nodes[0].children[0].type).toBe('http-request');
    expect(request.plan.settings).toBeUndefined();
    expect(api.openStream).toHaveBeenCalledWith('/api/v1/executions/e1/stream');
    expect(store.status()).toBe('running');
    expect(store.executionId()).toBe('e1');
    expect(store.isExecuting()).toBe(true);
  });

  it('sends stopOnError when "Stop on first failure" is on', async () => {
    TestBed.inject(SettingsService).updateExecutionSettings({ stopOnFailure: true });
    await store.execute();
    expect(api.execute.mock.calls[0][0].plan.settings).toEqual({ stopOnError: true });
  });

  it('applies stream events and aggregates node status by sourceNodeId', async () => {
    await store.execute();
    const reqId = planStore.nodes().find((n) => n.type === 'http-request')!.id;
    socket.emit({ type: 'node:started', nodeId: 's1', sourceNodeId: reqId, nodeName: 'r', nodeType: 'http-request', thread: 'T-1', iteration: 0 });
    store.flushEvents();
    expect(store.nodeStatuses()[reqId]).toBe('running');
    socket.emit(completedEvent(reqId));
    store.flushEvents();
    expect(store.nodeStatuses()[reqId]).toBe('passed');
    expect(store.stepCounts()).toEqual({ passed: 1, failed: 0, skipped: 0, total: 1 });
  });

  it('closes the stream and shows the summary on execution:completed', async () => {
    await store.execute();
    socket.emit(completedEvent('x'));
    socket.emit({ type: 'execution:completed', executionId: 'e1', status: 'success', totalTests: 1, passed: 1, failed: 0, skipped: 0, duration: 50 });
    expect(store.status()).toBe('success');
    expect(store.summary()?.passed).toBe(1);
    expect(socket.close).toHaveBeenCalled();
    expect(store.isExecuting()).toBe(false);
  });

  it('reports an error when the stream closes and the server does not know the run', async () => {
    await store.execute();
    api.getRun.mockRejectedValueOnce({ status: 404, message: 'Execution not found' });
    socket.onclose?.();
    await flush();
    expect(store.status()).toBe('error');
    expect(store.error()).toContain('not on the server');
  });

  it('reports an error when the run cannot start', async () => {
    api.execute.mockRejectedValueOnce({ status: 400, message: 'Plan has no thread group' });
    await store.execute();
    expect(store.status()).toBe('error');
    expect(store.error()).toBe('Could not start the run: Plan has no thread group');
  });

  describe('stop', () => {
    it('calls cancel and waits for the stream to end the run', async () => {
      await store.execute();
      await store.stop();
      expect(api.cancel).toHaveBeenCalledWith('e1');
      expect(store.status()).toBe('cancelling');
      socket.emit({ type: 'execution:completed', executionId: 'e1', status: 'cancelled', totalTests: 0, passed: 0, failed: 0, skipped: 0, duration: 5 });
      expect(store.status()).toBe('cancelled');
    });

    it('ignores 409 (run already finished)', async () => {
      await store.execute();
      api.cancel.mockRejectedValueOnce({ status: 409, message: 'finished' });
      await store.stop();
      expect(store.error()).toBeNull();
    });

    it('returns to running and shows the error when cancel fails', async () => {
      await store.execute();
      api.cancel.mockRejectedValueOnce({ status: 500, message: 'boom' });
      await store.stop();
      await flush();
      expect(store.status()).toBe('running');
      expect(store.error()).toBe('Cancel failed: boom');
    });
  });

  it('clearExecution resets a finished run', async () => {
    await store.execute();
    socket.emit({ type: 'execution:error', executionId: 'e1', error: 'x' });
    socket.emit({ type: 'execution:completed', executionId: 'e1', status: 'error', error: 'x', totalTests: 0, passed: 0, failed: 0, skipped: 0, duration: 1 });
    store.clearExecution();
    expect(store.status()).toBe('idle');
    expect(store.steps()).toEqual([]);
  });

  it('has no pause or resume', () => {
    expect((store as unknown as Record<string, unknown>)['pause']).toBeUndefined();
    expect((store as unknown as Record<string, unknown>)['resume']).toBeUndefined();
  });

  describe('r7-web round 7', () => {
    it('r7-web A-10: Run on a saved plan without edits sends only { planId }', async () => {
      await planStore.savePlan();
      expect(planStore.isDirty()).toBe(false);
      await store.execute();
      expect(api.execute.mock.calls[0][0]).toEqual({ planId: 'p1' });
    });

    it('r7-web A-10: "Stop on first failure" sends the plan with stopOnError and the planId', async () => {
      await planStore.savePlan();
      TestBed.inject(SettingsService).updateExecutionSettings({ stopOnFailure: true });
      await store.execute();
      const request = api.execute.mock.calls[0][0];
      expect(request.planId).toBe('p1');
      expect(request.plan.settings).toEqual({ stopOnError: true });
    });

    it('r7-web A-11: reads the steps from GET /executions/:id when the stream delivered fewer', async () => {
      api.getRun.mockResolvedValue({
        executionId: 'e1', planName: 'Plan', status: 'completed', result: 'success', totalTests: 2, passed: 2, failed: 0, skipped: 0, duration: 9,
        results: [
          { nodeId: 'step-1', sourceNodeId: 'req', nodeName: 'A', nodeType: 'http-request', status: 'passed', duration: 4 },
          { nodeId: 'step-2', nodeName: 'B', nodeType: 'http-request', status: 'passed', duration: 5 }
        ]
      });
      await store.execute();
      socket.emit({ type: 'execution:completed', executionId: 'e1', status: 'success', totalTests: 2, passed: 2, failed: 0, skipped: 0, duration: 9 });
      expect(store.steps()).toHaveLength(0);
      await flush();
      expect(api.getRun).toHaveBeenCalledWith('e1');
      expect(store.steps().map((s) => s.nodeName)).toEqual(['A', 'B']);
      expect(store.nodeStatuses()['req']).toBe('passed');
      expect(store.stepCounts()).toEqual({ passed: 2, failed: 0, skipped: 0, total: 2 });
    });

    it('r7-web A-11: does not fetch the steps when the stream delivered them all', async () => {
      await store.execute();
      socket.emit(completedEvent('req'));
      socket.emit({ type: 'execution:completed', executionId: 'e1', status: 'success', totalTests: 1, passed: 1, failed: 0, skipped: 0, duration: 9 });
      await flush();
      expect(api.getRun).not.toHaveBeenCalled();
    });

    it('r7-web A-12: execution:error keeps the stream open; the final counts come from execution:completed', async () => {
      await store.execute();
      socket.emit(completedEvent('req', 's1'));
      socket.emit({ type: 'execution:error', executionId: 'e1', error: 'Step limit reached' });
      store.flushEvents();
      expect(socket.close).not.toHaveBeenCalled();
      expect(store.isExecuting()).toBe(true);
      socket.emit({ type: 'execution:completed', executionId: 'e1', status: 'error', error: 'Step limit reached', totalTests: 10000, passed: 10000, failed: 0, skipped: 0, duration: 9 });
      expect(store.status()).toBe('error');
      expect(store.stepCounts().passed).toBe(10000);
      expect(store.error()).toBe('Step limit reached');
      expect(socket.close).toHaveBeenCalled();
    });

    it('r7-web A-13: keeps the reason of the result', async () => {
      await store.execute();
      socket.emit({ type: 'execution:completed', executionId: 'e1', status: 'failed', reason: 'no step passed', totalTests: 0, passed: 0, failed: 0, skipped: 0, duration: 1 });
      expect(store.reason()).toBe('no step passed');
    });

    it('r7-web A-14: a dropped stream reconnects after 1 s and Stop works while reconnecting', async () => {
      vi.useFakeTimers();
      await store.execute();
      socket.onclose?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.status()).toBe('reconnecting');
      expect(store.canStop()).toBe(true);
      expect(store.error()).toBeNull();
      await vi.advanceTimersByTimeAsync(1000);
      expect(api.openStream).toHaveBeenCalledTimes(2);
      expect(api.openStream).toHaveBeenLastCalledWith('/api/v1/executions/e1/stream');
      socket.emit({ type: 'execution:started', executionId: 'e1', planName: 'Plan' });
      store.flushEvents();
      expect(store.status()).toBe('running');
      await store.stop();
      expect(api.cancel).toHaveBeenCalledWith('e1');
    });

    it('r7-web A-14: after 4 failed reconnects the store polls GET /executions/:id until the run ends', async () => {
      vi.useFakeTimers();
      await store.execute();
      for (const delay of [1000, 2000, 4000, 8000]) {
        socket.onclose?.();
        await vi.advanceTimersByTimeAsync(delay);
      }
      expect(api.openStream).toHaveBeenCalledTimes(5);
      socket.onclose?.();
      await vi.advanceTimersByTimeAsync(0);
      api.getRun.mockResolvedValue({ executionId: 'e1', planName: 'Plan', status: 'completed', result: 'success', totalTests: 1, passed: 1, failed: 0, skipped: 0, duration: 3, results: [] });
      await vi.advanceTimersByTimeAsync(2000);
      expect(api.openStream).toHaveBeenCalledTimes(5);
      expect(store.status()).toBe('success');
      expect(store.summary()?.passed).toBe(1);
    });

    it('r7-web A-14: Run offers Attach when a run of this plan is still running', async () => {
      await planStore.savePlan();
      api.listRuns.mockResolvedValue([{ executionId: 'e9', planId: 'p1', planName: 'Plan', status: 'running', startTime: 'x' }]);
      await store.execute();
      expect(api.execute).not.toHaveBeenCalled();
      expect(store.attachOffer()).toEqual({ executionId: 'e9' });
      store.acceptAttach();
      expect(api.openStream).toHaveBeenCalledWith('/api/v1/executions/e9/stream');
      expect(store.executionId()).toBe('e9');
      expect(store.canRun()).toBe(false);
      expect(store.canStop()).toBe(true);
    });

    it('r7-web A-14: Start another runs anyway', async () => {
      api.listRuns.mockResolvedValue([{ executionId: 'e9', planId: 'p1', planName: 'Plan', status: 'running', startTime: 'x' }]);
      await store.execute({ startAnother: true });
      expect(api.execute).toHaveBeenCalled();
    });

    it('r7-web A-14: remembers the running run per plan in sessionStorage until it ends', async () => {
      await store.execute();
      expect(sessionStorage.getItem(RUNNING_PREFIX + 'p1')).toBe('e1');
      socket.emit({ type: 'execution:completed', executionId: 'e1', status: 'success', totalTests: 0, passed: 0, failed: 0, skipped: 0, duration: 1 });
      expect(sessionStorage.getItem(RUNNING_PREFIX + 'p1')).toBeNull();
    });

    it('r7-web A-14: attaches to a running run of the plan on plan load', async () => {
      sessionStorage.setItem(RUNNING_PREFIX + 'p1', 'e7');
      api.getRun.mockResolvedValue({ executionId: 'e7', planName: 'Plan', status: 'running', totalTests: 0, passed: 0, failed: 0, skipped: 0, duration: 0 });
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({
        providers: [
          { provide: ExecutionApiService, useValue: api },
          { provide: PlansApiService, useValue: { ...plansApi, getPlan: vi.fn().mockResolvedValue({ id: 'p1', name: 'Plan', version: 1, nodeCount: 0, createdAt: 'x', updatedAt: 'y', nodes: [] }) } }
        ]
      });
      const fresh = TestBed.inject(ExecutionStore);
      await TestBed.inject(TestPlanStore).loadPlan('p1');
      TestBed.tick();
      await flush();
      expect(api.openStream).toHaveBeenLastCalledWith('/api/v1/executions/e7/stream');
      expect(fresh.executionId()).toBe('e7');
      expect(fresh.canStop()).toBe(true);
    });

    it('r7-web A-15: stream events wait for the next frame and are applied in one pass', async () => {
      await store.execute();
      for (let i = 0; i < 50; i++) socket.emit(completedEvent('req', `s${i}`));
      expect(store.steps()).toHaveLength(0);
      store.flushEvents();
      expect(store.steps()).toHaveLength(50);
    });

    it('r7-web A-22: Run is refused while a field holds invalid text', async () => {
      const tg = planStore.nodes().find((n) => n.type === 'thread-group')!;
      planStore.setInvalidField(tg.id, 'threads', { text: '2.5', error: 'Must be a whole number ≥ 1', label: 'Threads' });
      await store.execute();
      expect(api.execute).not.toHaveBeenCalled();
      expect(planStore.error()).toContain('Fix the invalid fields before running');
    });

    it('r7-web D4: a second Stop during teardown sends force', async () => {
      await store.execute();
      api.cancel.mockResolvedValueOnce({ executionId: 'e1', status: 'teardown', message: 'Teardown is running' });
      await store.stop();
      expect(store.canStop()).toBe(true);
      await store.stop();
      expect(api.cancel).toHaveBeenLastCalledWith('e1', { force: true });
    });
  });
});
