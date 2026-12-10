import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NoopAnimationsModule } from '@angular/platform-browser/animations';
import { provideRouter, RouterLink } from '@angular/router';
import { By } from '@angular/platform-browser';
import { ExecutionPanelComponent } from './execution-panel';
import { ExecutionStore } from '../../../../core/services/state';
import { ExecutionApiService } from '../../../../core/services/api/execution-api.service';
import { PlansApiService } from '../../../../core/services/api/plans-api.service';
import { ExecutionStep } from '../../../../core/services/state/execution-events';

describe('ExecutionPanelComponent', () => {
  let fixture: ComponentFixture<ExecutionPanelComponent>;
  let component: ExecutionPanelComponent;
  let store: ExecutionStore;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ExecutionPanelComponent, NoopAnimationsModule],
      providers: [
        provideRouter([]),
        { provide: ExecutionApiService, useValue: { execute: vi.fn(), cancel: vi.fn(), openStream: vi.fn() } },
        { provide: PlansApiService, useValue: { list: vi.fn(), getPlan: vi.fn(), create: vi.fn(), update: vi.fn() } }
      ]
    }).compileComponents();
    store = TestBed.inject(ExecutionStore);
    fixture = TestBed.createComponent(ExecutionPanelComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  function runWithSteps(): void {
    store.applyEvent({ type: 'execution:started', executionId: 'exec-1', planName: 'Plan' });
    store.applyEvent({ type: 'node:started', nodeId: 's1', sourceNodeId: 'req', nodeName: 'Get users', nodeType: 'http-request', thread: 'T-1', iteration: 0 });
    store.applyEvent({
      type: 'node:completed', nodeId: 's1', sourceNodeId: 'req', nodeName: 'Get users', nodeType: 'http-request', thread: 'T-1',
      status: 'failed', duration: 1500, error: 'status 500',
      assertions: [{ name: 'code', passed: false, message: 'expected 200' }, { name: 'time', passed: true }],
      request: { method: 'GET', url: 'http://x/users', headers: { Accept: 'application/json' } },
      response: { statusCode: 500, statusText: 'ERR', headers: {}, body: 'boom' }
    });
    fixture.detectChanges();
  }

  it('shows Ready when idle and no Pause control or report link', () => {
    expect(text()).toContain('Ready');
    expect(fixture.debugElement.query(By.directive(RouterLink))).toBeNull();
    expect(fixture.nativeElement.innerHTML).not.toContain('pi-pause');
  });

  it('renders live step rows with duration, assertions and error', () => {
    runWithSteps();
    expect(text()).toContain('Running');
    expect(text()).toContain('Steps (1)');
    expect(text()).toContain('Get users');
    expect(text()).toContain('1.50 s');
    expect(text()).toContain('1/2');
    expect(text()).toContain('status 500');
  });

  it('expands and collapses a step', () => {
    runWithSteps();
    const seq = store.steps()[0].seq;
    component.toggleStep(seq);
    fixture.detectChanges();
    expect(component.expanded().has(seq)).toBe(true);
    expect(text()).toContain('http://x/users');
    component.toggleStep(seq);
    expect(component.expanded().has(seq)).toBe(false);
  });

  it('shows the summary bar and report link when completed', () => {
    runWithSteps();
    store.applyEvent({ type: 'execution:completed', executionId: 'exec-1', status: 'failed', totalTests: 1, passed: 0, failed: 1, skipped: 0, duration: 1500 });
    fixture.detectChanges();
    const bar = fixture.nativeElement.querySelector('.execution-panel__summary');
    expect(bar).toBeTruthy();
    expect(bar.textContent).toContain('1 failed');
    expect(fixture.debugElement.query(By.directive(RouterLink))).toBeTruthy();
  });

  it('shows the error of a failed run', () => {
    store.applyEvent({ type: 'execution:error', executionId: 'exec-1', error: 'executor crashed' });
    fixture.detectChanges();
    expect(text()).toContain('executor crashed');
  });

  it('Run and Stop delegate to the store', () => {
    const exec = vi.spyOn(store, 'execute').mockResolvedValue();
    const stop = vi.spyOn(store, 'stop').mockResolvedValue();
    component.onRun();
    component.onStop();
    expect(exec).toHaveBeenCalled();
    expect(stop).toHaveBeenCalled();
  });

  it('Clear does nothing while running and resets a finished run', () => {
    runWithSteps();
    component.onClear();
    expect(store.steps()).toHaveLength(1);
    store.applyEvent({ type: 'execution:completed', executionId: 'exec-1', status: 'failed', totalTests: 1, passed: 0, failed: 1, skipped: 0, duration: 1500 });
    component.onClear();
    fixture.detectChanges();
    expect(store.steps()).toHaveLength(0);
    expect(text()).toContain('Ready');
  });

  it('formats helpers', () => {
    expect(component.formatDuration(250)).toBe('250 ms');
    expect(component.formatDuration(2500)).toBe('2.50 s');
    expect(component.formatDuration(undefined)).toBe('');
    expect(component.headerText({ A: '1', B: '2' })).toBe('A: 1\nB: 2');
    expect(component.assertionText({ assertions: [] } as unknown as ExecutionStep)).toBe('');
    expect(component.statusIcon('passed')).toBe('pi-check-circle');
  });

  it('r7-web A-13: shows the run reason under the status', () => {
    store.applyEvent({ type: 'execution:started', executionId: 'exec-1', planName: 'Plan' });
    store.applyEvent({
      type: 'execution:completed', executionId: 'exec-1', status: 'cancelled', reason: 'Cancelled by user',
      totalTests: 0, passed: 0, failed: 0, skipped: 0, duration: 10
    });
    fixture.detectChanges();
    expect(text()).toContain('Cancelled');
    expect(fixture.nativeElement.querySelector('.execution-panel__reason')?.textContent).toContain('Cancelled by user');
  });

  it('r7-web A-14: shows "Reconnecting…" while the stream reconnects', () => {
    store.applyEvent({ type: 'execution:started', executionId: 'exec-1', planName: 'Plan' });
    const run = (store as unknown as { _run: { update(fn: (s: object) => object): void } })._run;
    run.update((s) => ({ ...s, status: 'reconnecting' }));
    fixture.detectChanges();
    expect(text()).toContain('Reconnecting…');
  });

  it('r7-web A-12: says when the step list is capped', () => {
    runWithSteps();
    expect(text()).not.toContain('Showing the last');
    const run = (store as unknown as { _run: { update(fn: (s: object) => object): void } })._run;
    run.update((s) => ({ ...s, stepsCapped: true }));
    fixture.detectChanges();
    expect(text()).toContain('Showing the last 5 000 steps');
  });
});
