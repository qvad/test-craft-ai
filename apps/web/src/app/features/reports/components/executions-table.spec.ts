import { TestBed } from '@angular/core/testing';
import { ExecutionsTableComponent } from './executions-table';
import { ExecutionSummary } from '../../../core/services/state/reports.store';

describe('ExecutionsTableComponent', () => {
  let component: ExecutionsTableComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [ExecutionsTableComponent] }).compileComponents();
    component = TestBed.createComponent(ExecutionsTableComponent).componentInstance;
  });

  const run = (over: Partial<ExecutionSummary>): ExecutionSummary => ({
    id: 'e1', planId: 'p1', planName: 'Plan', environment: 'default', status: 'success',
    startTime: new Date(), totalTests: 0, passed: 0, failed: 0, skipped: 0, ...over
  });

  it('r7-web A-20: labels empty "No steps" (secondary) and aborted "Aborted"', () => {
    expect(component.getStatusLabel('empty')).toBe('No steps');
    expect(component.getStatusSeverity('empty')).toBe('secondary');
    expect(component.getStatusLabel('aborted')).toBe('Aborted');
  });

  it('r7-web A-20: a record without an end time that is not running shows "—" as duration', () => {
    expect(component.durationText(run({ status: 'aborted', duration: 999999 }))).toBe('—');
    expect(component.durationText(run({ status: 'running', duration: 2500 }))).toBe('2.5s');
    expect(component.durationText(run({ status: 'success', endTime: new Date(), duration: 2500 }))).toBe('2.5s');
  });
});
