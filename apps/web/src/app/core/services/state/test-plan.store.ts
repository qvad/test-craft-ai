import { Injectable, computed, signal, inject } from '@angular/core';
import { PlanSummary, TestPlan, TreeNode, NodeType } from '../../../shared/models';
import { PlansApiService } from '../api/plans-api.service';
import { ApiError } from '../api/base-api.service';
import { PlanJson } from '../api/api-types';
import { NodeRegistryService } from '../node-registry.service';
import { PlanMeta, planDetailToTree, planJsonToTree, treeToPlanJson } from './plan-json';

const DRAFT_PREFIX = 'testcraft-draft:';
/** localStorage key of the last opened saved plan. */
export const LAST_PLAN_KEY = 'testcraft-last-plan-id';

/** An action (open, create, import) that waits because the open plan has unsaved edits. */
export interface LeavePrompt {
  planName: string;
  action: () => unknown;
}

/** Unsaved edits kept in localStorage so a reload or an API outage loses nothing. */
interface PlanDraft {
  json: PlanJson;
  meta: { id: string; version: number; persisted: boolean };
  savedAt: string;
}

function generateId(): string {
  return crypto.randomUUID();
}

/** A field whose typed text is not valid yet (A-22): kept until it is fixed. */
export interface InvalidField {
  /** The text the user typed. */
  text: string;
  /** Why the text is not valid. */
  error: string;
  /** The field label shown in messages. */
  label: string;
}

/** A local draft made from an older server version (A-7). */
export interface StaleDraft {
  draftVersion: number;
  currentVersion: number;
}

/** PUT answered 409: another client saved the plan (A-8). */
export interface SaveConflict {
  currentVersion: number;
}

/** Asks the tree to select a node and the panel to focus a field. */
export interface FocusRequest {
  nodeId: string;
  field: string;
  seq: number;
}

/** The server version from a 409 body (`currentVersion`), else null. */
function conflictVersion(e: unknown): number | null {
  const error = e as ApiError | undefined;
  if (!error || error.status !== 409) return null;
  const body = error.body as { currentVersion?: unknown } | undefined;
  return typeof body?.currentVersion === 'number' ? body.currentVersion : null;
}

function messageOf(e: unknown, fallback: string): string {
  if (e && typeof e === 'object' && 'message' in e && typeof (e as ApiError).message === 'string') {
    return (e as ApiError).message;
  }
  return fallback;
}

/**
 * State of the open test plan and the plan list.
 *
 * Plans live on the API server (/api/v1/plans). Unsaved edits are mirrored
 * to a localStorage draft, which is cleared after a successful save.
 */
@Injectable({
  providedIn: 'root'
})
export class TestPlanStore {
  private readonly plansApi = inject(PlansApiService);
  private readonly nodeRegistry = inject(NodeRegistryService);

  private readonly _plan = signal<TestPlan | null>(null);
  private readonly _nodes = signal<Map<string, TreeNode>>(new Map());
  private readonly _isDirty = signal(false);
  private readonly _isLoading = signal(false);
  private readonly _isSaving = signal(false);
  private readonly _error = signal<string | null>(null);
  private readonly _plans = signal<PlanSummary[]>([]);
  private readonly _version = signal(0);
  private readonly _staleDraft = signal<StaleDraft | null>(null);
  private readonly _conflict = signal<SaveConflict | null>(null);
  private readonly _invalidFields = signal<Map<string, Map<string, InvalidField>>>(new Map());
  private readonly _focusRequest = signal<FocusRequest | null>(null);
  private readonly _notice = signal<string | null>(null);
  private readonly _leavePrompt = signal<LeavePrompt | null>(null);

  /** Set while "Unsaved changes in <name>: Save / Discard / Cancel" waits for an answer. */
  readonly leavePrompt = this._leavePrompt.asReadonly();
  /** The stale draft itself, kept in memory: later edits overwrite the stored draft. */
  private pendingStaleDraft: PlanDraft | null = null;

  /** A local draft from an older server version that waits for Restore or Discard. */
  readonly staleDraft = this._staleDraft.asReadonly();

  /** Set when a save was refused because the server has a newer version. */
  readonly conflict = this._conflict.asReadonly();

  /** Fields with text that is not valid yet, by node id and field key. */
  readonly invalidFields = this._invalidFields.asReadonly();

  /** The last request to select a node and focus one of its fields. */
  readonly focusRequest = this._focusRequest.asReadonly();

  /** A short success message, such as "Saved version 4". */
  readonly notice = this._notice.asReadonly();

  /** Currently loaded test plan */
  readonly plan = this._plan.asReadonly();

  /** All nodes as an array */
  readonly nodes = computed(() => Array.from(this._nodes().values()));

  /** Nodes indexed by ID for fast lookup */
  readonly nodesMap = this._nodes.asReadonly();

  /** Whether there are unsaved changes */
  readonly isDirty = this._isDirty.asReadonly();

  readonly isLoading = this._isLoading.asReadonly();
  readonly isSaving = this._isSaving.asReadonly();

  /** Last error message, if any */
  readonly error = this._error.asReadonly();

  /** Plans on the server, plus local drafts that were never saved */
  readonly plans = this._plans.asReadonly();

  /** Version counter, incremented on every tree change */
  readonly version = this._version.asReadonly();

  /** The root node of the current plan's tree */
  readonly rootNode = computed(() => {
    const plan = this._plan();
    if (!plan) return null;
    return this._nodes().get(plan.rootNodeId) ?? null;
  });

  // ============================================================
  // Plan list and persistence
  // ============================================================

  async loadPlans(): Promise<void> {
    this._isLoading.set(true);
    const drafts = this.localOnlyDraftSummaries();
    try {
      const response = await this.plansApi.list();
      const serverPlans: PlanSummary[] = response.items.map((item) => ({ ...item, tags: item.tags ?? [] }));
      this._plans.set([...serverPlans, ...drafts]);
    } catch (e) {
      this._plans.set(drafts);
      this._error.set(`Could not load plans: ${messageOf(e, 'API error')}`);
    } finally {
      this._isLoading.set(false);
    }
  }

  /**
   * Opens a plan. A local draft wins over the server copy when it was made
   * from the same or a newer server version. A draft from an older version
   * is kept and offered with `staleDraft` (Restore or Discard).
   */
  async loadPlan(planId: string): Promise<boolean> {
    this._isLoading.set(true);
    this._error.set(null);
    this._staleDraft.set(null);
    this.pendingStaleDraft = null;
    this._conflict.set(null);
    const draft = this.readDraft(planId);
    try {
      if (draft && !draft.meta.persisted) {
        this.applyDraft(draft);
        return true;
      }
      const detail = await this.plansApi.getPlan(planId);
      if (draft && draft.meta.version >= detail.version) {
        this.applyDraft(draft);
      } else {
        const { plan, nodes } = planDetailToTree(detail);
        this.setState(plan, nodes, false);
        if (draft) {
          this.pendingStaleDraft = draft;
          this._staleDraft.set({ draftVersion: draft.meta.version, currentVersion: detail.version });
        }
      }
      return true;
    } catch (e) {
      if (draft) {
        this.applyDraft(draft);
        this._error.set(`Showing the local draft: ${messageOf(e, 'API error')}`);
        return true;
      }
      this._error.set(`Could not open plan: ${messageOf(e, 'API error')}`);
      return false;
    } finally {
      this._isLoading.set(false);
    }
  }

  /**
   * Creates a plan with an empty tree and saves it to the server. If the
   * server is unreachable the plan stays a local draft.
   * @returns the plan id (the server id when the save succeeded)
   */
  async createPlan(name: string, description = ''): Promise<string> {
    const id = generateId();
    const { plan, nodes } = planJsonToTree({ name, description, nodes: [] }, { id, version: 0, persisted: false });
    this.setState(plan, nodes, true);
    this.writeDraft();
    await this.savePlan();
    return this._plan()?.id ?? id;
  }

  /**
   * Saves the open plan: POST for a new plan, PUT for an existing one.
   * PUT sends `expectedVersion`; a 409 sets `conflict` and keeps the draft.
   * `overwrite` saves over the version named in `conflict`.
   * Refused while a field holds invalid text (`invalidFields`).
   */
  async savePlan(options: { overwrite?: boolean } = {}): Promise<boolean> {
    const plan = this._plan();
    if (!plan) return false;
    if (!this.checkValid('saving')) return false;

    this._isSaving.set(true);
    this._error.set(null);
    this._notice.set(null);
    const json = this.toPlanJson();
    try {
      if (plan.persisted) {
        const conflict = this._conflict();
        const expectedVersion = options.overwrite && conflict ? conflict.currentVersion : plan.version;
        const updated = await this.plansApi.update(plan.id, json, expectedVersion);
        this._plan.set({ ...plan, name: json.name, version: updated.version, updatedAt: new Date(updated.updatedAt) });
        this.removeDraft(plan.id);
      } else {
        const created = await this.plansApi.create(json);
        this.removeDraft(plan.id);
        this.adoptServerId(created.id, created.version);
      }
      this._conflict.set(null);
      this._isDirty.set(false);
      this.upsertSummary();
      this._notice.set(`Saved version ${this._plan()?.version}`);
      return true;
    } catch (e) {
      this.writeDraft();
      const currentVersion = conflictVersion(e);
      if (currentVersion !== null) {
        this._conflict.set({ currentVersion });
        this._error.set(`Someone saved version ${currentVersion} of this plan. Your edits are kept as a local draft.`);
        return false;
      }
      this._error.set(`Save failed, kept a local draft: ${messageOf(e, 'API error')}`);
      return false;
    } finally {
      this._isSaving.set(false);
    }
  }

  /**
   * After a 409: loads the server version. The local draft stays and is
   * offered as a stale draft (Restore or Discard).
   */
  async reloadAfterConflict(): Promise<boolean> {
    const plan = this._plan();
    if (!plan) return false;
    this._conflict.set(null);
    return this.loadPlan(plan.id);
  }

  /** Puts the stale draft in the tree as unsaved edits on the current server version. */
  restoreStaleDraft(): void {
    const stale = this._staleDraft();
    const plan = this._plan();
    const draft = this.pendingStaleDraft;
    if (!stale || !plan || !draft) return;
    const { plan: restored, nodes } = planJsonToTree(draft.json, {
      id: plan.id,
      version: stale.currentVersion,
      persisted: true,
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
    });
    this._staleDraft.set(null);
    this.pendingStaleDraft = null;
    this.setState(restored, nodes, true);
    this.writeDraft();
  }

  /** Deletes the stale draft and keeps the server version. */
  discardStaleDraft(): void {
    const plan = this._plan();
    this._staleDraft.set(null);
    this.pendingStaleDraft = null;
    if (plan && !this._isDirty()) this.removeDraft(plan.id);
  }

  /**
   * Runs `action` (open another plan, create, import) now when the open plan
   * has no unsaved edits; else sets `leavePrompt` and waits for
   * `resolveLeave` (Save / Discard / Cancel). Nothing is saved implicitly.
   */
  async guardUnsaved(action: () => unknown): Promise<void> {
    const plan = this._plan();
    if (!plan || !this._isDirty()) {
      await action();
      return;
    }
    this._leavePrompt.set({ planName: plan.name, action });
  }

  /** The answer to `leavePrompt`. Save runs the action only when the save succeeds. */
  async resolveLeave(choice: 'save' | 'discard' | 'cancel'): Promise<void> {
    const prompt = this._leavePrompt();
    this._leavePrompt.set(null);
    if (!prompt || choice === 'cancel') return;
    if (choice === 'save') {
      if (!(await this.savePlan())) return;
    } else {
      this.discardChanges();
    }
    await prompt.action();
  }

  /** The plan to open when no plan is named: the last opened one, else the first in the list. */
  fallbackPlanId(): string | null {
    let lastPlanId: string | null = null;
    try {
      lastPlanId = localStorage.getItem(LAST_PLAN_KEY);
    } catch {
      // ignore
    }
    const plans = this._plans();
    return (plans.find((p) => p.id === lastPlanId) ?? plans[0])?.id ?? null;
  }

  /**
   * Drops the unsaved edits of the open plan: removes its local draft and
   * marks it clean. A plan that was never saved also leaves the plan list.
   * Call before opening another plan.
   */
  discardChanges(): void {
    const plan = this._plan();
    if (!plan) return;
    this.removeDraft(plan.id);
    this._isDirty.set(false);
    this._conflict.set(null);
    this._invalidFields.set(new Map());
    if (!plan.persisted) this._plans.update((plans) => plans.filter((p) => p.id !== plan.id));
  }

  // ============================================================
  // Invalid field text (A-22)
  // ============================================================

  /** Records typed text that is not valid yet, or clears it with `null`. */
  setInvalidField(nodeId: string, field: string, entry: InvalidField | null): void {
    const current = this._invalidFields();
    const forNode = current.get(nodeId);
    if (!entry && !forNode?.has(field)) return;
    const next = new Map(current);
    const nodeMap = new Map(forNode ?? []);
    if (entry) nodeMap.set(field, entry);
    else nodeMap.delete(field);
    if (nodeMap.size) next.set(nodeId, nodeMap);
    else next.delete(nodeId);
    this._invalidFields.set(next);
  }

  invalidField(nodeId: string, field: string): InvalidField | undefined {
    return this._invalidFields().get(nodeId)?.get(field);
  }

  /**
   * False when a field holds invalid text: sets the error
   * "Fix the invalid fields before <action>: <node> / <field>" and asks the
   * tree to select the first one.
   */
  checkValid(action: string): boolean {
    const invalid = this._invalidFields();
    if (invalid.size === 0) return true;
    const names: string[] = [];
    let first: { nodeId: string; field: string } | null = null;
    invalid.forEach((fields, nodeId) => {
      const nodeName = this._nodes().get(nodeId)?.name ?? nodeId;
      fields.forEach((entry, field) => {
        names.push(`${nodeName} / ${entry.label}`);
        if (!first) first = { nodeId, field };
      });
    });
    this._error.set(`Fix the invalid fields before ${action}: ${names.join(', ')}`);
    const target = first as { nodeId: string; field: string } | null;
    if (target) {
      this._focusRequest.set({ ...target, seq: (this._focusRequest()?.seq ?? 0) + 1 });
    }
    return false;
  }

  /** The open plan as API plan JSON. */
  toPlanJson(): PlanJson {
    const plan = this._plan();
    if (!plan) throw new Error('No plan is open');
    return treeToPlanJson(plan, this._nodes());
  }

  /** Updates plan-level fields that are not part of the tree. */
  updatePlan(updates: Partial<Pick<TestPlan, 'tags' | 'variables' | 'settings'>>): void {
    const plan = this._plan();
    if (!plan) return;
    this._plan.set({ ...plan, ...updates });
    this.markDirty();
  }

  clearError(): void {
    this._error.set(null);
  }

  clearNotice(): void {
    this._notice.set(null);
  }

  // ============================================================
  // Node queries and mutations
  // ============================================================

  getNode(nodeId: string): TreeNode | undefined {
    return this._nodes().get(nodeId);
  }

  updateNode(nodeId: string, updates: Partial<TreeNode>): void {
    this.updateNodeInternal(nodeId, (node) => ({ ...node, ...updates }));
    const plan = this._plan();
    if (plan && nodeId === plan.rootNodeId && (updates.name !== undefined || updates.description !== undefined)) {
      const root = this._nodes().get(nodeId)!;
      this._plan.set({ ...plan, name: root.name, description: root.description ?? '' });
    }
  }

  /**
   * Adds a new child node to a parent.
   * @returns The ID of the created node
   */
  addNode(parentId: string, type: NodeType, name?: string): string {
    const parent = this._nodes().get(parentId);
    if (!parent) throw new Error('Parent node not found');

    const metadata = this.nodeRegistry.get(type);
    if (!metadata) throw new Error('Unknown node type');

    const nodeId = generateId();
    const newNode: TreeNode = {
      id: nodeId,
      testPlanId: this._plan()?.id ?? '',
      parentId,
      type,
      name: name ?? metadata.label,
      order: parent.children.length,
      enabled: true,
      config: this.nodeRegistry.getDefaultConfig(type),
      children: [],
      expanded: true
    };

    const nodes = new Map(this._nodes());
    nodes.set(nodeId, newNode);
    nodes.set(parentId, { ...parent, children: [...parent.children, nodeId] });

    this._nodes.set(nodes);
    this.markDirty();

    return nodeId;
  }

  /** Deletes a node and all its descendants. */
  deleteNode(nodeId: string): void {
    const nodes = this._nodes();
    const node = nodes.get(nodeId);
    if (!node) return;

    const idsToDelete = this.collectDescendantIds(nodeId);
    idsToDelete.add(nodeId);

    const newNodes = new Map(nodes);
    idsToDelete.forEach((id) => newNodes.delete(id));
    if ([...idsToDelete].some((id) => this._invalidFields().has(id))) {
      const invalid = new Map(this._invalidFields());
      idsToDelete.forEach((id) => invalid.delete(id));
      this._invalidFields.set(invalid);
    }

    if (node.parentId) {
      const parent = newNodes.get(node.parentId);
      if (parent) {
        newNodes.set(node.parentId, {
          ...parent,
          children: parent.children.filter((id) => id !== nodeId)
        });
      }
    }

    this._nodes.set(newNodes);
    this.markDirty();
  }

  /**
   * Moves a node to a new parent at a specific index.
   * Moving a node into itself or its own descendant is ignored.
   */
  moveNode(nodeId: string, newParentId: string, newIndex: number): void {
    const nodes = new Map(this._nodes());
    const node = nodes.get(nodeId);
    if (!node) return;
    if (nodeId === newParentId || this.isDescendant(nodeId, newParentId)) return;

    const oldParentId = node.parentId;
    if (oldParentId) {
      const oldParent = nodes.get(oldParentId);
      if (oldParent) {
        const remaining = oldParent.children.filter((id) => id !== nodeId);
        nodes.set(oldParentId, { ...oldParent, children: remaining });
        if (oldParentId !== newParentId) this.renumber(nodes, remaining);
      }
    }

    const newParent = nodes.get(newParentId);
    if (!newParent) return;

    const newChildren = [...newParent.children];
    const index = Math.min(Math.max(0, newIndex), newChildren.length);
    newChildren.splice(index, 0, nodeId);
    nodes.set(newParentId, { ...newParent, children: newChildren });
    nodes.set(nodeId, { ...node, parentId: newParentId });
    this.renumber(nodes, newChildren);

    this._nodes.set(nodes);
    this.markDirty();
  }

  /**
   * Creates a deep copy of a node and its descendants after the original.
   * @returns The ID of the duplicated node
   */
  duplicateNode(nodeId: string): string {
    const node = this._nodes().get(nodeId);
    if (!node || !node.parentId) throw new Error('Cannot duplicate root node');

    const nodes = new Map(this._nodes());
    const parent = nodes.get(node.parentId);
    if (!parent) throw new Error('Parent not found');

    const clonedNodes = this.deepCloneNode(node, node.parentId);
    clonedNodes.forEach((n) => nodes.set(n.id, n));

    const parentChildren = [...parent.children];
    parentChildren.splice(parentChildren.indexOf(nodeId) + 1, 0, clonedNodes[0].id);
    nodes.set(parent.id, { ...parent, children: parentChildren });
    this.renumber(nodes, parentChildren);

    this._nodes.set(nodes);
    this.markDirty();

    return clonedNodes[0].id;
  }

  toggleNodeEnabled(nodeId: string): void {
    const node = this._nodes().get(nodeId);
    if (node) this.updateNode(nodeId, { enabled: !node.enabled });
  }

  /** Expansion is view state: it changes the tree but does not dirty the plan. */
  toggleNodeExpanded(nodeId: string): void {
    const node = this._nodes().get(nodeId);
    if (!node) return;
    const nodes = new Map(this._nodes());
    nodes.set(nodeId, { ...node, expanded: !node.expanded });
    this._nodes.set(nodes);
    this._version.update((v) => v + 1);
  }

  expandAll(): void {
    this.setExpanded(() => true);
  }

  /** Collapses all nodes except the root. */
  collapseAll(): void {
    this.setExpanded((node) => node.type === 'root');
  }

  // ============================================================
  // Private helpers
  // ============================================================

  private setState(plan: TestPlan, nodes: Map<string, TreeNode>, dirty: boolean): void {
    this._invalidFields.set(new Map());
    this._plan.set(plan);
    this._nodes.set(nodes);
    this._isDirty.set(dirty);
    this._version.update((v) => v + 1);
  }

  private setExpanded(expanded: (node: TreeNode) => boolean): void {
    const nodes = new Map(this._nodes());
    nodes.forEach((node, id) => {
      if (node.children.length > 0) nodes.set(id, { ...node, expanded: expanded(node) });
    });
    this._nodes.set(nodes);
    this._version.update((v) => v + 1);
  }

  private renumber(nodes: Map<string, TreeNode>, childIds: string[]): void {
    childIds.forEach((id, index) => {
      const sibling = nodes.get(id);
      if (sibling && sibling.order !== index) nodes.set(id, { ...sibling, order: index });
    });
  }

  private isDescendant(ancestorId: string, potentialDescendantId: string): boolean {
    const nodes = this._nodes();
    let current = nodes.get(potentialDescendantId);
    while (current && current.parentId) {
      if (current.parentId === ancestorId) return true;
      current = nodes.get(current.parentId);
    }
    return false;
  }

  private updateNodeInternal(nodeId: string, updater: (node: TreeNode) => TreeNode): void {
    const nodes = this._nodes();
    const node = nodes.get(nodeId);
    if (!node) return;

    const newNodes = new Map(nodes);
    newNodes.set(nodeId, updater(node));
    this._nodes.set(newNodes);
    this.markDirty();
  }

  private markDirty(): void {
    this._isDirty.set(true);
    this._version.update((v) => v + 1);
    this.writeDraft();
  }

  /** After the first POST the server id replaces the local one. */
  private adoptServerId(serverId: string, version: number): void {
    const plan = this._plan()!;
    const nodes = new Map<string, TreeNode>();
    this._nodes().forEach((node, id) => nodes.set(id, { ...node, testPlanId: serverId }));
    this._plan.set({ ...plan, id: serverId, version, persisted: true, updatedAt: new Date() });
    this._nodes.set(nodes);
    this._plans.update((plans) => plans.filter((p) => p.id !== plan.id));
  }

  private upsertSummary(): void {
    const plan = this._plan();
    if (!plan) return;
    const summary: PlanSummary = {
      id: plan.id,
      name: plan.name,
      description: plan.description,
      version: plan.version,
      tags: plan.tags,
      createdAt: plan.createdAt.toISOString(),
      updatedAt: plan.updatedAt.toISOString(),
      draft: !plan.persisted,
    };
    this._plans.update((plans) => {
      const index = plans.findIndex((p) => p.id === plan.id);
      if (index < 0) return [...plans, summary];
      const next = [...plans];
      next[index] = summary;
      return next;
    });
  }

  private applyDraft(draft: PlanDraft): void {
    const meta: PlanMeta = { ...draft.meta };
    const { plan, nodes } = planJsonToTree(draft.json, meta);
    this.setState(plan, nodes, true);
  }

  private writeDraft(): void {
    const plan = this._plan();
    if (!plan) return;
    const draft: PlanDraft = {
      json: treeToPlanJson(plan, this._nodes()),
      meta: { id: plan.id, version: plan.version, persisted: plan.persisted },
      savedAt: new Date().toISOString(),
    };
    try {
      localStorage.setItem(DRAFT_PREFIX + plan.id, JSON.stringify(draft));
    } catch {
      // Storage full or unavailable: the draft cache is best effort.
    }
    if (!plan.persisted) this.upsertSummary();
  }

  private readDraft(planId: string): PlanDraft | null {
    try {
      const raw = localStorage.getItem(DRAFT_PREFIX + planId);
      return raw ? (JSON.parse(raw) as PlanDraft) : null;
    } catch {
      return null;
    }
  }

  private removeDraft(planId: string): void {
    try {
      localStorage.removeItem(DRAFT_PREFIX + planId);
    } catch {
      // ignore
    }
  }

  /** Drafts of plans that were never saved to the server. */
  private localOnlyDraftSummaries(): PlanSummary[] {
    const result: PlanSummary[] = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key?.startsWith(DRAFT_PREFIX)) continue;
        const draft = this.readDraft(key.slice(DRAFT_PREFIX.length));
        if (!draft || draft.meta.persisted) continue;
        result.push({
          id: draft.meta.id,
          name: draft.json.name,
          description: draft.json.description,
          version: 0,
          tags: draft.json.tags ?? [],
          createdAt: draft.savedAt,
          updatedAt: draft.savedAt,
          draft: true,
        });
      }
    } catch {
      // ignore
    }
    return result;
  }

  private collectDescendantIds(nodeId: string): Set<string> {
    const ids = new Set<string>();
    const node = this._nodes().get(nodeId);
    if (!node) return ids;

    node.children.forEach((childId) => {
      ids.add(childId);
      this.collectDescendantIds(childId).forEach((id) => ids.add(id));
    });

    return ids;
  }

  /** @returns Array where the first element is the cloned node, the rest its descendants */
  private deepCloneNode(node: TreeNode, newParentId: string): TreeNode[] {
    const newId = generateId();
    const clonedNodes: TreeNode[] = [];
    const clonedChildren: string[] = [];
    node.children.forEach((childId) => {
      const child = this._nodes().get(childId);
      if (child) {
        const childClones = this.deepCloneNode(child, newId);
        clonedChildren.push(childClones[0].id);
        clonedNodes.push(...childClones);
      }
    });

    const clonedNode: TreeNode = {
      ...node,
      id: newId,
      parentId: newParentId,
      name: newParentId === node.parentId ? `${node.name} (Copy)` : node.name,
      config: structuredClone(node.config),
      extra: node.extra ? structuredClone(node.extra) : undefined,
      sourceId: undefined,
      children: clonedChildren,
    };

    return [clonedNode, ...clonedNodes];
  }
}
