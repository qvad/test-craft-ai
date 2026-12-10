import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NoopAnimationsModule } from '@angular/platform-browser/animations';
import { NodeConfigPanelComponent } from './node-config-panel';
import { TestPlanStore, TreeSelectionStore } from '../../../../core/services/state';
import { PlansApiService } from '../../../../core/services/api/plans-api.service';
import { AIApiService } from '../../../../core/services/ai/ai-api.service';
import { FieldDef } from '../../../../core/services/node-registry.service';
import { NodeType } from '../../../../shared/models';

describe('NodeConfigPanelComponent', () => {
  let component: NodeConfigPanelComponent;
  let fixture: ComponentFixture<NodeConfigPanelComponent>;
  let planStore: TestPlanStore;
  let selectionStore: TreeSelectionStore;
  const aiConfigured = signal(false);

  beforeEach(async () => {
    localStorage.clear();
    aiConfigured.set(false);
    await TestBed.configureTestingModule({
      imports: [NodeConfigPanelComponent, NoopAnimationsModule],
      providers: [
        {
          provide: PlansApiService,
          useValue: {
            list: vi.fn().mockResolvedValue({ items: [], total: 0, page: 1, limit: 100, totalPages: 0 }),
            create: vi.fn().mockResolvedValue({ id: 'srv-1', name: 'Plan', version: 1, createdAt: '2026-01-01T00:00:00Z' }),
            update: vi.fn(),
            getPlan: vi.fn()
          }
        },
        {
          provide: AIApiService,
          useValue: {
            isConfigured: aiConfigured.asReadonly(),
            statusError: signal<string | null>(null).asReadonly(),
            refreshStatus: vi.fn().mockResolvedValue(null)
          }
        }
      ]
    }).compileComponents();

    planStore = TestBed.inject(TestPlanStore);
    selectionStore = TestBed.inject(TreeSelectionStore);
    fixture = TestBed.createComponent(NodeConfigPanelComponent);
    component = fixture.componentInstance;
  });

  afterEach(() => localStorage.clear());

  async function openPlan(): Promise<void> {
    await planStore.createPlan('Plan');
  }

  function addAndSelect(type: string): string {
    const root = planStore.rootNode()!;
    const tg = type === 'thread-group' ? root.id : planStore.addNode(root.id, 'thread-group' as NodeType);
    const id = type === 'thread-group' ? planStore.addNode(root.id, 'thread-group' as NodeType) : planStore.addNode(tg, type as NodeType);
    selectionStore.selectNode(id);
    fixture.detectChanges();
    return id;
  }

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  it('shows the empty plan message without a plan', () => {
    fixture.detectChanges();
    expect(text()).toContain('No plans yet: create one or import a HOCON/JMeter file');
  });

  it('shows the plan overview with a Run button when no node is selected', async () => {
    await openPlan();
    fixture.detectChanges();
    expect(text()).toContain('Select one in the tree to configure it');
    expect(text()).toContain('Run plan');
  });

  describe('root node', () => {
    beforeEach(async () => {
      await openPlan();
      selectionStore.selectNode(planStore.rootNode()!.id);
      fixture.detectChanges();
    });

    it('shows the Plan tab only', () => {
      expect(component.isRoot()).toBe(true);
      expect(text()).toContain('Plan');
      expect(text()).not.toContain('Advanced');
      expect(text()).not.toContain('AI Auto-Fill');
    });

    it('writes tags to the plan', () => {
      component.updateTags('smoke, api, ');
      expect(planStore.plan()?.tags).toEqual(['smoke', 'api']);
    });

    it('adds, edits and removes variables', () => {
      component.addVariable();
      component.updateVariable(0, 'name', 'host');
      component.updateVariable(0, 'value', 'example.com');
      expect(planStore.plan()?.variables).toEqual([expect.objectContaining({ name: 'host', value: 'example.com' })]);
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('[aria-label="Variable description"]')).toBeNull();
      component.removeVariable(0);
      expect(planStore.plan()?.variables).toEqual([]);
    });
  });

  describe('http-request node', () => {
    let id: string;
    beforeEach(async () => {
      await openPlan();
      id = addAndSelect('http-request');
    });

    const node = () => planStore.getNode(id)!;

    it('renders the schema fields', () => {
      expect(text()).toContain('Method');
      expect(text()).toContain('Query parameters');
      expect(text()).not.toContain('unsupported');
    });

    it('sets and clears config keys', () => {
      component.setConfig('path', '/users');
      expect(node().config['path']).toBe('/users');
      component.setConfig('path', '');
      expect('path' in node().config).toBe(false);
    });

    it('edits rows', () => {
      const field = component.fields().find((f) => f.key === 'parameters') as FieldDef;
      component.addRow(field);
      component.setRowCell('parameters', 0, field.columns![0], 'q');
      expect(component.rows('parameters')[0]).toEqual(expect.objectContaining({ name: 'q' }));
      component.removeRow('parameters', 0);
      expect(node().config['parameters']).toBeUndefined();
    });

    it('rejects invalid JSON in the JSON tab and applies valid JSON', () => {
      component.setConfigJson('{bad');
      expect(component.fieldError('$config')).toContain('Invalid JSON');
      component.setConfigJson('[]');
      expect(component.fieldError('$config')).toBe('The config must be a JSON object');
      component.setConfigJson('{"method":"POST"}');
      expect(component.fieldError('$config')).toBeNull();
      expect(node().config).toEqual({ method: 'POST' });
    });

    it('writes node-level timeout, retries and continueOnError', () => {
      component.updateNode({ timeout: 5000, retries: 2, continueOnError: true });
      expect(node().timeout).toBe(5000);
      expect(node().retries).toBe(2);
      expect(node().continueOnError).toBe(true);
      const json = JSON.stringify(planStore.toPlanJson());
      expect(json).toContain('"timeout":5000');
      expect(json).toContain('"retries":2');
      expect(json).toContain('"continueOnError":true');
    });

    it('disables AI Auto-Fill when AI is not configured', () => {
      const btn: HTMLButtonElement | null = fixture.nativeElement.querySelector('p-button[label="AI Auto-Fill"] button');
      expect(btn?.disabled).toBe(true);
      expect(fixture.nativeElement.querySelector('app-auto-fill-dialog')).toBeNull();
    });

    it('enables AI Auto-Fill when AI is configured', () => {
      aiConfigured.set(true);
      fixture.detectChanges();
      const btn: HTMLButtonElement | null = fixture.nativeElement.querySelector('p-button[label="AI Auto-Fill"] button');
      expect(btn?.disabled).toBe(false);
      expect(fixture.nativeElement.querySelector('app-auto-fill-dialog')).toBeTruthy();
    });

    it('merges auto-fill values into the config', () => {
      component.applyAutoFillSuggestions({ values: { path: '/ai' } } as never);
      expect(node().config['path']).toBe('/ai');
      expect(node().config['method']).toBe('GET');
    });
  });

  it('edits map fields (graphql headers)', async () => {
    await openPlan();
    const id = addAndSelect('graphql-request');
    component.addMapEntry('headers');
    component.setMapEntry('headers', 0, 'X-Test', '1');
    expect(planStore.getNode(id)!.config['headers']).toEqual({ 'X-Test': '1' });
    component.removeMapEntry('headers', 0);
    expect(planStore.getNode(id)!.config['headers']).toBeUndefined();
  });

  it('validates json fields (graphql variables)', async () => {
    await openPlan();
    const id = addAndSelect('graphql-request');
    component.setJson('variables', '{oops');
    expect(component.fieldError('variables')).toContain('Invalid JSON');
    component.setJson('variables', '{"a":1}');
    expect(component.fieldError('variables')).toBeNull();
    expect(planStore.getNode(id)!.config['variables']).toEqual({ a: 1 });
  });

  describe('r7-web number, JSON and node fields', () => {
    beforeEach(async () => {
      await openPlan();
    });

    const field = (key: string) => component.fields().find((f) => f.key === key) as FieldDef;
    const numberInput = (key: string) => fixture.nativeElement.querySelector(`#f-${key}`) as HTMLInputElement;

    it('r7-web A-21: "2.5" in threads shows an error, is not saved and blocks Save', async () => {
      const id = addAndSelect('thread-group');
      const before = planStore.getNode(id)!.config['threads'];
      component.commitNumber(field('threads'), '2.5');
      fixture.detectChanges();
      expect(planStore.getNode(id)!.config['threads']).toBe(before);
      expect(text()).toContain('Must be a whole number ≥ 1');
      expect(numberInput('threads').value).toBe('2.5');
      const api = TestBed.inject(PlansApiService) as unknown as { update: ReturnType<typeof vi.fn> };
      await planStore.savePlan();
      expect(api.update).not.toHaveBeenCalled();
      expect(planStore.error()).toContain('Fix the invalid fields before saving');
      expect(planStore.error()).toContain('Threads (users)');
    });

    it('r7-web A-21: a minus sign and a whole number are accepted where min allows', () => {
      const id = addAndSelect('thread-group');
      component.commitNumber(field('loops'), '-1');
      expect(planStore.getNode(id)!.config['loops']).toBe(-1);
      component.commitNumber(field('threads'), '0');
      expect(component.fieldError('threads')).toBe('Must be a whole number ≥ 1');
      component.commitNumber(field('threads'), '12');
      expect(component.fieldError('threads')).toBeNull();
      expect(planStore.getNode(id)!.config['threads']).toBe(12);
    });

    it('r7-web A-21: a decimal field keeps the fraction', () => {
      const id = addAndSelect('constant-throughput-timer');
      component.commitNumber(field('throughput'), '2.5');
      expect(planStore.getNode(id)!.config['throughput']).toBe(2.5);
      expect(component.fieldError('throughput')).toBeNull();
    });

    it('r7-web A-21: an empty number field removes the key', () => {
      const id = addAndSelect('thread-group');
      component.commitNumber(field('duration'), '30');
      component.commitNumber(field('duration'), '');
      expect('duration' in planStore.getNode(id)!.config).toBe(false);
    });

    it('r7-web A-25: a ${users} value shows as text with the expression hint and is stored as a string', () => {
      const id = addAndSelect('thread-group');
      component.commitNumber(field('threads'), '${users}');
      fixture.detectChanges();
      expect(planStore.getNode(id)!.config['threads']).toBe('${users}');
      expect(numberInput('threads').value).toBe('${users}');
      expect(text()).toContain('expression, resolved at run time');
    });

    it('r7-web A-22: invalid text and its error come back after selecting another node', () => {
      const id = addAndSelect('thread-group');
      component.commitNumber(field('threads'), 'abc');
      selectionStore.selectNode(planStore.rootNode()!.id);
      fixture.detectChanges();
      selectionStore.selectNode(id);
      fixture.detectChanges();
      expect(numberInput('threads').value).toBe('abc');
      expect(component.fieldError('threads')).toBe('Must be a whole number ≥ 1');
    });

    it('r7-web A-22: invalid JSON in a field and in the JSON tab blocks Save and is kept on reselect', async () => {
      const id = addAndSelect('graphql-request');
      component.setJson('variables', '{oops');
      component.setConfigJson('{bad');
      selectionStore.selectNode(planStore.rootNode()!.id);
      fixture.detectChanges();
      selectionStore.selectNode(id);
      fixture.detectChanges();
      expect(component.jsonText('variables')).toBe('{oops');
      expect(component.configJson()).toBe('{bad');
      await planStore.savePlan();
      expect(planStore.error()).toContain('Variables');
      expect(planStore.error()).toContain('Config JSON');
    });

    it('r7-web A-22: a refused Save selects the node and opens the JSON tab for an invalid config', async () => {
      const id = addAndSelect('http-request');
      component.setConfigJson('{bad');
      component.activeTab.set('advanced');
      selectionStore.selectNode(planStore.rootNode()!.id);
      fixture.detectChanges();
      await planStore.savePlan();
      TestBed.tick();
      expect(selectionStore.selectedNode()?.id).toBe(id);
      expect(component.activeTab()).toBe('json');
    });

    it('r7-web A-2: timeout text keeps "3000" as a number and "1s" as a string; retries the same', () => {
      const id = addAndSelect('http-request');
      component.setNodeScalar('timeout', '3000');
      expect(planStore.getNode(id)!.timeout).toBe(3000);
      component.setNodeScalar('timeout', '1s');
      expect(planStore.getNode(id)!.timeout).toBe('1s');
      expect(JSON.stringify(planStore.toPlanJson())).toContain('"timeout":"1s"');
      component.setNodeScalar('retries', '${n}');
      expect(planStore.getNode(id)!.retries).toBe('${n}');
      component.setNodeScalar('timeout', '');
      expect(planStore.getNode(id)!.timeout).toBeUndefined();
    });

    it('r7-web A-2: a loaded string timeout shows in the Advanced tab', () => {
      const id = addAndSelect('http-request');
      planStore.updateNode(id, { timeout: '3000' });
      component.activeTab.set('advanced');
      fixture.detectChanges();
      const input = fixture.nativeElement.querySelector('#node-timeout') as HTMLInputElement;
      expect(input.value).toBe('3000');
    });

    it('r7-web A-2: continueOnError "yes" shows as checked', () => {
      const id = addAndSelect('http-request');
      planStore.updateNode(id, { continueOnError: 'yes' });
      expect(component.isOn(planStore.getNode(id)!.continueOnError)).toBe(true);
    });

    it('r7-web A-3: the plan checkbox reads stopOnError "yes" and writes a boolean, keeping other settings', () => {
      planStore.updatePlan({ settings: { stopOnError: 'yes', parallel: 2 } });
      selectionStore.selectNode(planStore.rootNode()!.id);
      fixture.detectChanges();
      expect(component.planStopOnError()).toBe(true);
      component.setPlanStopOnError(false);
      expect(planStore.plan()?.settings).toEqual({ stopOnError: false, parallel: 2 });
    });

    it('r7-web A-24: a new postgresql-request has an empty host, port 5432 and required markers', () => {
      const id = addAndSelect('postgresql-request');
      const config = planStore.getNode(id)!.config;
      expect(config['host']).toBe('');
      expect(config['port']).toBe(5432);
      expect(field('host').required).toBe(true);
      expect(field('database').required).toBe(true);
      expect(field('user').required).toBe(true);
      expect(numberInput('port').placeholder).toBe('5432 (default)');
    });
  });

  it('shows an unsupported badge and notice for unknown types', async () => {
    await openPlan();
    const root = planStore.rootNode()!;
    const tg = planStore.addNode(root.id, 'thread-group' as NodeType);
    const id = planStore.addNode(tg, 'http-request' as NodeType);
    planStore.updateNode(id, { type: 'mystery-sampler' as NodeType });
    selectionStore.selectNode(id);
    fixture.detectChanges();
    expect(component.supported()).toBe(false);
    expect(text()).toContain('unsupported');
    expect(text()).not.toContain('AI Auto-Fill');
  });
});
