/**
 * HOCON Parser for TestCraft Test Plans
 *
 * Parses HOCON configuration files into TestCraft test plan objects.
 * Syntax is read by hocon-syntax.ts (see that file for the supported subset).
 * This module adds includes, substitutions, environment overrides, node ids
 * and structure validation.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { logger } from '../../common/logger.js';
import { parseHoconText, HoconSyntaxError } from './hocon-syntax.js';
import { EXECUTABLE_NODE_TYPES, PLAN_ONLY_NODE_TYPES, jsonPathSyntaxError, jdbcQueryKind, SSL_MODES } from '../testing/executor.js';
import { parseDurationMs } from '../../common/durations.js';

/**
 * The run limits, the same values as MAX_STEPS and MAX_THREADS in plan-runner.ts. They are kept here
 * because tests mock plan-runner.js, and an import from it breaks the validator in those tests.
 */
export const VALIDATOR_MAX_STEPS = 10000;
export const VALIDATOR_MAX_THREADS = 200;
const MAX_STEPS = VALIDATOR_MAX_STEPS;
const MAX_THREADS = VALIDATOR_MAX_THREADS;
import {
  BOOLEAN_CONFIG_KEYS,
  parseBoolean,
  RESPONSE_TEST_FIELDS,
  RESPONSE_TEST_FIELD_ALIASES,
  RESPONSE_TEST_TYPES,
  THROUGHPUT_STYLES,
} from '../../common/booleans.js';
import type {
  HoconTestPlan,
  HoconNode,
  HoconVariable,
  HoconConnection,
} from '@testcraft/shared-types';

export interface ParseOptions {
  basePath?: string;
  environment?: string;
  variables?: Record<string, unknown>;
  resolveIncludes?: boolean;
}

export interface ParseResult {
  plan: HoconTestPlan;
  errors: ParseError[];
  warnings: string[];
  includes: string[];
}

export interface ParseError {
  line?: number;
  column?: number;
  message: string;
}

export class HoconParser {
  private options: ParseOptions;
  private includes: string[] = [];
  private errors: ParseError[] = [];
  private warnings: string[] = [];

  constructor(options: ParseOptions = {}) {
    this.options = {
      basePath: process.cwd(),
      resolveIncludes: true,
      ...options,
    };
  }

  /**
   * Parse HOCON string into test plan
   */
  async parse(content: string): Promise<ParseResult> {
    this.includes = [];
    this.errors = [];
    this.warnings = [];

    try {
      // Steps 1-4: Read HOCON syntax into a plain object
      let parsed: any = parseHoconText(content, { warnings: this.warnings });

      // Step 5: Resolve includes
      if (this.options.resolveIncludes) {
        parsed = await this.resolveIncludes(parsed);
      }

      // Step 6: Resolve substitutions
      parsed = this.resolveSubstitutions(parsed, this.options.variables || {});

      // Step 7: Apply environment overrides
      if (this.options.environment && parsed.testcraft?.plan?.environments) {
        parsed = this.applyEnvironment(parsed, this.options.environment);
      }

      // Step 8: Generate IDs for nodes
      if (parsed.testcraft?.plan?.nodes) {
        parsed.testcraft.plan.nodes = this.generateNodeIds(parsed.testcraft.plan.nodes);
      }

      // Step 9: Validate structure
      this.validateStructure(parsed);

      return {
        plan: parsed as HoconTestPlan,
        errors: this.errors,
        warnings: this.warnings,
        includes: this.includes,
      };
    } catch (err) {
      this.errors.push(
        err instanceof HoconSyntaxError
          ? { line: err.line, column: err.column, message: err.message }
          : { message: err instanceof Error ? err.message : 'Unknown parse error' }
      );
      return {
        plan: { testcraft: { version: '1.0', plan: { name: 'Error', nodes: [] } } },
        errors: this.errors,
        warnings: this.warnings,
        includes: this.includes,
      };
    }
  }

  /**
   * Parse HOCON file
   */
  async parseFile(filePath: string): Promise<ParseResult> {
    const absolutePath = path.isAbsolute(filePath)
      ? filePath
      : path.join(this.options.basePath || process.cwd(), filePath);

    try {
      const content = await fs.readFile(absolutePath, 'utf-8');
      this.options.basePath = path.dirname(absolutePath);
      return this.parse(content);
    } catch (err) {
      this.errors.push({
        message: `Failed to read file: ${filePath}`,
      });
      return {
        plan: { testcraft: { version: '1.0', plan: { name: 'Error', nodes: [] } } },
        errors: this.errors,
        warnings: this.warnings,
        includes: [],
      };
    }
  }

  /**
   * Resolve include directives.
   *
   * `include "file"` is read relative to basePath; a path that leaves basePath
   * is refused. When the included file is a full plan (testcraft.plan), its
   * nodes are placed before the including object's own nodes, and its
   * variables and connections are used as defaults.
   */
  private async resolveIncludes(obj: any): Promise<any> {
    if (typeof obj !== 'object' || obj === null) {
      return obj;
    }

    if (Array.isArray(obj)) {
      return Promise.all(obj.map((item) => this.resolveIncludes(item)));
    }

    const result: any = {};
    const files: string[] = [];

    for (const [key, value] of Object.entries(obj)) {
      if (key === 'include' && (typeof value === 'string' || Array.isArray(value))) {
        files.push(...(Array.isArray(value) ? value : [value]).filter((v) => typeof v === 'string'));
      } else {
        result[key] = await this.resolveIncludes(value);
      }
    }

    const basePath = path.resolve(this.options.basePath || process.cwd());
    const includedNodes: HoconNode[] = [];

    for (const file of files) {
      this.includes.push(file);
      const includePath = path.resolve(basePath, file);
      if (includePath !== basePath && !includePath.startsWith(basePath + path.sep)) {
        this.warnings.push(`Include outside the plan directory refused: ${file}`);
        continue;
      }

      try {
        const includeContent = await fs.readFile(includePath, 'utf-8');
        const included = await this.resolveIncludes(parseHoconText(includeContent));
        const includedPlan = included?.testcraft?.plan;

        if (includedPlan) {
          if (Array.isArray(includedPlan.nodes)) includedNodes.push(...includedPlan.nodes);
          for (const section of ['variables', 'connections']) {
            if (includedPlan[section]) {
              result[section] = { ...includedPlan[section], ...result[section] };
            }
          }
        } else {
          for (const [key, value] of Object.entries(included)) {
            if (!(key in result)) result[key] = value;
          }
        }
      } catch (err) {
        this.warnings.push(`Failed to include: ${file}`);
      }
    }

    if (includedNodes.length > 0) {
      result.nodes = [...includedNodes, ...(Array.isArray(result.nodes) ? result.nodes : [])];
    }

    return result;
  }

  /**
   * Resolve variable substitutions
   */
  private resolveSubstitutions(obj: any, variables: Record<string, unknown>): any {
    if (typeof obj === 'string') {
      // Handle ${variable} substitutions. ${env.NAME} stays as written: a plan must never see the
      // server environment.
      return obj.replace(/\$\{([^}]+)\}/g, (match, path) => {
        if (path.startsWith('env.')) return match;

        // Resolve from variables
        const parts = path.split('.');
        let value: any = variables;
        for (const part of parts) {
          value = value?.[part];
        }

        return value !== undefined ? String(value) : match;
      });
    }

    if (Array.isArray(obj)) {
      return obj.map((item) => this.resolveSubstitutions(item, variables));
    }

    if (typeof obj === 'object' && obj !== null) {
      const result: any = {};
      for (const [key, value] of Object.entries(obj)) {
        result[key] = this.resolveSubstitutions(value, variables);
      }
      return result;
    }

    return obj;
  }

  /**
   * Apply environment-specific overrides
   */
  private applyEnvironment(obj: any, environment: string): any {
    const env = obj.testcraft?.plan?.environments?.[environment];
    if (!env) {
      this.warnings.push(`Environment '${environment}' not found`);
      return obj;
    }

    // Handle inheritance
    if (env.extends) {
      const parentEnv = obj.testcraft.plan.environments[env.extends];
      if (parentEnv) {
        Object.assign(env.variables || {}, parentEnv.variables, env.variables);
      }
    }

    // Merge environment variables
    if (env.variables) {
      obj.testcraft.plan.variables = {
        ...obj.testcraft.plan.variables,
        ...Object.fromEntries(
          Object.entries(env.variables).map(([k, v]) => [
            k,
            { type: 'string', value: v },
          ])
        ),
      };
    }

    // Merge connection overrides
    if (env.connections) {
      for (const [name, overrides] of Object.entries(env.connections)) {
        if (obj.testcraft.plan.connections?.[name]) {
          Object.assign(obj.testcraft.plan.connections[name], overrides);
        }
      }
    }

    return obj;
  }

  /**
   * Generate unique IDs for nodes
   */
  private generateNodeIds(nodes: HoconNode[]): HoconNode[] {
    return nodes.map((node) => {
      const newNode = { ...node };
      if (!newNode.id) {
        newNode.id = uuidv4();
      }
      if (newNode.children) {
        newNode.children = this.generateNodeIds(newNode.children);
      }
      return newNode;
    });
  }

  /**
   * Validate the parsed structure
   */
  private validateStructure(obj: any): void {
    if (!obj.testcraft) {
      this.errors.push({ message: 'Missing root "testcraft" element' });
      return;
    }

    if (!obj.testcraft.version) {
      this.warnings.push('Missing version, defaulting to 1.0');
      obj.testcraft.version = '1.0';
    }

    if (!obj.testcraft.plan) {
      this.errors.push({ message: 'Missing "plan" element' });
      return;
    }

    if (!obj.testcraft.plan.name) {
      this.errors.push({ message: 'Missing plan name' });
    }

    if (!obj.testcraft.plan.nodes || !Array.isArray(obj.testcraft.plan.nodes)) {
      this.errors.push({ message: 'Missing or invalid "nodes" array' });
    }
  }
}

/** Plan keys the serializer writes first, in this order. */
const PLAN_KEY_ORDER = ['name', 'description', 'tags', 'author', 'settings', 'variables', 'environments', 'connections', 'nodes'] as const;
/** Node keys the serializer writes first, in this order. */
const NODE_KEY_ORDER = ['id', 'name', 'type', 'enabled', 'description', 'timeout', 'retries', 'retryDelay', 'continueOnError', 'config', 'ai', 'children'] as const;

/**
 * Serialize test plan to HOCON format
 */
export class HoconSerializer {
  private indentSize: number;

  constructor(indentSize: number = 2) {
    this.indentSize = indentSize;
  }

  /**
   * Serialize test plan to HOCON string
   */
  /**
   * Serialize a test plan to HOCON. Lossless for a JSON-shaped plan (A-4): the known plan and
   * node keys come first in a fixed order, then every other key in its original order; values
   * keep their type (the string "no" stays a string; numbers, booleans, null, arrays and nested
   * objects are written as given). HOCON comments and formatting of an original file are not kept.
   */
  serialize(plan: HoconTestPlan): string {
    const lines: string[] = [];

    lines.push('# TestCraft Test Plan');
    lines.push(`# Generated: ${new Date().toISOString()}`);
    lines.push('');
    lines.push('testcraft {');
    lines.push(`  version = "${this.escape(String(plan.testcraft.version))}"`);
    lines.push('');
    lines.push('  plan {');

    const p = plan.testcraft.plan as unknown as Record<string, unknown>;
    for (const key of this.ordered(p, PLAN_KEY_ORDER)) {
      const value = p[key];
      if (key === 'nodes' && Array.isArray(value)) {
        lines.push(`    nodes = [`);
        for (const node of value) lines.push(...this.serializeItem(node, 6, true));
        lines.push('    ]');
      } else {
        lines.push(...this.serializeEntry(key, value, 4));
      }
    }

    lines.push('  }');
    lines.push('}');

    return lines.join('\n');
  }

  /** Known keys that are present, in `order`, then the other keys in their original order. */
  private ordered(obj: Record<string, unknown>, order: readonly string[]): string[] {
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined);
    const known = order.filter((k) => keys.includes(k));
    return [...known, ...keys.filter((k) => !order.includes(k))];
  }

  private serializeNode(node: Record<string, unknown>, indent: number): string[] {
    const pad = ' '.repeat(indent);
    const lines: string[] = [`${pad}{`];
    for (const key of this.ordered(node, NODE_KEY_ORDER)) {
      const value = node[key];
      if (key === 'children' && Array.isArray(value)) {
        lines.push(`${pad}  children = [`);
        for (const child of value) lines.push(...this.serializeItem(child, indent + 4, true));
        lines.push(`${pad}  ]`);
      } else {
        lines.push(...this.serializeEntry(key, value, indent + 2));
      }
    }
    lines.push(`${pad}}`);
    return lines;
  }

  /** One array item on its own lines. `asNode`: objects are plan nodes (known keys first). */
  private serializeItem(item: unknown, indent: number, asNode = false): string[] {
    const pad = ' '.repeat(indent);
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      if (asNode) return this.serializeNode(item as Record<string, unknown>, indent);
      return [`${pad}{`, ...this.serializeObject(item as Record<string, unknown>, indent + 2), `${pad}}`];
    }
    if (Array.isArray(item)) {
      return [`${pad}[`, ...item.flatMap((inner) => this.serializeItem(inner, indent + 2)), `${pad}]`];
    }
    return [`${pad}${this.scalar(item)}`];
  }

  /** A scalar as HOCON text: strings quoted, numbers, booleans and null as written. */
  private scalar(value: unknown): string {
    if (typeof value === 'string') return `"${this.escape(value)}"`;
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
    if (typeof value === 'boolean') return String(value);
    if (value === null) return 'null';
    return `"${this.escape(String(value))}"`;
  }

  /** `key = value` (or `key { ... }`, `key = [ ... ]`); undefined writes nothing. */
  private serializeEntry(rawKey: string, value: unknown, indent: number): string[] {
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return [];
    const pad = ' '.repeat(indent);
    const key = this.key(rawKey);
    if (Array.isArray(value)) {
      if (value.every((v) => typeof v === 'string')) {
        return [`${pad}${key} = [${value.map((v) => `"${this.escape(v)}"`).join(', ')}]`];
      }
      return [`${pad}${key} = [`, ...value.flatMap((item) => this.serializeItem(item, indent + 2)), `${pad}]`];
    }
    if (value !== null && typeof value === 'object') {
      return [`${pad}${key} {`, ...this.serializeObject(value as Record<string, unknown>, indent + 2), `${pad}}`];
    }
    return [`${pad}${key} = ${this.scalar(value)}`];
  }

  private serializeObject(obj: Record<string, unknown>, indent: number): string[] {
    return Object.entries(obj).flatMap(([key, value]) => this.serializeEntry(key, value, indent));
  }

  /** Quote keys that HOCON would read as a path or reject. */
  private key(name: string): string {
    return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(name) ? name : `"${this.escape(name)}"`;
  }

  private escape(str: string): string {
    return str
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  }
}

// Export singleton instances
// Used for content received over the API: includes are not read from the server's disk.
export const hoconParser = new HoconParser({ resolveIncludes: false });
export const hoconSerializer = new HoconSerializer();

/**
 * Helper function to parse HOCON content
 */
export function parseHocon(content: string): any {
  // Syntax only: no includes, substitutions or environment overrides.
  // Throws HoconSyntaxError (with line and column) on invalid input.
  const warnings: string[] = [];
  const parsed: any = parseHoconText(content, { warnings });
  const plan = parsed.testcraft?.plan;
  if (plan && plan.version === undefined && parsed.testcraft.version !== undefined) {
    plan.version = String(parsed.testcraft.version);
  }
  // Syntax warnings (D-11) travel with the plan object, so validateTestPlan(plan) reports them.
  if (warnings.length > 0 && plan && typeof plan === 'object') syntaxWarnings.set(plan, warnings);
  return parsed;
}

/** Warnings from parseHocon, keyed by the parsed plan object (not part of the plan's data). */
const syntaxWarnings = new WeakMap<object, string[]>();

/**
 * Helper function to serialize to HOCON
 */
export function serializeToHocon(plan: any): string {
  return hoconSerializer.serialize({ testcraft: { version: '1.0', plan } });
}

/**
 * Helper function to validate a test plan
 */
export function validateTestPlan(plan: any): { valid: boolean; errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!plan) {
    errors.push('Plan is empty');
    return { valid: false, errors, warnings };
  }

  if (!plan.name) {
    errors.push('Missing plan name');
  }

  if (!plan.nodes || !Array.isArray(plan.nodes)) {
    errors.push('Missing or invalid "nodes" array');
  }

  if (!plan.version) {
    warnings.push('Missing version, will default to 1.0');
  }
  if (typeof plan === 'object') warnings.push(...(syntaxWarnings.get(plan) ?? []));

  // Boolean values: true/false, or yes/no/on/off as strings. Any other value gives the default.
  const booleanDefaults: Record<string, boolean> = {
    recycle: true, followRedirects: true, quotedData: true, remove: true, removeAfterRun: true, checkReturnCode: true,
  };
  const notBoolean = (value: unknown): boolean =>
    value !== undefined && value !== null && parseBoolean(value) === undefined && !(typeof value === 'string' && value.includes('${'));
  const booleanWarning = (where: string, key: string, value: unknown): string =>
    `${where}: ${key} = ${JSON.stringify(value)} is not a boolean; the run uses ${booleanDefaults[key.replace(/^.*\./, '')] ?? false}. Use true or false.`;
  if (plan.settings && typeof plan.settings === 'object' && notBoolean(plan.settings.stopOnError)) {
    warnings.push(booleanWarning('Plan settings', 'stopOnError', plan.settings.stopOnError));
  }

  // The executor also runs these alias types as postgresql-request (executor.ts, case
  // 'yugabyte-request'). They stay out of EXECUTABLE_NODE_TYPES, which lists the node types.
  const aliasTypes = ['yugabyte-request', 'database-request'];
  const knownTypes = new Set<string>([
    ...(Object.values(EXECUTABLE_NODE_TYPES) as ReadonlyArray<readonly string[]>).flat(),
    ...(Object.values(PLAN_ONLY_NODE_TYPES) as ReadonlyArray<readonly string[]>).flat(),
    ...aliasTypes,
  ]);
  const onSampleErrorValues = new Set(['continue', 'startnextloop', 'stopthread', 'stoptest', 'stoptestnow']);
  const threadGroupTypes = new Set(['thread-group', 'setup-thread-group', 'teardown-thread-group']);
  const shellKeys = ['command', 'arguments', 'environmentVariables', 'workingDirectory', 'timeout', 'checkReturnCode', 'expectedReturnCode'];
  const seenIds = new Set<string>();
  type RawNode = { id?: string; type?: string; name?: string; enabled?: unknown; config?: Record<string, unknown>; children?: unknown };
  const isNode = (x: unknown): x is RawNode => !!x && typeof x === 'object';
  const blank = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'string' && !v.trim());

  // jdbc-connection-config names (the runner binds them plan-wide, like JMeter). A context-setup
  // node or a ${...} pool name can supply a connection only at run time: then no JDBC warning.
  const dataSourceNames = new Set<string>();
  let runtimeConnections = false;
  const collect = (nodes: unknown): void => {
    if (!Array.isArray(nodes)) return;
    for (const x of nodes) {
      if (!isNode(x) || x.enabled === false) continue;
      if (x.type === 'context-setup') runtimeConnections = true;
      if (x.type === 'jdbc-connection-config') {
        const c = x.config ?? {};
        const name = String(c.name ?? c.variableName ?? c.dataSource ?? '').trim();
        if (name.includes('${')) runtimeConnections = true;
        if (name) dataSourceNames.add(name);
      }
      collect(x.children);
    }
  };
  collect(plan.nodes);

  /**
   * defaultsInScope: an enabled http-request-defaults is a sibling of this level or of an
   * ancestor (the runner's scope rule). active: no ancestor and no node itself is disabled.
   */
  const walk = (nodes: unknown[], depth: number, defaultsInScope: boolean, active: boolean): void => {
    const scoped = defaultsInScope ||
      nodes.some((x) => isNode(x) && x.type === 'http-request-defaults' && x.enabled !== false);
    for (const node of nodes ?? []) {
      if (!isNode(node)) continue;
      const n = node;
      const label = n.name ?? n.id ?? '?';
      const on = active && n.enabled !== false;
      if (typeof n.id === 'string') {
        if (seenIds.has(n.id)) {
          warnings.push(`Duplicate node id "${n.id}": the repeat runs as "${n.id}~2" (then ~3, ...) with its own state; give each node its own id`);
        }
        seenIds.add(n.id);
      }
      if (typeof n.type !== 'string') {
        warnings.push(`Node "${n.name ?? n.id ?? '?'}" has no type`);
      } else if (!knownTypes.has(n.type)) {
        warnings.push(`Unknown node type "${n.type}" ("${n.name ?? n.id ?? '?'}"); the run will fail on this step`);
      }
      if (n.type && threadGroupTypes.has(n.type) && n.config?.onSampleError !== undefined) {
        const normalized = String(n.config.onSampleError).toLowerCase().replace(/[-_\s]/g, '');
        if (!onSampleErrorValues.has(normalized)) {
          warnings.push(`"${n.name ?? 'thread group'}": unknown onSampleError "${n.config.onSampleError}"; the run treats it as continue`);
        }
      }
      const c = n.config ?? {};
      // The runner disables a node only for enabled = false (a real boolean).
      if (typeof n.enabled === 'string') {
        warnings.push(`Node "${label}": enabled = ${JSON.stringify(n.enabled)} is a string; the node stays enabled. Use enabled = ${parseBoolean(n.enabled) ?? false}.`);
      }
      if (c && typeof c === 'object') {
        for (const [key, value] of Object.entries(c)) {
          if (BOOLEAN_CONFIG_KEYS.has(key) && notBoolean(value)) {
            warnings.push(booleanWarning(`Node "${label}"`, key, value));
          }
          // Boolean fields of list entries, such as cookies[].secure.
          if (Array.isArray(value)) {
            value.forEach((item, i) => {
              if (!item || typeof item !== 'object' || Array.isArray(item)) return;
              for (const [inner, innerValue] of Object.entries(item as Record<string, unknown>)) {
                if (BOOLEAN_CONFIG_KEYS.has(inner) && notBoolean(innerValue)) {
                  warnings.push(booleanWarning(`Node "${label}"`, `${key}[${i}].${inner}`, innerValue));
                }
              }
            });
          }
        }
      }
      const literal = (v: unknown): v is string | number => (typeof v === 'string' || typeof v === 'number') && !String(v).includes('${');
      // Node timing keys (D-8). A ${...} value is resolved at run time. 0 means "no limit".
      const timing = n as Record<string, unknown>;
      for (const key of ['timeout', 'retryDelay'] as const) {
        const value = timing[key];
        if (value === undefined || value === null || (typeof value === 'string' && value.includes('${'))) continue;
        if (value === 0 || value === '0' || parseDurationMs(value) !== undefined) continue;
        warnings.push(key === 'timeout'
          ? `Node "${label}": timeout ${JSON.stringify(value)} is not a duration (use 5000, "5s" or "500ms"); the node runs without a time limit`
          : `Node "${label}": retryDelay ${JSON.stringify(value)} is not a duration (use 5000, "5s" or "500ms"); retries run without a delay`);
      }
      if (timing.retries !== undefined && timing.retries !== null && !(typeof timing.retries === 'string' && timing.retries.includes('${'))) {
        const retries = typeof timing.retries === 'string' && timing.retries.trim() !== '' ? Number(timing.retries) : timing.retries;
        if (typeof retries !== 'number' || !Number.isInteger(retries) || retries < 0) {
          warnings.push(`Node "${label}": retries ${JSON.stringify(timing.retries)} is not a whole number of 0 or more; the node runs without retries`);
        }
      }
      // Database samplers (B-1, B-4, B-7).
      if (on && n.type && ['postgresql-request', 'yugabyte-request', 'database-request'].includes(n.type)) {
        for (const key of ['host', 'database', 'user'] as const) {
          if (blank(c[key])) warnings.push(`${n.type} "${label}" has no ${key}; the step will fail`);
        }
      }
      if (literal(c.sslmode) && !(SSL_MODES as readonly string[]).includes(String(c.sslmode).trim().toLowerCase())) {
        warnings.push(`Node "${label}": unknown sslmode "${c.sslmode}"; use ${SSL_MODES.join(', ')}. The step will fail`);
      }
      if (n.type === 'jdbc-request' && literal(c.queryType) && jdbcQueryKind(String(c.queryType)) === 'unsupported') {
        warnings.push(`JDBC request "${label}": queryType "${c.queryType}" is not supported; use Select Statement, Update Statement, Prepared Select Statement or Prepared Update Statement. The step will fail`);
      }
      if (n.type === 'response-assertion') {
        if (literal(c.testField)) {
          const field = String(c.testField).trim().toLowerCase();
          if (!RESPONSE_TEST_FIELDS.includes(RESPONSE_TEST_FIELD_ALIASES[field] ?? field)) {
            warnings.push(`Response assertion "${label}": unknown testField "${c.testField}"; use one of: ${RESPONSE_TEST_FIELDS.join(', ')}`);
          }
        }
        if (literal(c.testType) && !RESPONSE_TEST_TYPES.includes(String(c.testType).trim().toLowerCase())) {
          warnings.push(`Response assertion "${label}": unknown testType "${c.testType}"; use contains, matches, equals or substring with negation = true`);
        }
      }
      if (n.type === 'throughput-controller' && literal(c.style) && !THROUGHPUT_STYLES.includes(String(c.style).trim().toLowerCase())) {
        warnings.push(`Throughput controller "${label}": unknown style "${c.style}"; use percent or total. The run uses percent`);
      }
      if (n.type === 'json-extractor' || n.type === 'json-assertion') {
        const kind = n.type === 'json-extractor' ? 'JSON extractor' : 'JSON assertion';
        const paths: unknown[] = [c.jsonPath];
        if (n.type === 'json-extractor' && Array.isArray(c.extra)) {
          for (const spec of c.extra) if (spec && typeof spec === 'object') paths.push((spec as Record<string, unknown>).jsonPath);
        }
        for (const p of paths) {
          if (!literal(p)) continue;
          const problem = jsonPathSyntaxError(String(p));
          if (problem) warnings.push(`${kind} "${label}": invalid JSONPath "${p}" (${problem}); the step will fail`);
        }
      }
      if (on && n.type && threadGroupTypes.has(n.type) && depth > 0) {
        warnings.push(`Thread group "${label}" is not at the top level of the plan; the run records it as a failure`);
      }
      if (on && n.type === 'http-request' && !scoped) {
        const absolutePath = typeof c.path === 'string' && /^(https?:\/\/|\$\{)/i.test(c.path);
        if (!c.url && !absolutePath && !c.serverName) {
          warnings.push(`HTTP request "${label}" has no url or server name; the step will fail`);
        }
      }
      if (on && n.type === 'shell-command' && blank(c.command)) {
        warnings.push(`Shell command "${label}" has no command; the step will fail`);
      }
      if (n.type === 'shell-command') {
        for (const key of Object.keys(c)) {
          if (!shellKeys.includes(key)) {
            warnings.push(`Shell command "${label}": unknown config key "${key}" is ignored; known keys: ${shellKeys.join(', ')}`);
          }
        }
      }
      if (on && n.type === 'docker-run' && blank(c.imageName)) {
        warnings.push(`Docker run "${label}" has no imageName; the step will fail`);
      }
      if (on && n.type === 'graphql-request' && blank(c.endpoint)) {
        warnings.push(`GraphQL request "${label}" has no endpoint; the step will fail`);
      }
      if (on && n.type === 'tcp-sampler' && blank(c.server)) {
        warnings.push(`TCP sampler "${label}" has no server; the step will fail`);
      }
      if (on && n.type === 'tcp-sampler' && !blank(c.eolByte) && !String(c.eolByte).includes('${')) {
        const eol = Number(c.eolByte);
        if (!Number.isInteger(eol) || eol < -128 || eol > 127) {
          warnings.push(`TCP sampler "${label}": eolByte ${String(c.eolByte)} is not a byte value from -128 to 127; it is ignored`);
        }
      }
      if (on && n.type === 'jdbc-request' && !runtimeConnections) {
        const ref = String(c.connectionRef ?? '').trim();
        const hasEndpoint = !blank(c.url) || !blank(c.databaseUrl) || !blank(c.host);
        if (ref && !ref.includes('${') && !hasEndpoint && !dataSourceNames.has(ref)) {
          warnings.push(`JDBC request "${label}": no enabled jdbc-connection-config is named "${ref}"; the step will fail`);
        }
      }
      if (Array.isArray(n.children)) walk(n.children, depth + 1, scoped, on);
    }
  };
  if (Array.isArray(plan.nodes)) walk(plan.nodes, 0, false, true);

  // Run limits, on literal values only (a value with ${...} is known at run time).
  if (Array.isArray(plan.nodes)) {
    const literalNumber = (v: unknown): number | undefined => {
      if (v === undefined || v === null || String(v).includes('${') || String(v).trim() === '') return undefined;
      const value = Number(v);
      return Number.isFinite(value) ? value : undefined;
    };
    const samplerTypes = new Set<string>([...EXECUTABLE_NODE_TYPES.samplers, ...EXECUTABLE_NODE_TYPES.containers, ...aliasTypes]);
    const countSamplers = (nodes: unknown): number => {
      if (!Array.isArray(nodes)) return 0;
      let count = 0;
      for (const x of nodes) {
        if (!isNode(x) || x.enabled === false) continue;
        if (typeof x.type === 'string' && samplerTypes.has(x.type)) count++;
        count += countSamplers(x.children);
      }
      return count;
    };
    let totalThreads = 0;
    for (const group of plan.nodes) {
      if (!isNode(group) || group.enabled === false || !group.type || !threadGroupTypes.has(group.type)) continue;
      const c = group.config ?? {};
      const rawThreads = c.threads ?? c.numThreads ?? c.users;
      const threads = rawThreads === undefined ? 1 : literalNumber(rawThreads);
      if (threads === undefined) continue;
      const groupThreads = Math.max(1, Math.floor(threads) || 1);
      totalThreads += groupThreads;
      const rawLoops = c.loops ?? c.loopCount;
      const loops = rawLoops === undefined ? 1 : literalNumber(rawLoops);
      if (loops === undefined || loops < 0) continue;
      const steps = groupThreads * Math.floor(loops) * countSamplers(group.children);
      if (steps > MAX_STEPS) {
        warnings.push(`Thread group "${group.name ?? group.id ?? '?'}" will run about ${steps} steps; a run stops at ${MAX_STEPS}`);
      }
    }
    // The literal groups alone are over the limit: groups with ${...} only add to it.
    if (totalThreads > MAX_THREADS) {
      warnings.push(`The plan asks for ${totalThreads} threads; the limit is ${MAX_THREADS}; the run will fail`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}
