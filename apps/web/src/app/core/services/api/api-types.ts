/**
 * Request and response shapes of the TestCraft API (base /api/v1).
 */

/** A plan variable: a string, number, boolean, array, or a `{ default }` / `{ value }` object. */
export type PlanVariableJson = unknown;

export interface PlanNodeJson {
  /** Stable id; equals the editor tree node id. */
  id: string;
  name: string;
  type: string;
  enabled?: boolean;
  description?: string;
  timeout?: number | string;
  retries?: number | string;
  continueOnError?: boolean | string;
  config?: Record<string, unknown>;
  children?: PlanNodeJson[];
  /** Other node keys (retryDelay, ...) are kept as they are. */
  [key: string]: unknown;
}

export interface PlanJson {
  name: string;
  description?: string;
  tags?: string[];
  variables?: Record<string, PlanVariableJson>;
  settings?: Record<string, unknown>;
  nodes: PlanNodeJson[];
  /** Other plan keys (author, environments, connections, ...) are kept as they are. */
  [key: string]: unknown;
}

export interface PlanListItem {
  id: string;
  name: string;
  description?: string;
  version: number;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface PlanListResponse {
  items: PlanListItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface PlanDetail extends PlanJson {
  id: string;
  version: number;
  nodeCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface PlanCreated {
  id: string;
  name: string;
  version: number;
  tags?: string[];
  nodeCount?: number;
  createdAt: string;
  updatedAt?: string;
}

export interface PlanExport {
  id: string;
  name: string;
  version: number;
  hoconContent: string;
}

export interface PlanUpdated {
  id: string;
  name: string;
  version: number;
  updatedAt: string;
}

export interface HoconImportResult {
  id: string;
  name: string;
  version: number;
  tags: string[];
  nodeCount: number;
}

/** POST /plans/import with save: false: the converted plan; nothing is stored. */
export interface HoconImportPreview {
  name: string;
  nodeCount: number;
  warnings: string[];
  plan: PlanJson;
}

export interface JmxImportStats {
  elements: number;
  imported: number;
  skipped: number;
  byType: Record<string, number>;
}

export interface JmxImportResult {
  id?: string;
  name: string;
  plan: PlanJson;
  hoconContent: string;
  warnings: string[];
  stats: JmxImportStats;
}

export interface ExecuteRequest {
  plan?: PlanJson;
  hoconContent?: string;
  planId?: string;
  environment?: string;
  variables?: Record<string, string>;
}

export interface ExecuteResponse {
  executionId: string;
  status: 'running';
  planName: string;
  nodeCount?: number;
  environment?: string;
  streamUrl: string;
}

export interface CancelResponse {
  executionId: string;
  status: 'cancelling' | 'teardown';
  message?: string;
}

/** One step of GET /executions/:id (`results`). */
export interface RunStatusResult {
  nodeId: string;
  /** Tree node id; servers before round 7 do not send it. */
  sourceNodeId?: string;
  thread?: string;
  nodeName: string;
  nodeType: string;
  status: 'passed' | 'failed' | 'skipped';
  duration: number;
  responseTime?: number;
  error?: string;
  assertions?: { name: string; passed: boolean; message?: string }[];
  output?: string;
}

/** GET /executions/:id for a plan run. */
export interface PlanRunStatus {
  executionId: string;
  planId?: string;
  planVersion?: number;
  planName: string;
  /** `running` while the run is in progress; anything else means it ended. */
  status: string;
  result?: 'success' | 'failed' | 'cancelled' | 'error';
  reason?: string;
  error?: string;
  totalTests: number;
  passed: number;
  failed: number;
  skipped: number;
  duration: number;
  results?: RunStatusResult[];
}

/** One row of GET /plans/executions. */
export interface RunListItem {
  executionId: string;
  planId?: string;
  planName: string;
  status: string;
  startTime: string;
}

export interface AiStatus {
  configured: boolean;
  provider?: 'anthropic' | 'openai';
  model?: string;
}

export interface AiChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AiChatRequest {
  system?: string;
  messages: AiChatMessage[];
  maxTokens?: number;
}

export interface AiChatResponse {
  content: string;
  model: string;
  provider: string;
}
