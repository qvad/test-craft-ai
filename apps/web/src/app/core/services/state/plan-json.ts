import { NodeConfig, TestPlan, TreeNode, Variable } from '../../../shared/models';
import { PlanDetail, PlanJson, PlanNodeJson } from '../api/api-types';

/**
 * Pure conversion between the editor tree (flat map of TreeNode) and the
 * API plan JSON. The editor's root node stands for the plan itself; its
 * children become plan.nodes. Node ids are kept so run events
 * (sourceNodeId) map back to tree nodes.
 *
 * The conversion is lossless: keys the editor does not edit (plan `author`,
 * `environments`, `connections`, other `settings` keys, node `retryDelay`, ...)
 * are kept on the plan and node and written back unchanged, and values keep
 * their JSON type (a string timeout, a numeric variable, `stopOnError = "yes"`).
 */

/** Plan fields that are not part of the tree. */
export interface PlanMeta {
  id: string;
  version: number;
  persisted: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

/** Plan keys the editor edits, plus the GET /plans/:id metadata fields. */
const KNOWN_PLAN_KEYS = new Set([
  'name', 'description', 'tags', 'variables', 'settings', 'nodes',
  'id', 'version', 'nodeCount', 'createdAt', 'updatedAt',
]);

/** Node keys the editor edits. */
const KNOWN_NODE_KEYS = new Set([
  'id', 'name', 'type', 'enabled', 'description', 'timeout', 'retries', 'continueOnError', 'config', 'children',
]);

export function rootIdFor(planId: string): string {
  return `root-${planId}`;
}

/** The plan's boolean rule (round 6): true, or "true"/"yes"/"on" in any case. */
export function isOn(value: unknown): boolean {
  if (value === true) return true;
  return typeof value === 'string' && ['true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function extraKeys(source: Record<string, unknown>, known: Set<string>): Record<string, unknown> | undefined {
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (!known.has(key) && value !== undefined) extra[key] = structuredClone(value);
  }
  return Object.keys(extra).length ? extra : undefined;
}

export function treeToPlanJson(plan: TestPlan, nodes: ReadonlyMap<string, TreeNode>): PlanJson {
  const root = nodes.get(plan.rootNodeId);
  const json: PlanJson = {
    ...structuredClone(plan.extra ?? {}),
    name: root?.name || plan.name,
    nodes: (root?.children ?? [])
      .map((id) => nodes.get(id))
      .filter((n): n is TreeNode => !!n)
      .map((n) => nodeToJson(n, nodes)),
  };
  const description = root?.description ?? plan.description;
  if (description) json.description = description;
  if (plan.tags.length) json.tags = [...plan.tags];
  if (plan.variables.length) json.variables = variablesToJson(plan.variables);
  if (plan.settings && Object.keys(plan.settings).length) json.settings = structuredClone(plan.settings);
  return json;
}

function nodeToJson(node: TreeNode, nodes: ReadonlyMap<string, TreeNode>): PlanNodeJson {
  const json: PlanNodeJson = {
    ...structuredClone(node.extra ?? {}),
    id: node.sourceId ?? node.id,
    name: node.name,
    type: node.type,
    enabled: node.enabled,
  };
  if (node.description) json.description = node.description;
  if (node.timeout !== undefined && node.timeout !== null && node.timeout !== '') json.timeout = node.timeout;
  if (node.retries !== undefined && node.retries !== null && node.retries !== '') json.retries = node.retries;
  if (node.continueOnError !== undefined) json.continueOnError = node.continueOnError;
  if (Object.keys(node.config ?? {}).length) json.config = structuredClone(node.config);
  const children = node.children
    .map((id) => nodes.get(id))
    .filter((n): n is TreeNode => !!n)
    .map((child) => nodeToJson(child, nodes));
  if (children.length) json.children = children;
  return json;
}

/**
 * Text shown for a variable value: strings as they are, numbers and booleans
 * with String(), a `{ default }` / `{ value }` object by that field (the
 * runner reads `default`, then `value`), arrays and other objects as JSON.
 */
export function variableText(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if ('default' in obj) return variableText(obj['default']);
    if ('value' in obj) return variableText(obj['value']);
  }
  return JSON.stringify(raw);
}

/**
 * JSON value written for a variable. An unedited variable is written back as
 * loaded; an edit of a `{ default }` or `{ value }` object changes that field
 * only; any other edit writes the typed text.
 */
export function variableToJson(v: Variable): unknown {
  if (v.raw === undefined) return v.value;
  if (variableText(v.raw) === v.value) return structuredClone(v.raw);
  if (v.raw && typeof v.raw === 'object' && !Array.isArray(v.raw)) {
    const obj = v.raw as Record<string, unknown>;
    if ('default' in obj) return { ...structuredClone(obj), default: typedLike(obj['default'], v.value) };
    if ('value' in obj) return { ...structuredClone(obj), value: typedLike(obj['value'], v.value) };
  }
  return typedLike(v.raw, v.value);
}

/** The edited text with the type of the loaded value: a number stays a number, a boolean a boolean. */
function typedLike(previous: unknown, text: string): unknown {
  if (typeof previous === 'number' && text.trim() !== '' && Number.isFinite(Number(text))) return Number(text);
  if (typeof previous === 'boolean' && (text === 'true' || text === 'false')) return text === 'true';
  return text;
}

function variablesToJson(variables: Variable[]): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const v of variables) {
    if (v.name.trim()) result[v.name.trim()] = variableToJson(v);
  }
  return result;
}

export function variablesFromJson(variables: PlanJson['variables']): Variable[] {
  return Object.entries(variables ?? {}).map(([name, value]) => {
    const variable: Variable = { id: `var-${name}`, name, value: variableText(value) };
    if (typeof value !== 'string') variable.raw = structuredClone(value);
    return variable;
  });
}

/**
 * Builds the editor state from plan JSON. Missing node ids get fresh ones. A
 * duplicate id gets a fresh tree id, and the plan id is kept in `sourceId` so a
 * save does not rename the node (the runner makes duplicate ids unique).
 */
export function planJsonToTree(
  json: PlanJson,
  meta: PlanMeta,
  newId: () => string = () => crypto.randomUUID()
): { plan: TestPlan; nodes: Map<string, TreeNode> } {
  const rootNodeId = rootIdFor(meta.id);
  const nodes = new Map<string, TreeNode>();
  const usedIds = new Set<string>([rootNodeId]);

  const addNode = (n: PlanNodeJson, parentId: string, order: number): string => {
    let id = n.id;
    let sourceId: string | undefined;
    if (!id || usedIds.has(id)) {
      if (id) sourceId = id;
      id = newId();
    }
    usedIds.add(id);
    const node: TreeNode = {
      id,
      testPlanId: meta.id,
      parentId,
      type: n.type,
      name: n.name || n.type,
      order,
      enabled: n.enabled !== false,
      config: structuredClone(n.config ?? {}) as NodeConfig,
      children: [],
      expanded: true,
    };
    if (sourceId) node.sourceId = sourceId;
    if (n.description) node.description = n.description;
    if (typeof n.timeout === 'number' || typeof n.timeout === 'string') node.timeout = n.timeout;
    if (typeof n.retries === 'number' || typeof n.retries === 'string') node.retries = n.retries;
    if (typeof n.continueOnError === 'boolean' || typeof n.continueOnError === 'string') node.continueOnError = n.continueOnError;
    const extra = extraKeys(n, KNOWN_NODE_KEYS);
    if (extra) node.extra = extra;
    nodes.set(id, node);
    node.children = (n.children ?? []).map((child, index) => addNode(child, id, index));
    return id;
  };

  const root: TreeNode = {
    id: rootNodeId,
    testPlanId: meta.id,
    parentId: null,
    type: 'root',
    name: json.name,
    order: 0,
    enabled: true,
    config: {},
    children: [],
    expanded: true,
  };
  if (json.description) root.description = json.description;
  nodes.set(rootNodeId, root);
  root.children = (json.nodes ?? []).map((n, index) => addNode(n, rootNodeId, index));

  const settings = json.settings && typeof json.settings === 'object' && !Array.isArray(json.settings)
    ? structuredClone(json.settings)
    : {};
  const plan: TestPlan = {
    id: meta.id,
    name: json.name,
    description: json.description ?? '',
    tags: [...(json.tags ?? [])],
    rootNodeId,
    variables: variablesFromJson(json.variables),
    settings,
    version: meta.version,
    persisted: meta.persisted,
    createdAt: meta.createdAt ?? new Date(),
    updatedAt: meta.updatedAt ?? new Date(),
  };
  const extra = extraKeys(json, KNOWN_PLAN_KEYS);
  if (extra) plan.extra = extra;
  return { plan, nodes };
}

/** Editor state for a plan read from GET /plans/:id. */
export function planDetailToTree(detail: PlanDetail): { plan: TestPlan; nodes: Map<string, TreeNode> } {
  return planJsonToTree(detail, {
    id: detail.id,
    version: detail.version,
    persisted: true,
    createdAt: new Date(detail.createdAt),
    updatedAt: new Date(detail.updatedAt),
  });
}
