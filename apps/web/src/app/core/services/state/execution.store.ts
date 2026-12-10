import { Injectable, OnDestroy, computed, effect, inject, signal, untracked } from '@angular/core';
import { ExecutionApiService } from '../api/execution-api.service';
import { ApiError } from '../api/base-api.service';
import { ExecuteRequest, PlanRunStatus as ServerRunStatus } from '../api/api-types';
import { SettingsService } from '../settings/settings.service';
import { TestPlanStore } from './test-plan.store';
import {
  ExecutionEvent,
  RunState,
  applyRunStatus,
  finishFromRunStatus,
  initialRunState,
  isTerminal,
  missesSteps,
  nodeStatuses,
  reduceRunEvents,
} from './execution-events';

/** sessionStorage key prefix: the running execution id per plan id. */
export const RUNNING_PREFIX = 'testcraft-running:';
/** Waits before each stream reconnect attempt; after the last one the store polls. */
export const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000];
export const POLL_INTERVAL_MS = 2000;

/** A run of the open plan that is still running on the server. */
export interface RunningRun {
  executionId: string;
}

function streamUrlFor(executionId: string): string {
  return `/api/v1/executions/${encodeURIComponent(executionId)}/stream`;
}

/**
 * Runs the open plan on the API server and follows its event stream.
 *
 * Run: POST /plans/execute with `{ planId }` for a saved plan without unsaved
 * edits (the server runs the stored plan), else with `{ plan, planId? }`. Then
 * a WebSocket to the returned streamUrl. Stop: POST /executions/:id/cancel.
 *
 * A dropped stream reconnects (the server replays the run's events); after
 * RECONNECT_DELAYS_MS.length failed attempts the store polls GET
 * /executions/:id. A run of the open plan that is still running (after a
 * reload or from another tab) is attached on plan load.
 */
@Injectable({
  providedIn: 'root'
})
export class ExecutionStore implements OnDestroy {
  private readonly api = inject(ExecutionApiService);
  private readonly planStore = inject(TestPlanStore);
  private readonly settings = inject(SettingsService);

  private readonly _run = signal<RunState>(initialRunState());
  private readonly _attachOffer = signal<RunningRun | null>(null);
  private readonly _teardown = signal(false);
  private socket: WebSocket | null = null;
  private pending: ExecutionEvent[] = [];
  private frame: { raf?: number; timer?: ReturnType<typeof setTimeout> } | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  /** The plan id the current run belongs to (for the sessionStorage entry). */
  private runPlanId: string | null = null;
  private lastPlanId: string | null = null;

  readonly run = this._run.asReadonly();
  readonly status = computed(() => this._run().status);
  readonly executionId = computed(() => this._run().executionId);
  readonly steps = computed(() => this._run().steps);
  readonly logs = computed(() => this._run().logs);
  readonly summary = computed(() => this._run().summary);
  readonly error = computed(() => this._run().error);
  readonly reason = computed(() => this._run().reason);
  /** True when older steps were dropped from the list (MAX_STEPS). */
  readonly stepsCapped = computed(() => this._run().stepsCapped);

  /** A running run of this plan was found when Run was pressed: Attach or Start another. */
  readonly attachOffer = this._attachOffer.asReadonly();

  /** True after the server said the teardown is running: Stop then sends force. */
  readonly teardown = this._teardown.asReadonly();

  /** Run status per tree node id (sourceNodeId). */
  readonly nodeStatuses = computed(() => nodeStatuses(this._run()));

  readonly isExecuting = computed(() => {
    const status = this.status();
    return status === 'starting' || status === 'running' || status === 'reconnecting' || status === 'cancelling';
  });

  readonly canRun = computed(() => !this.isExecuting() && !!this.planStore.rootNode());
  readonly canStop = computed(() => {
    const status = this.status();
    if (!this.executionId()) return false;
    return status === 'running' || status === 'reconnecting' || (status === 'cancelling' && this._teardown());
  });

  /** Counts of every step (live counters, then the final totals); total excludes skipped steps. */
  readonly stepCounts = computed(() => {
    const { passed, failed, skipped } = this._run().counts;
    return { passed, failed, skipped, total: passed + failed };
  });

  constructor() {
    // On plan load: attach to a run of this plan that is still running.
    effect(() => {
      const plan = this.planStore.plan();
      const planId = plan?.id ?? null;
      if (planId === this.lastPlanId) return;
      this.lastPlanId = planId;
      if (!planId) return;
      untracked(() => void this.attachIfRunning(planId));
    });
  }

  /**
   * Starts a run. When a run of this saved plan is still running, sets
   * `attachOffer` instead, unless `startAnother` is true.
   */
  async execute(options: { startAnother?: boolean } = {}): Promise<void> {
    if (!this.canRun()) return;
    if (!this.planStore.checkValid('running')) return;
    const current = this.planStore.plan();
    if (!current) return;
    this._attachOffer.set(null);

    if (!options.startAnother && current.persisted) {
      const running = await this.findRunningRun(current.id);
      if (running) {
        this._attachOffer.set(running);
        return;
      }
    }

    let request: ExecuteRequest;
    let planName = current.name;
    try {
      const stopOnFailure = this.settings.executionSettings().stopOnFailure;
      if (current.persisted && !this.planStore.isDirty() && !stopOnFailure) {
        request = { planId: current.id };
      } else {
        let plan = this.planStore.toPlanJson();
        if (stopOnFailure) plan = { ...plan, settings: { ...plan.settings, stopOnError: true } };
        planName = plan.name;
        request = current.persisted ? { plan, planId: current.id } : { plan };
      }
    } catch (e) {
      this.fail(e instanceof Error ? e.message : 'No plan is open');
      return;
    }

    this.stopFollowing();
    this._teardown.set(false);
    this._run.set({ ...initialRunState(), status: 'starting', planName });
    try {
      const started = await this.api.execute(request);
      this._run.update((s) => ({ ...s, executionId: started.executionId, planName: started.planName, status: 'running' }));
      this.remember(current.id, started.executionId);
      this.connect(started.streamUrl);
    } catch (e) {
      this.fail(`Could not start the run: ${(e as ApiError)?.message ?? 'API error'}`);
    }
  }

  /** Follows the run in `attachOffer` instead of starting another. */
  acceptAttach(): void {
    const offer = this._attachOffer();
    this._attachOffer.set(null);
    if (offer) this.attach(offer.executionId, this.planStore.plan()?.id ?? null);
  }

  dismissAttach(): void {
    this._attachOffer.set(null);
  }

  /** Follows a run that is already running (the stream replays its events). */
  attach(executionId: string, planId: string | null): void {
    this.stopFollowing();
    this._teardown.set(false);
    this._run.set({ ...initialRunState(), executionId, status: 'running', planName: this.planStore.plan()?.name ?? '' });
    if (planId) this.remember(planId, executionId);
    this.connect(streamUrlFor(executionId));
  }

  /** Asks the server to cancel the run; the stream reports the final status. */
  async stop(): Promise<void> {
    const executionId = this.executionId();
    if (!executionId || !this.canStop()) return;
    const force = this.status() === 'cancelling' && this._teardown();
    this._run.update((s) => ({ ...s, status: 'cancelling' }));
    try {
      const response = force ? await this.api.cancel(executionId, { force: true }) : await this.api.cancel(executionId);
      this._teardown.set(response?.status === 'teardown');
    } catch (e) {
      // 409: the run already finished; the stream delivers its final status.
      if ((e as ApiError)?.status === 409) return;
      this._run.update((s) => ({
        ...s,
        status: isTerminal(s.status) ? s.status : 'running',
        error: `Cancel failed: ${(e as ApiError)?.message ?? 'API error'}`,
      }));
    }
  }

  /** Clears the last run's results. */
  clearExecution(): void {
    if (this.isExecuting()) return;
    this.stopFollowing();
    this._run.set(initialRunState());
  }

  /** Applies one stream event now. Public for tests and for replaying events. */
  applyEvent(event: ExecutionEvent): void {
    this.pending.push(event);
    this.flushEvents();
  }

  /** Applies the queued stream events in one reducer pass. */
  flushEvents(): void {
    this.cancelFrame();
    if (this.pending.length === 0) return;
    const events = this.pending;
    this.pending = [];
    const wasTerminal = isTerminal(this._run().status);
    this._run.update((s) => reduceRunEvents(s, events));
    if (!wasTerminal && isTerminal(this._run().status)) this.onFinished();
  }

  ngOnDestroy(): void {
    this.stopFollowing();
  }

  // ============================================================
  // Stream, reconnect and polling
  // ============================================================

  private connect(streamUrl: string): void {
    const socket = this.api.openStream(streamUrl);
    this.socket = socket;
    socket.onmessage = (message) => {
      if (this.socket !== socket) return;
      let event: ExecutionEvent;
      try {
        event = JSON.parse(String(message.data)) as ExecutionEvent;
      } catch {
        return; // Ignore frames that are not JSON events.
      }
      this.reconnectAttempts = 0;
      this.pending.push(event);
      if (event.type === 'execution:completed') this.flushEvents();
      else this.scheduleFlush();
    };
    const lost = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.flushEvents();
      if (!isTerminal(this._run().status)) void this.recover();
    };
    socket.onerror = lost;
    socket.onclose = lost;
  }

  /**
   * The stream ended before execution:completed: asks the server for the run.
   * Ended → show its result; still running → reconnect with backoff; unknown
   * (404) → error.
   */
  private async recover(): Promise<void> {
    const executionId = this.executionId();
    if (!executionId) return;
    this._run.update((s) => (s.status === 'running' ? { ...s, status: 'reconnecting' } : s));
    const status = await this.fetchRun(executionId);
    if (this.executionId() !== executionId || isTerminal(this._run().status)) return;
    if (status === 'missing') {
      this.fail(this._run().error ?? `Run ${executionId} is not on the server any more`);
      return;
    }
    if (status && status.status !== 'running') {
      this.finishFrom(status);
      return;
    }
    if (this.reconnectAttempts < RECONNECT_DELAYS_MS.length) {
      const delay = RECONNECT_DELAYS_MS[this.reconnectAttempts];
      this.reconnectAttempts += 1;
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        if (this.executionId() !== executionId || isTerminal(this._run().status)) return;
        // The server replays every event of a running run: start from an empty list.
        this._run.update((s) => ({
          ...initialRunState(),
          executionId: s.executionId,
          planName: s.planName,
          status: s.status,
          error: s.error,
        }));
        this.connect(streamUrlFor(executionId));
      }, delay);
      return;
    }
    this.retryTimer = setTimeout(() => void this.poll(executionId), POLL_INTERVAL_MS);
  }

  private async poll(executionId: string): Promise<void> {
    this.retryTimer = null;
    if (this.executionId() !== executionId || isTerminal(this._run().status)) return;
    const status = await this.fetchRun(executionId);
    if (this.executionId() !== executionId || isTerminal(this._run().status)) return;
    if (status === 'missing') {
      this.fail(this._run().error ?? `Run ${executionId} is not on the server any more`);
      return;
    }
    if (status && status.status !== 'running') {
      this.finishFrom(status);
      return;
    }
    this.retryTimer = setTimeout(() => void this.poll(executionId), POLL_INTERVAL_MS);
  }

  /** GET /executions/:id; 'missing' for 404, null when the server cannot be reached. */
  private async fetchRun(executionId: string): Promise<ServerRunStatus | 'missing' | null> {
    try {
      return await this.api.getRun(executionId);
    } catch (e) {
      return (e as ApiError)?.status === 404 ? 'missing' : null;
    }
  }

  private finishFrom(status: ServerRunStatus): void {
    this._run.update((s) => finishFromRunStatus(s, status));
    this.forget();
    this._teardown.set(false);
  }

  /** After execution:completed: close the stream, and read the steps the stream did not deliver. */
  private onFinished(): void {
    this.closeSocket();
    this.clearRetry();
    this.forget();
    this._teardown.set(false);
    const state = this._run();
    const executionId = state.executionId;
    if (!executionId || !missesSteps(state)) return;
    void this.fetchRun(executionId).then((status) => {
      if (!status || status === 'missing' || this.executionId() !== executionId) return;
      this._run.update((s) => applyRunStatus(s, status));
    });
  }

  private scheduleFlush(): void {
    if (this.frame) return;
    const run = () => {
      this.frame = null;
      this.flushEvents();
    };
    this.frame = typeof requestAnimationFrame === 'function'
      ? { raf: requestAnimationFrame(run) }
      : { timer: setTimeout(run, 16) };
  }

  private cancelFrame(): void {
    if (!this.frame) return;
    if (this.frame.raf !== undefined) cancelAnimationFrame(this.frame.raf);
    if (this.frame.timer !== undefined) clearTimeout(this.frame.timer);
    this.frame = null;
  }

  // ============================================================
  // Running run per plan (sessionStorage and GET /plans/executions)
  // ============================================================

  private async attachIfRunning(planId: string): Promise<void> {
    if (this.isExecuting()) return;
    const running = await this.findRunningRun(planId);
    if (!running || this.isExecuting() || this.planStore.plan()?.id !== planId) return;
    this.attach(running.executionId, planId);
  }

  /** A run of the plan that is running now: the one this tab started, else one from the run list. */
  private async findRunningRun(planId: string): Promise<RunningRun | null> {
    const stored = this.readRunning(planId);
    if (stored) {
      const status = await this.fetchRun(stored);
      if (status && status !== 'missing' && status.status === 'running') return { executionId: stored };
      if (status) this.removeRunning(planId);
    }
    try {
      const runs = await this.api.listRuns();
      const running = runs.find((r) => r.planId === planId && r.status === 'running');
      return running ? { executionId: running.executionId } : null;
    } catch {
      return null;
    }
  }

  private remember(planId: string, executionId: string): void {
    this.runPlanId = planId;
    try {
      sessionStorage.setItem(RUNNING_PREFIX + planId, executionId);
    } catch {
      // Storage unavailable: attaching after a reload then uses the run list.
    }
  }

  private forget(): void {
    if (this.runPlanId) this.removeRunning(this.runPlanId);
    this.runPlanId = null;
  }

  private readRunning(planId: string): string | null {
    try {
      return sessionStorage.getItem(RUNNING_PREFIX + planId);
    } catch {
      return null;
    }
  }

  private removeRunning(planId: string): void {
    try {
      sessionStorage.removeItem(RUNNING_PREFIX + planId);
    } catch {
      // ignore
    }
  }

  // ============================================================
  // Helpers
  // ============================================================

  private fail(message: string): void {
    this.stopFollowing();
    this.forget();
    this._run.update((s) => ({ ...s, status: 'error', openSteps: {}, error: message }));
  }

  /** Closes the stream and stops reconnects, polling and queued events. */
  private stopFollowing(): void {
    this.flushPendingQuietly();
    this.closeSocket();
    this.clearRetry();
    this.reconnectAttempts = 0;
  }

  private flushPendingQuietly(): void {
    this.cancelFrame();
    if (this.pending.length === 0) return;
    const events = this.pending;
    this.pending = [];
    this._run.update((s) => reduceRunEvents(s, events));
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = null;
    if (socket && socket.readyState <= 1) socket.close();
  }
}
