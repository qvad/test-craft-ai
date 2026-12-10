import { TestBed } from '@angular/core/testing';
import { TestPlanStore } from './test-plan.store';
import { PlansApiService } from '../api/plans-api.service';
import { PlanDetail } from '../api/api-types';

const DRAFT_PREFIX = 'testcraft-draft:';

function detail(overrides: Partial<PlanDetail> = {}): PlanDetail {
  return {
    id: 'srv-1',
    name: 'Server plan',
    version: 2,
    nodeCount: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    nodes: [{ id: 'tg', name: 'Users', type: 'thread-group', enabled: true, config: { threads: 1 } }],
    ...overrides
  };
}

describe('TestPlanStore', () => {
  let store: TestPlanStore;
  let api: Record<'list' | 'getPlan' | 'create' | 'update', ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    localStorage.clear();
    api = {
      list: vi.fn().mockResolvedValue({
        items: [{ id: 'srv-1', name: 'Server plan', version: 2, tags: [], createdAt: 'x', updatedAt: 'y' }],
        total: 1, page: 1, limit: 100, totalPages: 1
      }),
      getPlan: vi.fn().mockResolvedValue(detail()),
      create: vi.fn().mockResolvedValue({ id: 'srv-new', name: 'New', version: 1, createdAt: '2026-01-01T00:00:00.000Z' }),
      update: vi.fn().mockResolvedValue({ id: 'srv-1', version: 3, updatedAt: '2026-01-03T00:00:00.000Z' })
    };
    TestBed.configureTestingModule({ providers: [{ provide: PlansApiService, useValue: api }] });
    store = TestBed.inject(TestPlanStore);
  });

  afterEach(() => localStorage.clear());

  it('starts empty', () => {
    expect(store.plan()).toBeNull();
    expect(store.nodes()).toEqual([]);
    expect(store.plans()).toEqual([]);
    expect(store.isDirty()).toBe(false);
  });

  describe('loadPlans', () => {
    it('lists server plans', async () => {
      await store.loadPlans();
      expect(store.plans().map((p) => p.id)).toEqual(['srv-1']);
    });

    it('shows an empty list (no mock data) when the server has none', async () => {
      api.list.mockResolvedValueOnce({ items: [], total: 0, page: 1, limit: 100, totalPages: 0 });
      await store.loadPlans();
      expect(store.plans()).toEqual([]);
      expect(store.error()).toBeNull();
    });

    it('sets an error and keeps local drafts when the API fails', async () => {
      api.create.mockRejectedValueOnce({ status: 0, message: 'API server is not reachable' });
      await store.createPlan('Offline plan');
      api.list.mockRejectedValueOnce({ status: 0, message: 'API server is not reachable' });
      await store.loadPlans();
      expect(store.error()).toContain('API server is not reachable');
      expect(store.plans().map((p) => [p.name, p.draft])).toEqual([['Offline plan', true]]);
    });
  });

  describe('loadPlan', () => {
    it('loads a server plan into the tree', async () => {
      expect(await store.loadPlan('srv-1')).toBe(true);
      expect(store.plan()?.id).toBe('srv-1');
      expect(store.plan()?.persisted).toBe(true);
      expect(store.rootNode()?.name).toBe('Server plan');
      expect(store.getNode('tg')?.parentId).toBe('root-srv-1');
      expect(store.isDirty()).toBe(false);
    });

    it('prefers a local draft made from the same server version', async () => {
      await store.loadPlan('srv-1');
      store.updateNode('tg', { name: 'Edited' });
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({ providers: [{ provide: PlansApiService, useValue: api }] });
      const fresh = TestBed.inject(TestPlanStore);
      await fresh.loadPlan('srv-1');
      expect(fresh.getNode('tg')?.name).toBe('Edited');
      expect(fresh.isDirty()).toBe(true);
    });

    it('loads the server version over a draft older than it, and keeps the draft (A-7)', async () => {
      await store.loadPlan('srv-1');
      store.updateNode('tg', { name: 'Edited' });
      api.getPlan.mockResolvedValueOnce(detail({ version: 5 }));
      await store.loadPlan('srv-1');
      expect(store.getNode('tg')?.name).toBe('Users');
      expect(localStorage.getItem(DRAFT_PREFIX + 'srv-1')).toContain('Edited');
      expect(store.staleDraft()).toEqual({ draftVersion: 2, currentVersion: 5 });
    });

    it('returns false with an error when the plan cannot be read and no draft exists', async () => {
      api.getPlan.mockRejectedValueOnce({ status: 404, message: 'Plan not found' });
      expect(await store.loadPlan('missing')).toBe(false);
      expect(store.error()).toBe('Could not open plan: Plan not found');
    });
  });

  describe('createPlan and savePlan', () => {
    it('creates on the server (POST) and adopts the server id', async () => {
      const id = await store.createPlan('New', 'desc');
      expect(id).toBe('srv-new');
      expect(api.create).toHaveBeenCalledWith({ name: 'New', description: 'desc', nodes: [] });
      expect(store.plan()?.persisted).toBe(true);
      expect(store.rootNode()?.testPlanId).toBe('srv-new');
      expect(store.isDirty()).toBe(false);
      expect(store.plans().map((p) => p.id)).toContain('srv-new');
    });

    it('updates an existing plan with PUT and the full plan JSON', async () => {
      await store.loadPlan('srv-1');
      store.updateNode('tg', { timeout: 1000, retries: 1, continueOnError: true });
      expect(await store.savePlan()).toBe(true);
      const [id, json] = api.update.mock.calls[0];
      expect(id).toBe('srv-1');
      expect(json.nodes[0]).toMatchObject({ id: 'tg', timeout: 1000, retries: 1, continueOnError: true });
      expect(store.plan()?.version).toBe(3);
      expect(store.isDirty()).toBe(false);
    });

    it('keeps a local draft when the save fails', async () => {
      await store.loadPlan('srv-1');
      store.updateNode('tg', { name: 'Edited' });
      api.update.mockRejectedValueOnce({ status: 500, message: 'disk full' });
      expect(await store.savePlan()).toBe(false);
      expect(store.error()).toBe('Save failed, kept a local draft: disk full');
      expect(store.isDirty()).toBe(true);
      expect(localStorage.getItem(DRAFT_PREFIX + 'srv-1')).toContain('Edited');
    });
  });

  describe('tree edits', () => {
    beforeEach(async () => {
      await store.loadPlan('srv-1');
    });

    it('addNode uses the registry default config and marks dirty', () => {
      const id = store.addNode('tg', 'http-request');
      expect(store.getNode(id)?.config).toMatchObject({ method: 'GET' });
      expect(store.getNode('tg')?.children).toContain(id);
      expect(store.isDirty()).toBe(true);
    });

    it('deleteNode removes the node and its descendants', () => {
      const req = store.addNode('tg', 'http-request');
      const assertion = store.addNode(req, 'response-assertion');
      store.deleteNode(req);
      expect(store.getNode(req)).toBeUndefined();
      expect(store.getNode(assertion)).toBeUndefined();
      expect(store.getNode('tg')?.children).toEqual([]);
    });

    it('moveNode reorders and renumbers siblings', () => {
      const a = store.addNode('tg', 'http-request', 'A');
      const b = store.addNode('tg', 'http-request', 'B');
      store.moveNode(b, 'tg', 0);
      expect(store.getNode('tg')?.children).toEqual([b, a]);
      expect(store.getNode(b)?.order).toBe(0);
      expect(store.getNode(a)?.order).toBe(1);
    });

    it('duplicateNode copies the subtree with new ids', () => {
      const req = store.addNode('tg', 'http-request');
      store.addNode(req, 'response-assertion');
      const copy = store.duplicateNode(req);
      expect(copy).not.toBe(req);
      expect(store.getNode(copy)?.children).toHaveLength(1);
      expect(store.getNode(copy)?.children[0]).not.toBe(store.getNode(req)?.children[0]);
    });

    it('toggleNodeEnabled flips enabled', () => {
      store.toggleNodeEnabled('tg');
      expect(store.getNode('tg')?.enabled).toBe(false);
    });

    it('renaming the root renames the plan', () => {
      store.updateNode('root-srv-1', { name: 'Renamed' });
      expect(store.plan()?.name).toBe('Renamed');
      expect(store.toPlanJson().name).toBe('Renamed');
    });

    it('updatePlan sets tags, variables and settings in the plan JSON', () => {
      store.updatePlan({ tags: ['smoke'], variables: [{ id: '1', name: 'host', value: 'x' }], settings: { stopOnError: true } });
      const json = store.toPlanJson();
      expect(json.tags).toEqual(['smoke']);
      expect(json.variables).toEqual({ host: 'x' });
      expect(json.settings).toEqual({ stopOnError: true });
    });

    it('expanding and collapsing does not mark the plan dirty', () => {
      store.collapseAll();
      store.expandAll();
      store.toggleNodeExpanded('root-srv-1');
      expect(store.isDirty()).toBe(false);
    });
  });

  describe('r7-web round 7', () => {
    it('r7-web A-7: Restore puts the stale draft in the tree as unsaved edits on the current version', async () => {
      await store.loadPlan('srv-1');
      store.updateNode('tg', { name: 'Edited' });
      api.getPlan.mockResolvedValueOnce(detail({ version: 5 }));
      await store.loadPlan('srv-1');
      store.restoreStaleDraft();
      expect(store.getNode('tg')?.name).toBe('Edited');
      expect(store.isDirty()).toBe(true);
      expect(store.plan()?.version).toBe(5);
      expect(store.staleDraft()).toBeNull();
      await store.savePlan();
      expect(api.update.mock.calls[0][2]).toBe(5);
    });

    it('r7-web A-7: Discard removes the stale draft', async () => {
      await store.loadPlan('srv-1');
      store.updateNode('tg', { name: 'Edited' });
      api.getPlan.mockResolvedValueOnce(detail({ version: 5 }));
      await store.loadPlan('srv-1');
      store.discardStaleDraft();
      expect(store.staleDraft()).toBeNull();
      expect(localStorage.getItem(DRAFT_PREFIX + 'srv-1')).toBeNull();
      expect(store.getNode('tg')?.name).toBe('Users');
    });

    it('r7-web A-8: save sends expectedVersion; a 409 sets the conflict and keeps the draft', async () => {
      await store.loadPlan('srv-1');
      store.updateNode('tg', { name: 'Mine' });
      api.update.mockRejectedValueOnce({
        status: 409, message: 'The plan changed since you loaded it (now version 4)',
        body: { statusCode: 409, error: 'Conflict', message: 'The plan changed', currentVersion: 4 }
      });
      expect(await store.savePlan()).toBe(false);
      expect(api.update.mock.calls[0][2]).toBe(2);
      expect(store.conflict()).toEqual({ currentVersion: 4 });
      expect(store.error()).toContain('Someone saved version 4');
      expect(localStorage.getItem(DRAFT_PREFIX + 'srv-1')).toContain('Mine');
      expect(store.isDirty()).toBe(true);
    });

    it('r7-web A-8: Overwrite resends with the server version', async () => {
      await store.loadPlan('srv-1');
      store.updateNode('tg', { name: 'Mine' });
      api.update.mockRejectedValueOnce({ status: 409, message: 'x', body: { currentVersion: 4 } });
      await store.savePlan();
      api.update.mockResolvedValueOnce({ id: 'srv-1', version: 5, updatedAt: '2026-01-03T00:00:00.000Z' });
      expect(await store.savePlan({ overwrite: true })).toBe(true);
      expect(api.update.mock.calls[1][2]).toBe(4);
      expect(store.conflict()).toBeNull();
      expect(store.plan()?.version).toBe(5);
    });

    it('r7-web A-8: Reload loads the server version and offers the draft back', async () => {
      await store.loadPlan('srv-1');
      store.updateNode('tg', { name: 'Mine' });
      api.update.mockRejectedValueOnce({ status: 409, message: 'x', body: { currentVersion: 4 } });
      await store.savePlan();
      api.getPlan.mockResolvedValueOnce(detail({ version: 4 }));
      await store.reloadAfterConflict();
      expect(store.conflict()).toBeNull();
      expect(store.getNode('tg')?.name).toBe('Users');
      expect(store.staleDraft()).toEqual({ draftVersion: 2, currentVersion: 4 });
    });

    it('r7-web A-23: a save sets the notice "Saved version N"', async () => {
      await store.loadPlan('srv-1');
      store.updateNode('tg', { name: 'x' });
      await store.savePlan();
      expect(store.notice()).toBe('Saved version 3');
    });

    it('r7-web A-6: discardChanges drops the draft and marks the plan clean', async () => {
      await store.loadPlan('srv-1');
      store.updateNode('tg', { name: 'Edited' });
      store.discardChanges();
      expect(store.isDirty()).toBe(false);
      expect(localStorage.getItem(DRAFT_PREFIX + 'srv-1')).toBeNull();
      expect(api.update).not.toHaveBeenCalled();
    });

    it('r7-web A-22: save is refused while a field holds invalid text and asks to focus it', async () => {
      await store.loadPlan('srv-1');
      store.setInvalidField('tg', 'threads', { text: '2.5', error: 'Must be a whole number ≥ 1', label: 'Threads' });
      expect(await store.savePlan()).toBe(false);
      expect(api.update).not.toHaveBeenCalled();
      expect(store.error()).toBe('Fix the invalid fields before saving: Users / Threads');
      expect(store.focusRequest()).toMatchObject({ nodeId: 'tg', field: 'threads' });
      expect(store.invalidField('tg', 'threads')?.text).toBe('2.5');
      store.setInvalidField('tg', 'threads', null);
      expect(await store.savePlan()).toBe(true);
    });

    it('r7-web A-22: deleting the node clears its invalid fields', async () => {
      await store.loadPlan('srv-1');
      const req = store.addNode('tg', 'http-request');
      store.setInvalidField(req, 'body', { text: '{', error: 'Invalid JSON', label: 'Body' });
      store.deleteNode('tg');
      expect(store.invalidFields().size).toBe(0);
    });

    it('r7-web A-4: duplicateNode copies extra keys and gives the copy its own id', async () => {
      api.getPlan.mockResolvedValueOnce(detail({
        nodes: [{ id: 'tg', name: 'Users', type: 'thread-group', config: {}, children: [
          { id: 'r', name: 'R', type: 'http-request', retryDelay: '1s', config: {} }
        ] }]
      }));
      await store.loadPlan('srv-1');
      const copy = store.duplicateNode('r');
      const json = store.toPlanJson();
      const children = json.nodes[0].children!;
      expect(children.map((c) => c.id)).toEqual(['r', copy]);
      expect(children[1]['retryDelay']).toBe('1s');
    });
  });
});
