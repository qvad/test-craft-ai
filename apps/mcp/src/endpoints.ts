/**
 * Every TestCraft REST path this server calls. Paths are relative to TESTCRAFT_API_URL.
 * Verified against apps/api/src/main.ts (route prefixes) and the module route files.
 */

const enc = encodeURIComponent;

export const ENDPOINTS = {
  /** health/routes.ts, prefix /api/v1/health */
  health: '/api/v1/health',
  healthDetailed: '/api/v1/health/detailed',

  /** auth/routes.ts, prefix /api/v1/auth: the caller's user and scopes (401 without a valid credential) */
  authMe: '/api/v1/auth/me',

  /** hocon/routes.ts, prefix /api/v1 */
  plans: '/api/v1/plans',
  plan: (id: string) => `/api/v1/plans/${enc(id)}`,
  planExport: (id: string) => `/api/v1/plans/${enc(id)}/export`,
  planImport: '/api/v1/plans/import',
  planImportJmx: '/api/v1/plans/import-jmx',
  planValidate: '/api/v1/plans/validate',
  planExecute: '/api/v1/plans/execute',
  runReport: (executionId: string) => `/api/v1/executions/${enc(executionId)}/report`,
  runCancel: (executionId: string) => `/api/v1/executions/${enc(executionId)}/cancel`,
  /** Plan runs kept in memory by hocon/plan-runner.ts, newest first. */
  planRuns: '/api/v1/plans/executions',

  /**
   * Plan run status. execution/routes.ts (prefix /api/v1/executions) GET /:executionId
   * falls back to getPlanRunStatus() from hocon/plan-runner.ts when the id is not a code execution.
   */
  runStatus: (executionId: string) => `/api/v1/executions/${enc(executionId)}`,


  /** testing/routes.ts, prefix /api/v1 */
  nodeTypes: '/api/v1/test/node-types',
  testNode: '/api/v1/test/node',
} as const;

export const REPORT_FORMATS = ['json', 'junit', 'html', 'markdown', 'csv'] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];
