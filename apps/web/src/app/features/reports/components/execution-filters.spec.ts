import { TestBed } from '@angular/core/testing';
import { NoopAnimationsModule } from '@angular/platform-browser/animations';
import { ExecutionFiltersComponent } from './execution-filters';
import { ReportsStore } from '../../../core/services/state/reports.store';
import { TestPlanStore } from '../../../core/services/state';
import { ReportsApiService } from '../../../core/services/api/reports-api.service';

describe('ExecutionFiltersComponent', () => {
  let component: ExecutionFiltersComponent;
  let store: ReportsStore;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ExecutionFiltersComponent, NoopAnimationsModule],
      providers: [
        { provide: ReportsApiService, useValue: { listExecutions: vi.fn(), deleteExecution: vi.fn() } },
        { provide: TestPlanStore, useValue: { loadPlans: vi.fn().mockResolvedValue(undefined), plans: () => [{ id: 'p1', name: 'Plan one' }] } }
      ]
    }).compileComponents();
    store = TestBed.inject(ReportsStore);
    const fixture = TestBed.createComponent(ExecutionFiltersComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('r7-web A-16: the selects emit option values and the handlers store them', () => {
    component.onStatusChange('failed');
    expect(store.filters().status).toBe('failed');
    component.onPlanChange('p1');
    expect(store.filters().planId).toBe('p1');
    component.onPlanChange(null);
    expect(store.filters().planId).toBeUndefined();
  });

  it('r7-web A-16: offers Aborted and No steps', () => {
    expect(component.statusOptions).toEqual(expect.arrayContaining([
      { label: 'Aborted', value: 'aborted' },
      { label: 'No steps', value: 'empty' }
    ]));
  });

  it('r7-web A-18: a one-day range ends at the end of that local day', () => {
    const day = new Date(2026, 11, 3);
    component.onDateChange([day, day]);
    expect(store.filters().dateFrom).toEqual(day);
    expect(store.filters().dateTo).toEqual(new Date(2026, 11, 3, 23, 59, 59, 999));
  });
});
