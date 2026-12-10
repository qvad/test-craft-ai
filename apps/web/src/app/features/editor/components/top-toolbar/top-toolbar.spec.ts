import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NoopAnimationsModule } from '@angular/platform-browser/animations';
import { Router, provideRouter } from '@angular/router';
import { TopToolbarComponent } from './top-toolbar';
import { TestPlanStore, ExecutionStore } from '../../../../core/services/state';
import { PlansApiService } from '../../../../core/services/api/plans-api.service';
import { ExecutionApiService } from '../../../../core/services/api/execution-api.service';

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('TopToolbarComponent', () => {
  let fixture: ComponentFixture<TopToolbarComponent>;
  let component: TopToolbarComponent;
  let planStore: TestPlanStore;
  let executionStore: ExecutionStore;
  let plansApi: Record<string, ReturnType<typeof vi.fn>>;

  const planDetail = (id: string, name: string) => ({
    id, name, version: 1, nodeCount: 0, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', nodes: []
  });

  async function setup(items: { id: string; name: string }[]): Promise<void> {
    plansApi = {
      list: vi.fn().mockResolvedValue({
        items: items.map((p) => ({ ...p, version: 1, tags: [], createdAt: '', updatedAt: '' })),
        total: items.length, page: 1, limit: 100, totalPages: 1
      }),
      getPlan: vi.fn().mockImplementation((id: string) => Promise.resolve(planDetail(id, items.find((p) => p.id === id)?.name ?? id))),
      create: vi.fn().mockResolvedValue({ id: 'srv-new', name: 'New', version: 1, createdAt: '2026-01-01T00:00:00Z' }),
      update: vi.fn().mockResolvedValue({ id: 'p1', version: 2, updatedAt: '2026-01-01T00:00:00Z' })
    };
    await TestBed.configureTestingModule({
      imports: [TopToolbarComponent, NoopAnimationsModule],
      providers: [
        provideRouter([]),
        { provide: PlansApiService, useValue: plansApi },
        { provide: ExecutionApiService, useValue: { execute: vi.fn(), cancel: vi.fn(), openStream: vi.fn() } }
      ]
    }).compileComponents();
    planStore = TestBed.inject(TestPlanStore);
    executionStore = TestBed.inject(ExecutionStore);
    fixture = TestBed.createComponent(TopToolbarComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    await flush();
    await flush();
    fixture.detectChanges();
  }

  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('opens the first plan from the server list', async () => {
    await setup([{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }]);
    expect(plansApi['list']).toHaveBeenCalled();
    expect(planStore.plan()?.id).toBe('p1');
    expect(component.selectedPlan()?.name).toBe('One');
  });

  it('reopens the last plan id', async () => {
    localStorage.setItem('testcraft-last-plan-id', 'p2');
    await setup([{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }]);
    expect(planStore.plan()?.id).toBe('p2');
  });

  it('has no plan and shows the empty message when the server has none', async () => {
    await setup([]);
    expect(planStore.plan()).toBeNull();
    expect(component.selectedPlan()).toBeNull();
    expect(fixture.nativeElement.innerHTML).not.toContain('plan-option__status--running');
  });

  it('switches plans on selection', async () => {
    await setup([{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }]);
    await component.onPlanSelect(planStore.plans()[1]);
    expect(planStore.plan()?.id).toBe('p2');
  });

  it('r7-web A-6: asks before switching away from unsaved edits and does not save', async () => {
    await setup([{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }]);
    planStore.updateNode(planStore.rootNode()!.id, { name: 'Changed' });
    await component.onPlanSelect(planStore.plans()[1]);
    expect(plansApi['update']).not.toHaveBeenCalled();
    expect(planStore.plan()?.id).toBe('p1');
    expect(planStore.leavePrompt()?.planName).toBe('Changed');
  });

  it('r7-web A-6: Discard drops the draft and switches; Cancel stays', async () => {
    await setup([{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }]);
    planStore.updateNode(planStore.rootNode()!.id, { name: 'Changed' });
    await component.onPlanSelect(planStore.plans()[1]);
    await planStore.resolveLeave('cancel');
    expect(planStore.plan()?.id).toBe('p1');
    expect(planStore.isDirty()).toBe(true);
    await component.onPlanSelect(planStore.plans()[1]);
    await planStore.resolveLeave('discard');
    expect(planStore.plan()?.id).toBe('p2');
    expect(plansApi['update']).not.toHaveBeenCalled();
    expect(localStorage.getItem('testcraft-draft:p1')).toBeNull();
  });

  it('r7-web A-6: Save saves, then switches', async () => {
    await setup([{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }]);
    planStore.updateNode(planStore.rootNode()!.id, { name: 'Changed' });
    await component.onPlanSelect(planStore.plans()[1]);
    await planStore.resolveLeave('save');
    expect(plansApi['update']).toHaveBeenCalled();
    expect(planStore.plan()?.id).toBe('p2');
  });

  it('r7-web A-6: creating a plan with unsaved edits asks first', async () => {
    await setup([{ id: 'p1', name: 'One' }]);
    planStore.updateNode(planStore.rootNode()!.id, { name: 'Changed' });
    component.newPlanName = 'New';
    await component.createPlan();
    expect(plansApi['create']).not.toHaveBeenCalled();
    expect(plansApi['update']).not.toHaveBeenCalled();
    expect(planStore.leavePrompt()).not.toBeNull();
  });

  it('r7-web A-5: selecting a plan puts its id in the URL', async () => {
    await setup([{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }]);
    const router = TestBed.inject(Router);
    const spy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    await component.onPlanSelect(planStore.plans()[1]);
    expect(spy).toHaveBeenCalledWith(['/editor', 'p2'], { replaceUrl: true });
  });

  it('creates a plan through the API', async () => {
    await setup([]);
    component.newPlanName = 'New';
    await component.createPlan();
    expect(plansApi['create']).toHaveBeenCalled();
    expect(planStore.plan()?.id).toBe('srv-new');
    expect(component.showNewPlanDialog).toBe(false);
    expect(component.newPlanName).toBe('');
  });

  it('does not create a plan without a name', async () => {
    await setup([]);
    await component.createPlan();
    expect(plansApi['create']).not.toHaveBeenCalled();
  });

  it('run calls the execution store', async () => {
    await setup([{ id: 'p1', name: 'One' }]);
    const spy = vi.spyOn(executionStore, 'execute').mockResolvedValue();
    component.onRun();
    expect(spy).toHaveBeenCalled();
  });

  it('stop calls the execution store', async () => {
    await setup([{ id: 'p1', name: 'One' }]);
    const spy = vi.spyOn(executionStore, 'stop').mockResolvedValue();
    component.onStop();
    expect(spy).toHaveBeenCalled();
  });

  it('has no Pause or Dependencies controls', async () => {
    await setup([{ id: 'p1', name: 'One' }]);
    const html: string = fixture.nativeElement.innerHTML;
    expect(html).not.toContain('pi-pause');
    expect(html).not.toContain('pi-box');
    expect((component as unknown as Record<string, unknown>)['onPause']).toBeUndefined();
    expect((component as unknown as Record<string, unknown>)['dependenciesRequested']).toBeUndefined();
  });

  it('emits import, export and settings requests', async () => {
    await setup([{ id: 'p1', name: 'One' }]);
    const imp = vi.fn();
    const exp = vi.fn();
    const set = vi.fn();
    component.importRequested.subscribe(imp);
    component.exportRequested.subscribe(exp);
    component.settingsRequested.subscribe(set);
    component.onImport();
    component.onExport();
    component.onSettings();
    expect(imp).toHaveBeenCalled();
    expect(exp).toHaveBeenCalled();
    expect(set).toHaveBeenCalled();
  });
});
