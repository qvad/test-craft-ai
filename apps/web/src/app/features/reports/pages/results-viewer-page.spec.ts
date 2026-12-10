import { TestBed } from '@angular/core/testing';
import { NoopAnimationsModule } from '@angular/platform-browser/animations';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { ResultsViewerPageComponent } from './results-viewer-page';
import { ExecutionReport, ReportsStore } from '../../../core/services/state/reports.store';
import { ReportsApiService } from '../../../core/services/api/reports-api.service';

describe('ResultsViewerPageComponent', () => {
  function report(summary: Partial<ExecutionReport['summary']>): ExecutionReport {
    return {
      id: 'e1', planName: 'Plan', environment: 'default', executionId: 'exec-000001',
      startTime: new Date(), endTime: new Date(), duration: 1000, status: 'failed',
      summary: {
        totalTests: 4, passed: 1, failed: 1, skipped: 0, errors: 0,
        totalAssertions: 0, passedAssertions: 0, failedAssertions: 0, duration: 1000, ...summary
      },
      steps: [], logs: []
    };
  }

  async function render(r: ExecutionReport): Promise<HTMLElement> {
    await TestBed.configureTestingModule({
      imports: [ResultsViewerPageComponent, NoopAnimationsModule],
      providers: [
        provideRouter([]),
        { provide: ActivatedRoute, useValue: { snapshot: { paramMap: convertToParamMap({}) } } },
        { provide: ReportsApiService, useValue: { listExecutions: vi.fn(), deleteExecution: vi.fn() } }
      ]
    }).compileComponents();
    const store = TestBed.inject(ReportsStore);
    (store as unknown as { _currentReport: { set(v: ExecutionReport): void } })._currentReport.set(r);
    const fixture = TestBed.createComponent(ResultsViewerPageComponent);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('r7-web A-20: the header shows Errors and Skipped when they are not 0', async () => {
    const el = await render(report({ errors: 1, skipped: 2 }));
    expect(el.querySelector('.stat--errors .stat-value')?.textContent).toContain('1');
    expect(el.querySelector('.stat--skipped .stat-value')?.textContent).toContain('2');
  });

  it('r7-web A-20: the header hides Errors and Skipped when they are 0', async () => {
    const el = await render(report({}));
    expect(el.querySelector('.stat--errors')).toBeNull();
    expect(el.querySelector('.stat--skipped')).toBeNull();
  });
});
