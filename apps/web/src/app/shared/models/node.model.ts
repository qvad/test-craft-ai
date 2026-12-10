/**
 * Node types the plan runner executes. The palette offers exactly these.
 * Keep in sync with EXECUTABLE_NODE_TYPES and PLAN_ONLY_NODE_TYPES in
 * apps/api/src/modules/testing/executor.ts.
 */
export const SUPPORTED_NODE_TYPES = [
  // Thread groups
  'thread-group',
  'setup-thread-group',
  'teardown-thread-group',
  // Samplers
  'http-request',
  'graphql-request',
  'jdbc-request',
  'postgresql-request',
  'shell-command',
  'script-sampler',
  'tcp-sampler',
  'websocket-request',
  'context-setup',
  // Containers
  'docker-run',
  'docker-stop',
  'k8s-pod',
  // Controllers
  'simple-controller',
  'loop-controller',
  'if-controller',
  'while-controller',
  'foreach-controller',
  'switch-controller',
  'transaction-controller',
  'once-only-controller',
  'random-controller',
  'random-order-controller',
  'interleave-controller',
  'runtime-controller',
  'throughput-controller',
  'parallel-controller',
  // Timers
  'constant-timer',
  'uniform-random-timer',
  'gaussian-random-timer',
  'poisson-random-timer',
  'constant-throughput-timer',
  // Assertions
  'response-assertion',
  'json-assertion',
  'json-schema-assertion',
  'duration-assertion',
  'size-assertion',
  'xpath-assertion',
  'xml-assertion',
  'md5hex-assertion',
  'jsr223-assertion',
  // Extractors and post-processors
  'json-extractor',
  'regex-extractor',
  'boundary-extractor',
  'css-extractor',
  'xpath-extractor',
  'jsr223-postprocessor',
  // Pre-processors
  'jsr223-preprocessor',
  // Config elements
  'http-request-defaults',
  'http-header-manager',
  'http-cookie-manager',
  'http-authorization-manager',
  'csv-data-set',
  'counter',
  'random-variable',
  'user-defined-variables',
  'jdbc-connection-config',
] as const;

export type SupportedNodeType = (typeof SUPPORTED_NODE_TYPES)[number];

/**
 * Any node type. 'root' is the plan itself. Plans may contain types the
 * runner does not support (old plans, imports); they load with an
 * "unsupported" badge, so the type stays an open string.
 */
export type NodeType = 'root' | SupportedNodeType | (string & {});

/** Type-specific settings, stored under the canonical executor keys. */
export type NodeConfig = Record<string, unknown>;

export interface TreeNode {
  id: string;
  testPlanId: string;
  parentId: string | null;
  type: NodeType;
  name: string;
  order: number;
  enabled: boolean;
  description?: string;
  /** Node-level timeout: milliseconds, or the text as loaded ("3000", "1s"). */
  timeout?: number | string;
  /** Node-level retry count, or the text as loaded. */
  retries?: number | string;
  /** Boolean, or the text as loaded ("yes", "on"). */
  continueOnError?: boolean | string;
  config: NodeConfig;
  children: string[];
  expanded?: boolean;
  /** Node keys the editor does not edit (retryDelay, ...); written back unchanged. */
  extra?: Record<string, unknown>;
  /**
   * The id written in the plan when the tree needed another id (a duplicate id
   * in the loaded plan). A save writes this id, so the plan is not renamed.
   */
  sourceId?: string;
}
