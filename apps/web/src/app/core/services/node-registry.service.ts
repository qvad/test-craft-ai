import { Injectable } from '@angular/core';
import { NodeConfig, NodeType, SUPPORTED_NODE_TYPES } from '../../shared/models';

/**
 * Categories of node types. Each maps to the color token --tc-cat-<category>
 * ('root' uses --tc-cat-test-plan).
 */
export type NodeCategory =
  | 'root'
  | 'thread-group'
  | 'sampler'
  | 'container'
  | 'controller'
  | 'timer'
  | 'assertion'
  | 'extractor'
  | 'postprocessor'
  | 'preprocessor'
  | 'config';

/**
 * Editor widget of a field:
 * list = string[]; rows = array of objects with fixed columns;
 * map = Record<string, string> edited as name/value rows;
 * json = any JSON value edited as text; csv = inline CSV text (paste or file).
 */
export type FieldKind =
  | 'text'
  | 'password'
  | 'number'
  | 'boolean'
  | 'select'
  | 'textarea'
  | 'code'
  | 'list'
  | 'rows'
  | 'map'
  | 'json'
  | 'csv';

export interface FieldOption {
  label: string;
  value: string | number;
}

export interface RowColumn {
  key: string;
  label: string;
  kind?: 'text' | 'password' | 'number' | 'boolean' | 'select';
  options?: FieldOption[];
}

/** One editable config key of a node type. */
export interface FieldDef {
  /** Canonical config key read by the executor */
  key: string;
  label: string;
  kind: FieldKind;
  /** Help text shown under the field and given to AI Auto-Fill */
  hint?: string;
  placeholder?: string;
  options?: FieldOption[];
  columns?: RowColumn[];
  /** Code editor language */
  language?: string;
  min?: number;
  /** Number field that accepts fractions; other number fields take whole numbers only. */
  decimal?: boolean;
  required?: boolean;
}

export interface NodeTypeMetadata {
  type: NodeType;
  label: string;
  description: string;
  category: NodeCategory;
  /** PrimeIcons class, e.g. 'pi-globe' */
  icon: string;
  /** CSS color, always a category token */
  color: string;
  canHaveChildren: boolean;
  /** Categories of nodes this type can contain */
  childCategories: NodeCategory[];
  defaultConfig: NodeConfig;
  fields: FieldDef[];
}

const CATEGORY_LABELS: Record<NodeCategory, string> = {
  root: 'Test Plan',
  'thread-group': 'Thread Groups',
  sampler: 'Samplers',
  container: 'Containers',
  controller: 'Controllers',
  timer: 'Timers',
  assertion: 'Assertions',
  extractor: 'Extractors',
  postprocessor: 'Post-Processors',
  preprocessor: 'Pre-Processors',
  config: 'Config Elements',
};

/** Palette order. */
const CATEGORY_ORDER: NodeCategory[] = [
  'thread-group',
  'sampler',
  'container',
  'controller',
  'config',
  'timer',
  'assertion',
  'extractor',
  'postprocessor',
  'preprocessor',
];

/** Elements scoped to a sampler, or to every sampler inside a container. */
const SCOPED: NodeCategory[] = ['timer', 'assertion', 'extractor', 'postprocessor', 'preprocessor', 'config'];
const CONTAINER_CHILDREN: NodeCategory[] = ['sampler', 'container', 'controller', ...SCOPED];

const CHILD_CATEGORIES: Record<NodeCategory, NodeCategory[]> = {
  root: ['thread-group', 'config'],
  'thread-group': CONTAINER_CHILDREN,
  controller: CONTAINER_CHILDREN,
  sampler: SCOPED,
  container: SCOPED,
  timer: [],
  assertion: [],
  extractor: [],
  postprocessor: [],
  preprocessor: [],
  config: [],
};

const NAME_VALUE: RowColumn[] = [
  { key: 'name', label: 'Name' },
  { key: 'value', label: 'Value' },
];

const opts = (...values: string[]): FieldOption[] => values.map((v) => ({ label: v, value: v }));

const jsFields = (example: string): FieldDef[] => [
  {
    key: 'language',
    label: 'Language',
    kind: 'select',
    options: [{ label: 'JavaScript', value: 'javascript' }],
    hint: 'The runner executes JavaScript only.',
  },
  { key: 'script', label: 'Script', kind: 'code', language: 'javascript', placeholder: example },
];

const VAR_NAME: FieldDef = { key: 'variableName', label: 'Variable name', kind: 'text', required: true, hint: 'Name of the variable to set; use it later as ${name}.' };
const DEFAULT_VALUE: FieldDef = { key: 'defaultValue', label: 'Default value', kind: 'text', hint: 'Value used when nothing matches.' };
const MATCH_NO: FieldDef = { key: 'matchNumber', label: 'Match number', kind: 'number', hint: '1 = first match, 0 = random, -1 = all (name_1, name_2, ...).' };

interface Def {
  label: string;
  description: string;
  icon: string;
  defaults?: NodeConfig;
  fields?: FieldDef[];
}

const THREAD_GROUP_FIELDS: FieldDef[] = [
  { key: 'threads', label: 'Threads (users)', kind: 'number', min: 1, required: true },
  { key: 'rampUp', label: 'Ramp-up (s)', kind: 'number', min: 0, hint: 'Seconds to start all threads.' },
  { key: 'loops', label: 'Loops', kind: 'number', min: -1, hint: '-1 repeats forever and needs a duration.' },
  { key: 'duration', label: 'Duration (s)', kind: 'number', min: 0, hint: 'Optional limit on run time.' },
  {
    key: 'onSampleError',
    label: 'On sample error',
    kind: 'select',
    options: [
      { label: 'Continue', value: 'continue' },
      { label: 'Start next loop', value: 'startnextloop' },
      { label: 'Stop thread', value: 'stopthread' },
      { label: 'Stop test', value: 'stoptest' },
      { label: 'Stop test now', value: 'stoptestnow' },
    ],
  },
];
const THREAD_GROUP_DEFAULTS: NodeConfig = { threads: 1, rampUp: 1, loops: 1, onSampleError: 'continue' };

const DEFINITIONS: Record<Exclude<NodeCategory, 'root'>, Record<string, Def>> = {
  'thread-group': {
    'thread-group': { label: 'Thread Group', description: 'Virtual users that run the child elements', icon: 'pi-users', defaults: THREAD_GROUP_DEFAULTS, fields: THREAD_GROUP_FIELDS },
    'setup-thread-group': { label: 'setUp Thread Group', description: 'Runs before the other thread groups', icon: 'pi-step-backward', defaults: THREAD_GROUP_DEFAULTS, fields: THREAD_GROUP_FIELDS },
    'teardown-thread-group': { label: 'tearDown Thread Group', description: 'Runs after the other thread groups', icon: 'pi-step-forward', defaults: THREAD_GROUP_DEFAULTS, fields: THREAD_GROUP_FIELDS },
  },
  sampler: {
    'http-request': {
      label: 'HTTP Request',
      description: 'Sends an HTTP request',
      icon: 'pi-globe',
      defaults: { method: 'GET', protocol: 'https', serverName: '', path: '/', parameters: [], followRedirects: true, responseTimeout: 30000 },
      fields: [
        { key: 'url', label: 'URL', kind: 'text', placeholder: 'https://api.example.com/users', hint: 'Optional full URL instead of protocol, server, port and path.' },
        { key: 'method', label: 'Method', kind: 'select', options: opts('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS') },
        { key: 'protocol', label: 'Protocol', kind: 'select', options: opts('https', 'http') },
        { key: 'serverName', label: 'Server', kind: 'text', placeholder: 'api.example.com' },
        { key: 'port', label: 'Port', kind: 'number', min: 1 },
        { key: 'path', label: 'Path', kind: 'text', placeholder: '/users/${userId}' },
        { key: 'parameters', label: 'Query parameters', kind: 'rows', columns: NAME_VALUE },
        { key: 'formParameters', label: 'Form parameters', kind: 'rows', columns: NAME_VALUE },
        { key: 'bodyData', label: 'Body', kind: 'code', language: 'json' },
        { key: 'followRedirects', label: 'Follow redirects', kind: 'boolean' },
        { key: 'connectTimeout', label: 'Connect timeout (ms)', kind: 'number', min: 0 },
        { key: 'responseTimeout', label: 'Response timeout (ms)', kind: 'number', min: 0 },
      ],
    },
    'graphql-request': {
      label: 'GraphQL Request',
      description: 'Sends a GraphQL query',
      icon: 'pi-share-alt',
      defaults: { endpoint: '', query: '', variables: {}, headers: {} },
      fields: [
        { key: 'endpoint', label: 'Endpoint', kind: 'text', required: true, placeholder: 'https://api.example.com/graphql' },
        { key: 'query', label: 'Query', kind: 'code', language: 'graphql' },
        { key: 'variables', label: 'Variables', kind: 'json' },
        { key: 'headers', label: 'Headers', kind: 'map' },
      ],
    },
    'jdbc-request': {
      label: 'JDBC Request',
      description: 'Runs SQL through a JDBC connection config',
      icon: 'pi-database',
      defaults: { connectionRef: '', queryType: 'Select Statement', query: '' },
      fields: [
        { key: 'connectionRef', label: 'Connection name', kind: 'text', hint: 'Name of a JDBC Connection Config or a Context Setup connection.' },
        { key: 'queryType', label: 'Query type', kind: 'select', options: opts('Select Statement', 'Update Statement', 'Callable Statement', 'Prepared Select Statement', 'Prepared Update Statement') },
        { key: 'query', label: 'Query', kind: 'code', language: 'sql' },
        { key: 'variableNames', label: 'Variable names', kind: 'text', hint: 'Comma-separated names for the result columns.' },
        { key: 'resultVariable', label: 'Result variable', kind: 'text' },
      ],
    },
    'postgresql-request': {
      label: 'PostgreSQL Query',
      description: 'Runs SQL on PostgreSQL or YugabyteDB',
      icon: 'pi-database',
      defaults: { host: '', port: 5432, database: '', user: '', password: '', query: '' },
      fields: [
        { key: 'host', label: 'Host', kind: 'text', required: true },
        { key: 'port', label: 'Port', kind: 'number', min: 1, placeholder: '5432 (default)' },
        { key: 'database', label: 'Database', kind: 'text', required: true },
        { key: 'user', label: 'User', kind: 'text', required: true },
        { key: 'password', label: 'Password', kind: 'password' },
        { key: 'query', label: 'Query', kind: 'code', language: 'sql' },
        { key: 'parameters', label: 'Parameters', kind: 'json', hint: 'JSON array bound to $1, $2, ...' },
      ],
    },
    'shell-command': {
      label: 'Shell Command',
      description: 'Runs a program on the API host',
      icon: 'pi-desktop',
      defaults: { command: '', arguments: [] },
      fields: [
        { key: 'command', label: 'Command', kind: 'text', required: true, hint: 'Executable name; no shell expansion.' },
        { key: 'arguments', label: 'Arguments', kind: 'list' },
        { key: 'workingDirectory', label: 'Working directory', kind: 'text' },
        { key: 'environmentVariables', label: 'Environment', kind: 'map' },
      ],
    },
    'script-sampler': {
      label: 'Script Sampler',
      description: 'Runs JavaScript as a sample',
      icon: 'pi-code',
      defaults: { language: 'javascript', script: '' },
      fields: jsFields('vars.put("token", "abc");'),
    },
    'tcp-sampler': {
      label: 'TCP Sampler',
      description: 'Sends data over a TCP socket',
      icon: 'pi-arrows-h',
      defaults: { server: '', requestData: '', timeout: 10000 },
      fields: [
        { key: 'server', label: 'Server', kind: 'text', required: true },
        { key: 'port', label: 'Port', kind: 'number', min: 1 },
        { key: 'requestData', label: 'Request data', kind: 'textarea' },
        { key: 'timeout', label: 'Socket timeout (ms)', kind: 'number', min: 0 },
        { key: 'closeConnection', label: 'Close connection', kind: 'boolean' },
      ],
    },
    'websocket-request': {
      label: 'WebSocket Request',
      description: 'Sends a WebSocket message and waits for a reply',
      icon: 'pi-sync',
      defaults: { serverUrl: '', message: '', closeConnection: true },
      fields: [
        { key: 'serverUrl', label: 'Server URL', kind: 'text', required: true, placeholder: 'wss://example.com/socket' },
        { key: 'message', label: 'Message', kind: 'textarea' },
        { key: 'responsePattern', label: 'Response pattern', kind: 'text', hint: 'Regex the reply must match.' },
        { key: 'closeConnection', label: 'Close connection', kind: 'boolean' },
      ],
    },
    'context-setup': {
      label: 'Context Setup',
      description: 'Defines connections and variables for later steps',
      icon: 'pi-sliders-h',
      defaults: { connections: [], variables: [] },
      fields: [
        {
          key: 'connections',
          label: 'Connections',
          kind: 'rows',
          hint: 'Each connection sets <name>_host, <name>_port, <name>_url and similar variables.',
          columns: [
            { key: 'name', label: 'Name' },
            { key: 'type', label: 'Type', kind: 'select', options: opts('postgresql', 'mysql', 'mongodb', 'redis', 'yugabyte') },
            { key: 'host', label: 'Host' },
            { key: 'port', label: 'Port', kind: 'number' },
            { key: 'database', label: 'Database' },
            { key: 'username', label: 'User' },
            { key: 'password', label: 'Password', kind: 'password' },
          ],
        },
        { key: 'variables', label: 'Variables', kind: 'rows', columns: NAME_VALUE },
      ],
    },
  },
  container: {
    'docker-run': {
      label: 'Docker Run',
      description: 'Starts a Docker container on the API host',
      icon: 'pi-box',
      defaults: { imageName: '', imageTag: 'latest', pullPolicy: 'ifNotPresent', removeAfterRun: true, detach: false },
      fields: [
        { key: 'imageName', label: 'Image', kind: 'text', required: true, placeholder: 'postgres' },
        { key: 'imageTag', label: 'Tag', kind: 'text' },
        { key: 'name', label: 'Container name', kind: 'text' },
        { key: 'command', label: 'Command', kind: 'text' },
        { key: 'args', label: 'Arguments', kind: 'list' },
        { key: 'environment', label: 'Environment', kind: 'map' },
        { key: 'ports', label: 'Ports', kind: 'list', hint: 'host:container, e.g. 15432:5432' },
        {
          key: 'volumes',
          label: 'Volumes',
          kind: 'rows',
          columns: [
            { key: 'hostPath', label: 'Host path' },
            { key: 'containerPath', label: 'Container path' },
            { key: 'readOnly', label: 'Read-only', kind: 'boolean' },
          ],
        },
        { key: 'network', label: 'Network', kind: 'text' },
        { key: 'cpuLimit', label: 'CPU limit', kind: 'text', placeholder: '1.5' },
        { key: 'memoryLimit', label: 'Memory limit', kind: 'text', placeholder: '512m' },
        { key: 'pullPolicy', label: 'Pull policy', kind: 'select', options: opts('ifNotPresent', 'always', 'never') },
        { key: 'detach', label: 'Run in background', kind: 'boolean' },
        { key: 'removeAfterRun', label: 'Remove after run', kind: 'boolean' },
        { key: 'waitForHealthy', label: 'Wait until healthy', kind: 'boolean' },
        { key: 'healthCheckTimeout', label: 'Health check timeout (ms)', kind: 'number', min: 0 },
        { key: 'timeout', label: 'Run timeout (ms)', kind: 'number', min: 0 },
      ],
    },
    'docker-stop': {
      label: 'Docker Stop',
      description: 'Stops a Docker container',
      icon: 'pi-stop-circle',
      defaults: { containerName: '', remove: true },
      fields: [
        { key: 'containerName', label: 'Container name', kind: 'text' },
        { key: 'containerId', label: 'Container ID', kind: 'text', hint: 'Used instead of the name when set.' },
        { key: 'remove', label: 'Remove container', kind: 'boolean' },
      ],
    },
    'k8s-pod': {
      label: 'Kubernetes Pod',
      description: 'Runs a pod in a Kubernetes namespace',
      icon: 'pi-server',
      defaults: { namespace: 'default', imageName: '', imageTag: 'latest', waitForReady: true, readyTimeout: 60000 },
      fields: [
        { key: 'namespace', label: 'Namespace', kind: 'text' },
        { key: 'imageName', label: 'Image', kind: 'text', required: true },
        { key: 'imageTag', label: 'Tag', kind: 'text' },
        { key: 'command', label: 'Command', kind: 'text' },
        { key: 'args', label: 'Arguments', kind: 'list' },
        { key: 'environment', label: 'Environment', kind: 'map' },
        { key: 'labels', label: 'Labels', kind: 'map' },
        { key: 'cpuRequest', label: 'CPU request', kind: 'text', placeholder: '100m' },
        { key: 'cpuLimit', label: 'CPU limit', kind: 'text', placeholder: '500m' },
        { key: 'memoryRequest', label: 'Memory request', kind: 'text', placeholder: '128Mi' },
        { key: 'memoryLimit', label: 'Memory limit', kind: 'text', placeholder: '512Mi' },
        { key: 'waitForReady', label: 'Wait until ready', kind: 'boolean' },
        { key: 'readyTimeout', label: 'Ready timeout (ms)', kind: 'number', min: 0 },
      ],
    },
  },
  controller: {
    'simple-controller': { label: 'Simple Controller', description: 'Groups elements', icon: 'pi-folder' },
    'loop-controller': {
      label: 'Loop Controller',
      description: 'Repeats its children',
      icon: 'pi-replay',
      defaults: { loops: 1 },
      fields: [{ key: 'loops', label: 'Loops', kind: 'number', min: -1, hint: '-1 repeats until the thread group ends.' }],
    },
    'if-controller': {
      label: 'If Controller',
      description: 'Runs its children when a condition is true',
      icon: 'pi-question-circle',
      defaults: { condition: '' },
      fields: [{ key: 'condition', label: 'Condition', kind: 'text', required: true, placeholder: '${status} == 200' }],
    },
    'while-controller': {
      label: 'While Controller',
      description: 'Repeats its children while a condition is true',
      icon: 'pi-refresh',
      defaults: { condition: '', maxIterations: 100 },
      fields: [
        { key: 'condition', label: 'Condition', kind: 'text', required: true },
        { key: 'maxIterations', label: 'Max iterations', kind: 'number', min: 1 },
      ],
    },
    'foreach-controller': {
      label: 'ForEach Controller',
      description: 'Runs its children once per value of a variable series',
      icon: 'pi-list',
      defaults: { inputVariable: '', outputVariable: '', useSeparator: true },
      fields: [
        { key: 'inputVariable', label: 'Input variable prefix', kind: 'text', required: true },
        { key: 'outputVariable', label: 'Output variable', kind: 'text', required: true },
        { key: 'startIndex', label: 'Start index', kind: 'number' },
        { key: 'endIndex', label: 'End index', kind: 'number' },
        { key: 'useSeparator', label: 'Use "_" separator', kind: 'boolean' },
      ],
    },
    'switch-controller': {
      label: 'Switch Controller',
      description: 'Runs the child picked by index or name',
      icon: 'pi-directions',
      defaults: { switchValue: '0' },
      fields: [{ key: 'switchValue', label: 'Switch value', kind: 'text', hint: 'Child index (0-based) or child name.' }],
    },
    'transaction-controller': {
      label: 'Transaction Controller',
      description: 'Measures its children as one transaction',
      icon: 'pi-box',
      defaults: { generateParentSample: false, includeTimers: false },
      fields: [
        { key: 'generateParentSample', label: 'Generate parent sample', kind: 'boolean' },
        { key: 'includeTimers', label: 'Include timers', kind: 'boolean' },
      ],
    },
    'once-only-controller': { label: 'Once Only Controller', description: 'Runs its children once per thread', icon: 'pi-check-circle' },
    'random-controller': { label: 'Random Controller', description: 'Runs one random child per iteration', icon: 'pi-th-large' },
    'random-order-controller': { label: 'Random Order Controller', description: 'Runs all children in random order', icon: 'pi-sort-alt' },
    'interleave-controller': { label: 'Interleave Controller', description: 'Runs one child per iteration, in turn', icon: 'pi-align-justify' },
    'runtime-controller': {
      label: 'Runtime Controller',
      description: 'Repeats its children for a fixed time',
      icon: 'pi-clock',
      defaults: { seconds: 10 },
      fields: [{ key: 'seconds', label: 'Runtime (s)', kind: 'number', min: 0 }],
    },
    'throughput-controller': {
      label: 'Throughput Controller',
      description: 'Limits how often its children run',
      icon: 'pi-percentage',
      defaults: { style: 'percent', percentThroughput: 100 },
      fields: [
        { key: 'style', label: 'Mode', kind: 'select', options: [{ label: 'Percent executions', value: 'percent' }, { label: 'Total executions', value: 'total' }] },
        { key: 'percentThroughput', label: 'Percent', kind: 'number', min: 0, decimal: true },
        { key: 'maxThroughput', label: 'Total executions', kind: 'number', min: 0 },
      ],
    },
    'parallel-controller': { label: 'Parallel Controller', description: 'Runs its children at the same time', icon: 'pi-bars' },
  },
  timer: {
    'constant-timer': {
      label: 'Constant Timer',
      description: 'Fixed delay',
      icon: 'pi-hourglass',
      defaults: { delay: 300 },
      fields: [{ key: 'delay', label: 'Delay (ms)', kind: 'number', min: 0 }],
    },
    'uniform-random-timer': {
      label: 'Uniform Random Timer',
      description: 'Delay plus a uniform random offset',
      icon: 'pi-hourglass',
      defaults: { delay: 0, range: 100 },
      fields: [
        { key: 'delay', label: 'Constant delay (ms)', kind: 'number', min: 0 },
        { key: 'range', label: 'Random range (ms)', kind: 'number', min: 0 },
      ],
    },
    'gaussian-random-timer': {
      label: 'Gaussian Random Timer',
      description: 'Delay plus a normally distributed offset',
      icon: 'pi-hourglass',
      defaults: { delay: 300, deviation: 100 },
      fields: [
        { key: 'delay', label: 'Constant delay (ms)', kind: 'number', min: 0 },
        { key: 'deviation', label: 'Deviation (ms)', kind: 'number', min: 0, decimal: true },
      ],
    },
    'poisson-random-timer': {
      label: 'Poisson Random Timer',
      description: 'Delay plus a Poisson-distributed offset',
      icon: 'pi-hourglass',
      defaults: { delay: 300, lambda: 100 },
      fields: [
        { key: 'delay', label: 'Constant delay (ms)', kind: 'number', min: 0 },
        { key: 'lambda', label: 'Lambda (ms)', kind: 'number', min: 0, decimal: true },
      ],
    },
    'constant-throughput-timer': {
      label: 'Constant Throughput Timer',
      description: 'Paces samples to a target rate',
      icon: 'pi-gauge',
      defaults: { throughput: 60 },
      fields: [{ key: 'throughput', label: 'Target throughput (samples/min)', kind: 'number', min: 0, decimal: true }],
    },
  },
  assertion: {
    'response-assertion': {
      label: 'Response Assertion',
      description: 'Checks the response against patterns',
      icon: 'pi-check-square',
      defaults: { testField: 'response-data', testType: 'contains', patterns: [], negation: false, matchAny: false },
      fields: [
        { key: 'testField', label: 'Field to test', kind: 'select', options: opts('response-data', 'response-code', 'response-message', 'response-headers', 'url') },
        { key: 'testType', label: 'Match rule', kind: 'select', options: opts('contains', 'matches', 'equals', 'substring') },
        { key: 'patterns', label: 'Patterns', kind: 'list', required: true },
        { key: 'negation', label: 'Not (invert)', kind: 'boolean' },
        { key: 'matchAny', label: 'Pass if any pattern matches', kind: 'boolean' },
        { key: 'assumeSuccess', label: 'Ignore sampler status', kind: 'boolean' },
      ],
    },
    'json-assertion': {
      label: 'JSON Assertion',
      description: 'Checks a JSONPath value',
      icon: 'pi-check-square',
      defaults: { jsonPath: '$', expectedValue: '' },
      fields: [
        { key: 'jsonPath', label: 'JSONPath', kind: 'text', required: true, placeholder: '$.data.id' },
        { key: 'expectedValue', label: 'Expected value', kind: 'text', hint: 'Empty: only check that the path exists.' },
        { key: 'isRegex', label: 'Expected value is a regex', kind: 'boolean' },
        { key: 'expectNull', label: 'Expect null', kind: 'boolean' },
        { key: 'invert', label: 'Invert', kind: 'boolean' },
      ],
    },
    'json-schema-assertion': {
      label: 'JSON Schema Assertion',
      description: 'Validates the response against a JSON Schema',
      icon: 'pi-check-square',
      defaults: { schema: '{\n  "type": "object"\n}' },
      fields: [{ key: 'schema', label: 'Schema', kind: 'code', language: 'json' }],
    },
    'duration-assertion': {
      label: 'Duration Assertion',
      description: 'Fails samples slower than a limit',
      icon: 'pi-check-square',
      defaults: { maxDuration: 1000 },
      fields: [{ key: 'maxDuration', label: 'Max duration (ms)', kind: 'number', min: 0 }],
    },
    'size-assertion': {
      label: 'Size Assertion',
      description: 'Checks the response size in bytes',
      icon: 'pi-check-square',
      defaults: { size: 0, comparisonType: 'less-than' },
      fields: [
        { key: 'size', label: 'Size (bytes)', kind: 'number', min: 0 },
        { key: 'comparisonType', label: 'Comparison', kind: 'select', options: opts('equals', 'not-equals', 'greater-than', 'less-than', 'greater-than-or-equal', 'less-than-or-equal') },
      ],
    },
    'xpath-assertion': {
      label: 'XPath Assertion',
      description: 'Checks that an XPath matches',
      icon: 'pi-check-square',
      defaults: { xpath: '/' },
      fields: [
        { key: 'xpath', label: 'XPath', kind: 'text', required: true },
        { key: 'negate', label: 'Invert', kind: 'boolean' },
      ],
    },
    'xml-assertion': { label: 'XML Assertion', description: 'Checks that the response is well-formed XML', icon: 'pi-check-square' },
    'md5hex-assertion': {
      label: 'MD5Hex Assertion',
      description: 'Compares the MD5 hash of the response',
      icon: 'pi-check-square',
      defaults: { md5hex: '' },
      fields: [{ key: 'md5hex', label: 'MD5 hex', kind: 'text', required: true }],
    },
    'jsr223-assertion': {
      label: 'JSR223 Assertion',
      description: 'JavaScript assertion',
      icon: 'pi-check-square',
      defaults: { language: 'javascript', script: '' },
      fields: jsFields('if (!prev.body.includes("ok")) { AssertionResult.setFailure(true); }'),
    },
  },
  extractor: {
    'json-extractor': {
      label: 'JSON Extractor',
      description: 'Stores a JSONPath value in a variable',
      icon: 'pi-filter',
      defaults: { variableName: '', jsonPath: '$', defaultValue: '', matchNumber: 1 },
      fields: [VAR_NAME, { key: 'jsonPath', label: 'JSONPath', kind: 'text', required: true, placeholder: '$.token' }, DEFAULT_VALUE, MATCH_NO],
    },
    'regex-extractor': {
      label: 'Regular Expression Extractor',
      description: 'Stores a regex match in a variable',
      icon: 'pi-filter',
      defaults: { variableName: '', regularExpression: '', template: '$1$', matchNumber: 1, defaultValue: '' },
      fields: [
        VAR_NAME,
        { key: 'regularExpression', label: 'Regular expression', kind: 'text', required: true },
        { key: 'template', label: 'Template', kind: 'text', hint: '$1$ = first group.' },
        MATCH_NO,
        DEFAULT_VALUE,
        { key: 'useField', label: 'Search in', kind: 'select', options: [{ label: 'Body', value: 'false' }, { label: 'Headers', value: 'true' }, { label: 'Response code', value: 'code' }] },
      ],
    },
    'boundary-extractor': {
      label: 'Boundary Extractor',
      description: 'Stores text between two boundaries',
      icon: 'pi-filter',
      defaults: { variableName: '', leftBoundary: '', rightBoundary: '', matchNumber: 1, defaultValue: '' },
      fields: [
        VAR_NAME,
        { key: 'leftBoundary', label: 'Left boundary', kind: 'text' },
        { key: 'rightBoundary', label: 'Right boundary', kind: 'text' },
        MATCH_NO,
        DEFAULT_VALUE,
      ],
    },
    'css-extractor': {
      label: 'CSS Selector Extractor',
      description: 'Stores an HTML element text or attribute',
      icon: 'pi-filter',
      defaults: { variableName: '', cssSelector: '', attribute: '', defaultValue: '' },
      fields: [
        VAR_NAME,
        { key: 'cssSelector', label: 'CSS selector', kind: 'text', required: true },
        { key: 'attribute', label: 'Attribute', kind: 'text', hint: 'Empty: element text.' },
        MATCH_NO,
        DEFAULT_VALUE,
      ],
    },
    'xpath-extractor': {
      label: 'XPath Extractor',
      description: 'Stores an XPath result in a variable',
      icon: 'pi-filter',
      defaults: { variableName: '', xpathQuery: '', defaultValue: '' },
      fields: [VAR_NAME, { key: 'xpathQuery', label: 'XPath query', kind: 'text', required: true }, MATCH_NO, DEFAULT_VALUE],
    },
  },
  postprocessor: {
    'jsr223-postprocessor': {
      label: 'JSR223 PostProcessor',
      description: 'JavaScript run after a sample',
      icon: 'pi-arrow-circle-right',
      defaults: { language: 'javascript', script: '' },
      fields: jsFields('vars.put("id", JSON.parse(prev.body).id);'),
    },
  },
  preprocessor: {
    'jsr223-preprocessor': {
      label: 'JSR223 PreProcessor',
      description: 'JavaScript run before a sample',
      icon: 'pi-arrow-circle-left',
      defaults: { language: 'javascript', script: '' },
      fields: jsFields('vars.put("ts", String(Date.now()));'),
    },
  },
  config: {
    'http-request-defaults': {
      label: 'HTTP Request Defaults',
      description: 'Default server and options for HTTP requests in scope',
      icon: 'pi-cog',
      defaults: { protocol: 'https', serverName: '' },
      fields: [
        { key: 'protocol', label: 'Protocol', kind: 'select', options: opts('https', 'http') },
        { key: 'serverName', label: 'Server', kind: 'text' },
        { key: 'port', label: 'Port', kind: 'number', min: 1 },
        { key: 'path', label: 'Path prefix', kind: 'text' },
        { key: 'parameters', label: 'Query parameters', kind: 'rows', columns: NAME_VALUE },
        { key: 'connectTimeout', label: 'Connect timeout (ms)', kind: 'number', min: 0 },
        { key: 'responseTimeout', label: 'Response timeout (ms)', kind: 'number', min: 0 },
      ],
    },
    'http-header-manager': {
      label: 'HTTP Header Manager',
      description: 'Headers added to HTTP requests in scope',
      icon: 'pi-list',
      defaults: { headers: [] },
      fields: [{ key: 'headers', label: 'Headers', kind: 'rows', columns: NAME_VALUE }],
    },
    'http-cookie-manager': {
      label: 'HTTP Cookie Manager',
      description: 'Keeps cookies between requests',
      icon: 'pi-bookmark',
      defaults: { clearEachIteration: false, cookies: [] },
      fields: [
        { key: 'clearEachIteration', label: 'Clear cookies each iteration', kind: 'boolean' },
        {
          key: 'cookies',
          label: 'Initial cookies',
          kind: 'rows',
          columns: [
            { key: 'name', label: 'Name' },
            { key: 'value', label: 'Value' },
            { key: 'domain', label: 'Domain' },
            { key: 'path', label: 'Path' },
          ],
        },
      ],
    },
    'http-authorization-manager': {
      label: 'HTTP Authorization Manager',
      description: 'Credentials for URLs',
      icon: 'pi-lock',
      defaults: { authorizations: [] },
      fields: [
        {
          key: 'authorizations',
          label: 'Authorizations',
          kind: 'rows',
          columns: [
            { key: 'url', label: 'Base URL' },
            { key: 'username', label: 'User' },
            { key: 'password', label: 'Password', kind: 'password' },
            { key: 'mechanism', label: 'Mechanism', kind: 'select', options: opts('BASIC', 'DIGEST') },
          ],
        },
      ],
    },
    'csv-data-set': {
      label: 'CSV Data Set',
      description: 'Reads variables from CSV rows, one row per iteration',
      icon: 'pi-file',
      defaults: { variableNames: '', delimiter: ',', ignoreFirstLine: false, recycle: true, stopThread: false, data: '' },
      fields: [
        { key: 'data', label: 'CSV data', kind: 'csv', hint: 'Paste the rows or load a file. The server does not read files from disk.' },
        { key: 'variableNames', label: 'Variable names', kind: 'text', placeholder: 'username,password', hint: 'Comma-separated. Empty: use the first line as names.' },
        { key: 'delimiter', label: 'Delimiter', kind: 'text' },
        { key: 'ignoreFirstLine', label: 'Ignore first line', kind: 'boolean' },
        { key: 'recycle', label: 'Recycle on end of file', kind: 'boolean' },
        { key: 'stopThread', label: 'Stop thread on end of file', kind: 'boolean' },
      ],
    },
    counter: {
      label: 'Counter',
      description: 'Incrementing number variable',
      icon: 'pi-sort-numeric-up',
      defaults: { variableName: 'counter', start: 1, increment: 1, perThread: false },
      fields: [
        VAR_NAME,
        { key: 'start', label: 'Start', kind: 'number' },
        { key: 'end', label: 'Maximum', kind: 'number' },
        { key: 'increment', label: 'Increment', kind: 'number' },
        { key: 'format', label: 'Number format', kind: 'text', placeholder: '000' },
        { key: 'perThread', label: 'Separate counter per thread', kind: 'boolean' },
      ],
    },
    'random-variable': {
      label: 'Random Variable',
      description: 'Random number variable',
      icon: 'pi-th-large',
      defaults: { variableName: 'random', minimum: 1, maximum: 100, perThread: false },
      fields: [
        VAR_NAME,
        { key: 'minimum', label: 'Minimum', kind: 'number' },
        { key: 'maximum', label: 'Maximum', kind: 'number' },
        { key: 'outputFormat', label: 'Output format', kind: 'text', placeholder: '000' },
        { key: 'perThread', label: 'Per thread', kind: 'boolean' },
      ],
    },
    'user-defined-variables': {
      label: 'User Defined Variables',
      description: 'Named values available as ${name}',
      icon: 'pi-tags',
      defaults: { variables: [] },
      fields: [{ key: 'variables', label: 'Variables', kind: 'rows', columns: NAME_VALUE }],
    },
    'jdbc-connection-config': {
      label: 'JDBC Connection Config',
      description: 'Database connection used by JDBC Request',
      icon: 'pi-link',
      defaults: { name: '', url: '', driver: 'org.postgresql.Driver', username: '', password: '' },
      fields: [
        { key: 'name', label: 'Connection name', kind: 'text', required: true, hint: 'JDBC Request refers to this name.' },
        { key: 'url', label: 'JDBC URL', kind: 'text', placeholder: 'jdbc:postgresql://localhost:5432/app' },
        { key: 'driver', label: 'Driver class', kind: 'text' },
        { key: 'username', label: 'User', kind: 'text' },
        { key: 'password', label: 'Password', kind: 'password' },
      ],
    },
  },
};

const ROOT_METADATA: NodeTypeMetadata = {
  type: 'root',
  label: 'Test Plan',
  description: 'The plan; holds thread groups and plan-wide config elements',
  category: 'root',
  icon: 'pi-sitemap',
  color: 'var(--tc-cat-test-plan)',
  canHaveChildren: true,
  childCategories: CHILD_CATEGORIES.root,
  defaultConfig: {},
  fields: [],
};

/**
 * The node types the plan runner supports, with their config fields and
 * default values (canonical executor keys). Types not listed here load as
 * "unsupported".
 */
@Injectable({
  providedIn: 'root'
})
export class NodeRegistryService {
  private readonly registry = new Map<string, NodeTypeMetadata>([['root', ROOT_METADATA]]);

  constructor() {
    for (const [category, defs] of Object.entries(DEFINITIONS) as [NodeCategory, Record<string, Def>][]) {
      const childCategories = CHILD_CATEGORIES[category];
      for (const [type, def] of Object.entries(defs)) {
        this.registry.set(type, {
          type,
          label: def.label,
          description: def.description,
          category,
          icon: def.icon,
          color: `var(--tc-cat-${category})`,
          canHaveChildren: childCategories.length > 0,
          childCategories,
          defaultConfig: def.defaults ?? {},
          fields: def.fields ?? [],
        });
      }
    }
  }

  /** Metadata of a supported type, or undefined for an unsupported one. */
  get(type: NodeType): NodeTypeMetadata | undefined {
    return this.registry.get(type);
  }

  isSupported(type: NodeType): boolean {
    return this.registry.has(type);
  }

  /** All supported types except the root, in palette order. */
  getAll(): NodeTypeMetadata[] {
    return SUPPORTED_NODE_TYPES.map((type) => this.registry.get(type)!);
  }

  getByCategory(category: NodeCategory): NodeTypeMetadata[] {
    return this.getAll().filter((m) => m.category === category);
  }

  /** Palette categories in display order. */
  getCategories(): NodeCategory[] {
    return [...CATEGORY_ORDER];
  }

  getCategoryLabel(category: NodeCategory): string {
    return CATEGORY_LABELS[category];
  }

  getAllowedChildren(parentType: NodeType): NodeTypeMetadata[] {
    const parent = this.get(parentType);
    if (!parent) return [];
    return this.getAll().filter((m) => parent.childCategories.includes(m.category));
  }

  canAddChild(parentType: NodeType, childType: NodeType): boolean {
    const parent = this.get(parentType);
    const child = this.get(childType);
    return !!parent && !!child && parent.childCategories.includes(child.category);
  }

  /** A fresh copy of the default config for a new node. */
  getDefaultConfig(type: NodeType): NodeConfig {
    return structuredClone(this.get(type)?.defaultConfig ?? {});
  }

  getFields(type: NodeType): FieldDef[] {
    return this.get(type)?.fields ?? [];
  }
}
