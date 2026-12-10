export interface Variable {
  id: string;
  name: string;
  /** Text shown and edited in the variables table. */
  value: string;
  description?: string;
  /**
   * The JSON value as loaded (number, boolean, array, `{ default }` or `{ value }`
   * object). A save writes it back unchanged while `value` still shows it.
   */
  raw?: unknown;
}

/**
 * The plan's `settings` object as loaded. The editor changes `stopOnError` only
 * when the user toggles it; other keys are written back unchanged.
 */
export interface TestPlanSettings {
  stopOnError?: unknown;
  [key: string]: unknown;
}

export interface TestPlan {
  id: string;
  name: string;
  description: string;
  tags: string[];
  rootNodeId: string;
  variables: Variable[];
  settings: TestPlanSettings;
  /** Top-level plan keys the editor does not edit (author, environments, connections, ...). */
  extra?: Record<string, unknown>;
  /** Server version; 0 for a plan that exists only as a local draft. */
  version: number;
  /** True once the plan exists on the server. */
  persisted: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** One row of GET /plans. */
export interface PlanSummary {
  id: string;
  name: string;
  description?: string;
  version: number;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  /** Local draft that was never saved to the server. */
  draft?: boolean;
}
