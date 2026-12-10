import { signal } from '@angular/core';
import { TestBed, ComponentFixture } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, ParamMap, provideRouter, Router } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { EditorPageComponent } from './editor-page';
import { TestPlanStore } from '../../../core/services/state';
import { PlansApiService } from '../../../core/services/api/plans-api.service';
import { ExecutionApiService } from '../../../core/services/api/execution-api.service';
import { AIApiService } from '../../../core/services/ai/ai-api.service';
import { PlanDetail } from '../../../core/services/api/api-types';

function detail(id: string, overrides: Partial<PlanDetail> = {}): PlanDetail {
  return {
    id,
    name: `Plan ${id}`,
    version: 2,
    nodeCount: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    nodes: [{ id: 'tg', name: 'Users', type: 'thread-group', enabled: true, config: { threads: 1 } }],
    ...overrides
  };
}

describe('EditorPageComponent', () => {
  let fixture: ComponentFixture<EditorPageComponent>;
  let component: EditorPageComponent;
  let planStore: TestPlanStore;
  let router: Router;
  let params: BehaviorSubject<ParamMap>;
  let api: Record<string, ReturnType<typeof vi.fn>>;

  const settle = () => new Promise((r) => setTimeout(r, 0));

  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    params = new BehaviorSubject<ParamMap>(convertToParamMap({}));
    api = {
      list: vi.fn().mockResolvedValue({
        items: [{ id: 'p1', name: 'Plan p1', version: 2, tags: [], createdAt: 'x', updatedAt: 'y' }],
        total: 1, page: 1, limit: 100, totalPages: 1
      }),
      getPlan: vi.fn().mockImplementation((id: string) =>
        id === 'missing' ? Promise.reject({ status: 404, message: 'Test plan not found' }) : Promise.resolve(detail(id))),
      create: vi.fn(),
      update: vi.fn().mockResolvedValue({ id: 'p1', version: 3, updatedAt: '2026-01-03T00:00:00.000Z' }),
      createFromHocon: vi.fn().mockResolvedValue({ id: 'p-new', name: 'Imported', version: 1, createdAt: 'x' }),
      previewHocon: vi.fn().mockResolvedValue({ name: 'Imported', nodeCount: 3, warnings: [], plan: {} }),
      importHocon: vi.fn(),
      importJmx: vi.fn(),
      exportHocon: vi.fn().mockResolvedValue({ name: 'Plan p1', hoconContent: 'name = "Plan p1"' })
    };
    await TestBed.configureTestingModule({
      imports: [EditorPageComponent],
      providers: [
        provideRouter([]),
        { provide: ActivatedRoute, useValue: { paramMap: params.asObservable() } },
        { provide: PlansApiService, useValue: api },
        {
          provide: ExecutionApiService,
          useValue: { execute: vi.fn(), cancel: vi.fn(), openStream: vi.fn(), getRun: vi.fn(), listRuns: vi.fn().mockResolvedValue([]) }
        },
        {
          provide: AIApiService,
          useValue: { isConfigured: signal(false).asReadonly(), statusError: signal(null).asReadonly(), refreshStatus: vi.fn() }
        }
      ]
    })
      .overrideComponent(EditorPageComponent, {
        set: { imports: [], template: '<div class="tabs" (keydown)="$event.stopPropagation()"><input id="inner" /></div>' }
      })
      .compileComponents();
    planStore = TestBed.inject(TestPlanStore);
    router = TestBed.inject(Router);
    vi.spyOn(router, 'navigate').mockResolvedValue(true);
    fixture = TestBed.createComponent(EditorPageComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  afterEach(() => {
    fixture.destroy();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('r7-web A-5: /editor/<id> opens that plan', async () => {
    params.next(convertToParamMap({ planId: 'p7' }));
    await settle();
    expect(api['getPlan']).toHaveBeenCalledWith('p7');
    expect(planStore.plan()?.id).toBe('p7');
  });

  it('r7-web A-5: an unknown id says "Plan <id> not found" and opens the fallback plan', async () => {
    params.next(convertToParamMap({ planId: 'missing' }));
    await settle();
    await settle();
    expect(component.bannerText()).toBe('Plan missing not found');
    expect(planStore.plan()?.id).toBe('p1');
    expect(router.navigate).toHaveBeenCalledWith(['/editor', 'p1'], { replaceUrl: true });
  });

  it('r7-web A-23: Ctrl+S saves when a parent of the focused element stops keydown propagation', async () => {
    await planStore.loadPlan('p1');
    planStore.updatePlan({ tags: ['edited'] });
    const input = fixture.nativeElement.querySelector('#inner') as HTMLInputElement;
    const event = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(api['update']).toHaveBeenCalledTimes(1);
  });

  it('r7-web A-23: the listener is removed when the page is destroyed', async () => {
    await planStore.loadPlan('p1');
    planStore.updatePlan({ tags: ['edited'] });
    fixture.destroy();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect(api['update']).not.toHaveBeenCalled();
  });

  it('r7-web A-9: the HOCON preview stores nothing; Save creates the plan from the original text', async () => {
    component.onPaste('# comment\nname = "Imported"');
    await component.convertImport();
    expect(api['previewHocon']).toHaveBeenCalledWith('# comment\nname = "Imported"');
    expect(api['importHocon']).not.toHaveBeenCalled();
    expect(api['createFromHocon']).not.toHaveBeenCalled();
    await component.confirmImport();
    expect(api['createFromHocon']).toHaveBeenCalledWith('# comment\nname = "Imported"');
    expect(planStore.plan()?.id).toBe('p-new');
  });

  it('r7-web A-6: Export downloads the saved version and does not save', async () => {
    await planStore.loadPlan('p1');
    planStore.updatePlan({ tags: ['edited'] });
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await component.onExport();
    expect(api['exportHocon']).toHaveBeenCalledWith('p1');
    expect(api['update']).not.toHaveBeenCalled();
    expect(component.bannerText()).toBe('Exported the saved version; your unsaved edits are not in the file.');
    createUrl.mockRestore();
    revoke.mockRestore();
    click.mockRestore();
  });
});
