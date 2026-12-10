/**
 * Node executor
 *
 * Runs one node: a sampler, timer, assertion, extractor or script. Every case
 * does the real work or returns an error. Structural nodes (thread groups,
 * controllers, config elements) only make sense inside a plan and are run by
 * the plan runner (modules/hocon/plan-runner.ts).
 */

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import vm from 'node:vm';
import pg from 'pg';
import { JSONPath } from 'jsonpath-plus';
import AjvModule from 'ajv';
import * as cheerio from 'cheerio';
import { DOMParser } from '@xmldom/xmldom';
import xpath from 'xpath';
import { k8sClient } from '../containers/k8s-client.js';
import { safeRegex, safeRegexTest } from '../../common/safe-regex.js';
import { evaluateCondition } from '../../common/condition.js';
import { isTrue, RESPONSE_TEST_FIELDS, RESPONSE_TEST_FIELD_ALIASES, RESPONSE_TEST_TYPES } from '../../common/booleans.js';
import { parseDurationMs } from '../../common/durations.js';
import { resolveDbTarget } from './db-target.js';

export type NodeStatus = 'success' | 'error' | 'timeout';

export interface NodeResult {
  status: NodeStatus;
  output: unknown;
  error?: string;
  extractedValues?: Record<string, unknown>;
}

export type NodeLog = (level: string, message: string, metadata?: Record<string, unknown>) => void;

/** The sampler result that assertions, extractors and post-processors read. */
export interface ResponseInput {
  statusCode?: number;
  statusText?: string;
  headers?: Record<string, string>;
  body: string;
  /** Response body size in bytes as received (before charset decoding). */
  bodySize?: number;
  duration?: number;
  url?: string;
  /** Headers the sampler sent (HTTP samplers). */
  requestHeaders?: Record<string, string>;
  /** Body the sampler sent, cut at 2000 characters (HTTP samplers). */
  requestBody?: string;
}

/** Node types that execute here. The plan runner handles the structural types below. */
export const EXECUTABLE_NODE_TYPES = {
  samplers: [
    'http-request', 'graphql-request', 'jdbc-request', 'postgresql-request', 'shell-command',
    'script-sampler', 'tcp-sampler', 'websocket-request', 'context-setup',
  ],
  containers: ['docker-run', 'docker-stop', 'k8s-pod'],
  timers: ['constant-timer', 'uniform-random-timer', 'gaussian-random-timer', 'poisson-random-timer'],
  assertions: [
    'response-assertion', 'json-assertion', 'json-schema-assertion', 'duration-assertion',
    'size-assertion', 'xpath-assertion', 'xml-assertion', 'md5hex-assertion', 'jsr223-assertion',
  ],
  extractors: ['json-extractor', 'regex-extractor', 'boundary-extractor', 'css-extractor', 'xpath-extractor'],
  processors: ['jsr223-preprocessor', 'jsr223-postprocessor'],
} as const;

/** Node types that run only inside a plan (see plan-runner.ts). */
export const PLAN_ONLY_NODE_TYPES = {
  threadGroups: ['thread-group', 'setup-thread-group', 'teardown-thread-group'],
  controllers: [
    'simple-controller', 'loop-controller', 'if-controller', 'while-controller', 'foreach-controller',
    'switch-controller', 'transaction-controller', 'once-only-controller', 'random-controller',
    'random-order-controller', 'interleave-controller', 'runtime-controller', 'throughput-controller',
    'parallel-controller',
  ],
  config: [
    'http-request-defaults', 'http-header-manager', 'http-cookie-manager', 'http-authorization-manager',
    'csv-data-set', 'counter', 'random-variable', 'user-defined-variables', 'jdbc-connection-config',
  ],
  timers: ['constant-throughput-timer'],
} as const;

const SCRIPT_TIMEOUT_MS = 2000;

type NameValue = { name: string; value: string; encode?: boolean; useEquals?: boolean };

function nameValueList(value: unknown): NameValue[] {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item && typeof item === 'object' && (item as { name?: unknown }).name !== undefined)
      .map((item) => {
        const entry = item as { name: unknown; value?: unknown; encode?: unknown; useEquals?: unknown };
        const pair: NameValue = { name: String(entry.name), value: String(entry.value ?? '') };
        // JMeter "URL Encode?" off: the pair is sent as written.
        if (entry.encode !== undefined && !isTrue(entry.encode, true)) pair.encode = false;
        // JMeter "Include Equals?" off: the query string has the name and value without "=".
        if (entry.useEquals !== undefined && !isTrue(entry.useEquals, true)) pair.useEquals = false;
        return pair;
      });
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).map(([name, item]) => ({ name, value: String(item ?? '') }));
  }
  return [];
}

/**
 * Form encoding (as URLSearchParams); a pair with encode = false is written as given.
 * `query`: useEquals = false leaves out the "="; a form body always has it (as in JMeter).
 */
function formEncode(pairs: NameValue[], query = false): string {
  return pairs
    .map((p) => {
      const name = p.encode === false ? p.name : new URLSearchParams([[p.name, '']]).toString().slice(0, -1);
      const value = p.encode === false ? p.value : new URLSearchParams([['', p.value]]).toString().slice(1);
      return `${name}${query && p.useEquals === false ? '' : '='}${value}`;
    })
    .join('&');
}

function headerRecord(value: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const { name, value: item } of nameValueList(value)) headers[name] = item;
  return headers;
}

/** `url`, or protocol + serverName + port + path as in JMeter. */
export function buildHttpUrl(config: Record<string, unknown>): URL {
  if (typeof config.url === 'string' && config.url) {
    return new URL(config.url);
  }
  let path = String(config.path ?? '/');
  if (/^https?:\/\//i.test(path)) return new URL(path);
  const host = String(config.serverName ?? '').trim();
  if (!host) {
    throw new Error('HTTP request has no server name or url');
  }
  const protocol = String(config.protocol || 'http').replace(/:$/, '');
  const port = config.port !== undefined && config.port !== '' ? `:${config.port}` : '';
  if (!path.startsWith('/')) path = `/${path}`;
  return new URL(`${protocol}://${host}${port}${path}`);
}

export interface JdbcUrlParts {
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
}

const JDBC_DEFAULT_PORTS: Record<string, number> = { postgresql: 5432, yugabytedb: 5433 };

/**
 * Connection settings from a JDBC URL, as the PostgreSQL JDBC driver reads them:
 * jdbc:postgresql://host[:port][/database][?user=..&password=..], also with several
 * hosts (the first is used) and jdbc:postgresql:database (localhost). jdbc:yugabytedb://
 * is read the same way (default port 5433). Other drivers cannot run: the step fails.
 */
export function parseJdbcUrl(url: string): JdbcUrlParts {
  const match = /^jdbc:(postgresql|yugabytedb):(.*)$/i.exec(url.trim());
  if (!match) {
    throw new Error(`JDBC URL "${url}" is not supported: TestCraft runs SQL with the PostgreSQL client, so only jdbc:postgresql:// and jdbc:yugabytedb:// URLs work`);
  }
  const scheme = match[1].toLowerCase();
  let rest = match[2];
  let query = '';
  const q = rest.indexOf('?');
  if (q >= 0) {
    query = rest.slice(q + 1);
    rest = rest.slice(0, q);
  }
  const parts: JdbcUrlParts = { host: 'localhost', port: JDBC_DEFAULT_PORTS[scheme] };
  if (rest.startsWith('//')) {
    rest = rest.slice(2);
    const slash = rest.indexOf('/');
    const first = (slash >= 0 ? rest.slice(0, slash) : rest).split(',')[0];
    const hostPort = /^(\[[^\]]*\]|[^:]*)(?::(\d+))?$/.exec(first);
    if (hostPort?.[1]) parts.host = hostPort[1].replace(/^\[|\]$/g, '');
    if (hostPort?.[2]) parts.port = Number(hostPort[2]);
    const database = slash >= 0 ? rest.slice(slash + 1) : '';
    if (database) parts.database = decodeURIComponent(database);
  } else if (rest && rest !== '/') {
    parts.database = decodeURIComponent(rest.replace(/^\//, ''));
  }
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const key = pair.slice(0, eq);
    const value = decodeURIComponent(pair.slice(eq + 1));
    if (key === 'user') parts.user = value;
    if (key === 'password') parts.password = value;
  }
  return parts;
}

/** A column value as JMeter stores it in a variable: text; SQL NULL leaves the variable unset. */
function jdbcValue(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

// ---------------------------------------------------------------------------
// DB samplers (postgresql-request, yugabyte-request, database-request, jdbc-request)
// ---------------------------------------------------------------------------

/**
 * Type parsers of every DB sampler client: `timestamp` (1114) and `date` (1082) keep the
 * DB text ("2026-01-15 10:00:00", "2026-01-15"), so the result does not depend on the API
 * time zone (B-5); their arrays become string arrays. Everything else uses the pg defaults.
 */
const DB_TYPES = {
  getTypeParser(oid: number, format?: 'text' | 'binary'): unknown {
    if (format !== 'binary') {
      if (oid === 1114 || oid === 1082) return (value: string) => value;
      if (oid === 1115 || oid === 1182) return pg.types.getTypeParser(1009 as Parameters<typeof pg.types.getTypeParser>[0], 'text');
    }
    const id = oid as Parameters<typeof pg.types.getTypeParser>[0];
    return format === 'binary' ? pg.types.getTypeParser(id, 'binary') : pg.types.getTypeParser(id);
  },
} as unknown as pg.CustomTypesConfig;

/** After a cancel the socket is destroyed when the client has not closed within this time. */
const DB_STOP_GRACE_MS = 1000;

/** sslmode values (libpq). prefer and allow connect without TLS and warn. */
export const SSL_MODES = ['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'] as const;

/**
 * pg `ssl` option for a libpq sslmode (B-7). Returns an error text for an unknown mode or a
 * root certificate that is not PEM text.
 */
export function dbSslOption(
  sslmode: unknown,
  sslRootCert: unknown,
  servername: string
): { ssl: false | Record<string, unknown>; warning?: string } | { error: string } {
  const mode = sslmode === undefined || sslmode === null || sslmode === '' ? 'disable' : String(sslmode).trim().toLowerCase();
  if (!(SSL_MODES as readonly string[]).includes(mode)) {
    return { error: `sslmode "${String(sslmode)}" is not supported; use disable, require, verify-ca or verify-full` };
  }
  if (mode === 'disable') return { ssl: false };
  if (mode === 'allow' || mode === 'prefer') return { ssl: false, warning: `sslmode=${mode} is not supported; connected without TLS` };
  let ca: string | undefined;
  if (sslRootCert !== undefined && sslRootCert !== null && sslRootCert !== '') {
    const text = String(sslRootCert);
    if (!text.includes('-----BEGIN')) return { error: 'sslRootCert must be the PEM text of the CA certificate' };
    ca = text;
  }
  const base: Record<string, unknown> = { servername, ...(ca ? { ca } : {}) };
  if (mode === 'require') return { ssl: { ...base, rejectUnauthorized: false } };
  if (mode === 'verify-ca') return { ssl: { ...base, rejectUnauthorized: true, checkServerIdentity: () => undefined } };
  return { ssl: { ...base, rejectUnauthorized: true } };
}

/** sslmode from a JDBC URL query (`sslmode=require`, `ssl=true`), or undefined. */
export function jdbcUrlSslMode(url: string): string | undefined {
  const q = url.indexOf('?');
  if (q < 0) return undefined;
  let mode: string | undefined;
  for (const pair of url.slice(q + 1).split('&')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const key = pair.slice(0, eq).toLowerCase();
    const value = decodeURIComponent(pair.slice(eq + 1));
    if (key === 'sslmode') mode = value;
    else if (key === 'ssl' && mode === undefined && isTrue(value)) mode = 'verify-full';
  }
  return mode;
}

/** One statement's result in the sampler output. */
export interface DbStatementResult {
  command: string | null;
  rowCount: number | null;
  columns: string[];
  rows: Array<Record<string, unknown>>;
  fields: Array<{ name: string; dataTypeID: number }>;
}

/** Column names with repeats renamed `a`, `a_2`, `a_3`, so no value is lost (B-6). */
export function uniqueColumnNames(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((name) => {
    let out = name;
    for (let i = 2; used.has(out); i++) out = `${name}_${i}`;
    used.add(out);
    return out;
  });
}

function statementResult(result: pg.QueryArrayResult): DbStatementResult {
  const fields = (result.fields ?? []).map((f) => ({ name: f.name, dataTypeID: f.dataTypeID }));
  const columns = uniqueColumnNames(fields.map((f) => f.name));
  const rows = (result.rows ?? []).map((values) => {
    const row: Record<string, unknown> = {};
    columns.forEach((name, i) => { row[name] = (values as unknown[])[i]; });
    return row;
  });
  return { command: result.command ?? null, rowCount: result.rowCount ?? null, columns, rows, fields };
}

/**
 * A jdbc-request queryType as the executor runs it. JMeter names ("Prepared Select Statement")
 * and short forms ("prepared-select", "select") are read. '' (not set) runs the text.
 */
export function jdbcQueryKind(queryType: string): 'plain' | 'prepared' | 'unsupported' {
  const key = queryType.toLowerCase().replace(/statement/g, '').replace(/[\s_\-()]/g, '');
  if (key === '' || key === 'select' || key === 'update') return 'plain';
  if (key === 'preparedselect' || key === 'preparedupdate' || key === 'prepared') return 'prepared';
  return 'unsupported';
}

/** jdbc-request `parameters`: a list, or JMeter's comma-separated text; `]NULL[` is SQL NULL. */
export function jdbcParameters(value: unknown): unknown[] {
  if (value === undefined || value === null || value === '') return [];
  const list = Array.isArray(value) ? value : String(value).split(',');
  return list.map((item) => (item === ']NULL[' ? null : item));
}

/** `?` placeholders outside quotes become `$1..$n` (JDBC prepared statement text to PostgreSQL). */
export function jdbcPlaceholders(query: string): string {
  let out = '';
  let n = 0;
  let quote: string | undefined;
  for (let i = 0; i < query.length; i++) {
    const ch = query[i];
    if (quote) {
      out += ch;
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
    } else if (ch === '?') {
      out += `$${++n}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Run one query on a new client and close it. Every statement's result is returned (a text
 * with several statements gives several). The signal stops the work (B-2): a CancelRequest
 * stops the backend's query, the client is ended, and the socket is destroyed after
 * DB_STOP_GRACE_MS. Rejects with "Stopped: the query was cancelled" after an abort.
 */
export async function runDbQuery(
  clientConfig: pg.ClientConfig,
  text: string,
  values: unknown[] | undefined,
  signal?: AbortSignal
): Promise<DbStatementResult[]> {
  const stoppedError = () => new Error('Stopped: the query was cancelled');
  if (signal?.aborted) throw stoppedError();
  const client = new pg.Client({ ...clientConfig, types: DB_TYPES });
  const internals = client as unknown as {
    activeQuery?: unknown;
    processID?: number;
    connection?: { stream?: { destroy(): void } };
  };
  client.on('error', () => { /* reported by the pending connect or query */ });
  let stopped = false;
  const onAbort = () => {
    if (stopped) return;
    stopped = true;
    const active = internals.activeQuery;
    if (active && internals.processID) {
      try {
        // A CancelRequest on a separate connection (plain TCP; the server accepts it without TLS).
        const canceller = new pg.Client({ host: clientConfig.host, port: clientConfig.port });
        const conn = (canceller as unknown as { connection: { on(e: string, f: () => void): void; stream?: { destroy(): void } } }).connection;
        conn.on('error', () => { /* best effort */ });
        // pg 8 Client.prototype.cancel(client, query): not in @types/pg.
        (canceller as unknown as { cancel(c: pg.Client, q: unknown): void }).cancel(client, active);
        setTimeout(() => conn.stream?.destroy(), 2000).unref();
      } catch { /* best effort */ }
    }
    client.end().catch(() => { /* closed below */ });
    setTimeout(() => internals.connection?.stream?.destroy(), DB_STOP_GRACE_MS).unref();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await client.connect();
    if (stopped) throw stoppedError();
    const result = await client.query({ text, values: values as unknown[] | undefined, rowMode: 'array' } as pg.QueryArrayConfig);
    const list = (Array.isArray(result) ? result : [result]) as pg.QueryArrayResult[];
    return list.map(statementResult);
  } catch (err) {
    if (stopped) throw stoppedError();
    throw err;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (!stopped) await client.end().catch(() => { /* already closed */ });
  }
}

/**
 * pg client settings of a DB sampler: the checked target address (B-1), TLS (B-7) and the
 * server-side statement timeout. Returns an error text instead when the step cannot run.
 */
async function dbClientConfig(
  settings: { host: string; port: number; database: string; user: string; password: unknown; sslmode: unknown; sslRootCert: unknown; queryTimeout: unknown },
  options: ExecuteOptions
): Promise<{ config: pg.ClientConfig; warning?: string } | { error: string }> {
  let target: { host: string; servername: string };
  try {
    target = await resolveDbTarget(settings.host, settings.port, { allowAppDatabase: options.allowAppDatabase === true });
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  const ssl = dbSslOption(settings.sslmode, settings.sslRootCert, target.servername);
  if ('error' in ssl) return { error: ssl.error };
  const statementTimeout = parseDurationMs(settings.queryTimeout);
  return {
    config: {
      host: target.host,
      port: settings.port,
      database: settings.database,
      user: settings.user,
      // No default password: an empty value means none (B-1).
      password: settings.password === undefined || settings.password === null ? undefined : String(settings.password),
      ssl: ssl.ssl as pg.ClientConfig['ssl'],
      connectionTimeoutMillis: 10000,
      ...(statementTimeout ? { statement_timeout: statementTimeout } : {}),
    },
    warning: ssl.warning,
  };
}

/** A TCP port number, or undefined. */
function portOf(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
}

/**
 * The sampler output of a DB result list: rows, fields and columns of the last statement that
 * returned columns (else the last statement), plus `statements` when there were several.
 * Returns an error text for an empty query.
 */
export function dbOutput(results: DbStatementResult[]): { output: Record<string, unknown>; main: DbStatementResult } | { error: string } {
  if (results.length === 0 || results.every((r) => r.command === null)) return { error: 'The query is empty' };
  const withColumns = results.filter((r) => r.fields.length > 0);
  const main = withColumns[withColumns.length - 1] ?? results[results.length - 1];
  const output: Record<string, unknown> = {
    rowCount: main.rowCount,
    rows: main.rows,
    columns: main.columns,
    fields: main.fields,
  };
  if (results.length > 1) output.statements = results.map((r) => ({ command: r.command, rowCount: r.rowCount }));
  return { output, main };
}

function substituteVariables(value: unknown, context: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([^}]+)\}/g, (match, name) => {
      const found = context[String(name).trim()];
      return found === undefined ? match : String(found);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => substituteVariables(item, context));
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = substituteVariables(item, context);
    }
    return result;
  }
  return value;
}

/** The last stderr line that is not a stack frame, cut to 200 characters. */
export function lastErrorLine(stderr: string): string {
  // Skip stack frames and docker's "See/Run 'docker run --help'" hint, which hides the real error above it.
  const lines = stderr
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^at\s|^\.\.\.\s\d+\smore$/.test(l) && !/^(See|Run) '?docker[\w -]*--help/.test(l));
  return (lines.pop() ?? '').slice(0, 200);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** JMeter GaussianRandomTimer: (long) abs(gaussian * deviation + constant delay). */
export function gaussianTimerDelay(constantDelay: number, deviation: number, gaussian: number): number {
  return Math.floor(Math.abs(gaussian * deviation + constantDelay));
}

// ---------------------------------------------------------------------------
// HTTP helpers: charset, redirects and cookies across hops, connect timeout
// ---------------------------------------------------------------------------

function charsetOf(contentType: string | null | undefined): string | undefined {
  return /charset\s*=\s*"?([^";\s]+)/i.exec(contentType ?? '')?.[1];
}

/** TextDecoder for the Content-Type charset; utf-8 when it is missing or unknown. */
function decoderFor(contentType: string | null | undefined): TextDecoder {
  try {
    return new TextDecoder(charsetOf(contentType) ?? 'utf-8');
  } catch {
    return new TextDecoder('utf-8');
  }
}

/** Byte size of a decoded body in its Content-Type charset (used when the raw size is not known). */
function encodedSize(text: string, headers: Record<string, string> | undefined): number {
  const contentType = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'content-type')?.[1];
  const encoding = charsetOf(contentType) ? decoderFor(contentType).encoding : 'utf-8';
  if (encoding.startsWith('utf-16')) return text.length * 2;
  if (/^(ibm866|iso-8859-\d+|koi8-[ru]|macintosh|windows-\d+|x-mac-cyrillic)$/.test(encoding)) return text.length;
  return Buffer.byteLength(text, 'utf8');
}

const REDIRECT_CODES = [301, 302, 303, 307, 308];
/** JMeter httpsampler.max_redirects default. */
const MAX_REDIRECTS = 20;

interface HopCookie { value: string; domain: string; hostOnly: boolean }

/** Cookies set during one sample's redirects, so later hops send them (as JMeter's cookie manager does). */
function applySetCookies(jar: Map<string, HopCookie>, url: URL, setCookies: string[]): void {
  for (const header of setCookies) {
    const [pair, ...attributes] = header.split(';');
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const cookie: HopCookie = { value: pair.slice(eq + 1).trim(), domain: url.hostname, hostOnly: true };
    let maxAge: number | undefined;
    let expires: number | undefined;
    for (const attribute of attributes) {
      const [rawKey, ...rest] = attribute.split('=');
      const key = rawKey.trim().toLowerCase();
      const value = rest.join('=').trim();
      if (key === 'domain' && value) {
        cookie.domain = value.replace(/^\./, '').toLowerCase();
        cookie.hostOnly = false;
      }
      if (key === 'max-age' && value !== '') maxAge = Number(value);
      if (key === 'expires') expires = Date.parse(value);
    }
    const expired = maxAge !== undefined ? maxAge <= 0 : expires !== undefined && !Number.isNaN(expires) && expires <= Date.now();
    if (expired) jar.delete(name);
    else jar.set(name, cookie);
  }
}

function hopCookieHeader(jar: Map<string, HopCookie>, url: URL): string {
  const host = url.hostname;
  return [...jar]
    .filter(([, c]) => host === c.domain || (!c.hostOnly && host.endsWith(`.${c.domain}`)))
    .map(([name, c]) => `${name}=${c.value}`)
    .join('; ');
}

const GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.1');
const connectAgents = new Map<number, object>();

/**
 * An undici Agent with a connect timeout. The class is taken from Node's own fetch
 * dispatcher, so no extra dependency is needed. Undefined if it is not available.
 */
async function connectTimeoutDispatcher(ms: number): Promise<object | undefined> {
  const cached = connectAgents.get(ms);
  if (cached) return cached;
  const holder = globalThis as unknown as Record<symbol, unknown>;
  // Node creates its global dispatcher on the first fetch() call.
  if (!holder[GLOBAL_DISPATCHER]) await fetch('data:,').catch(() => undefined);
  const Agent = (holder[GLOBAL_DISPATCHER] as { constructor?: unknown } | undefined)?.constructor;
  if (typeof Agent !== 'function' || Agent.name !== 'Agent') return undefined;
  const agent = new (Agent as new (options: object) => object)({ connect: { timeout: ms } });
  if (connectAgents.size < 32) connectAgents.set(ms, agent);
  return agent;
}

function responseOf(inputs: Record<string, unknown>): ResponseInput | undefined {
  const response = inputs.response as ResponseInput | undefined;
  if (!response || typeof response !== 'object') {
    return undefined;
  }
  return { ...response, body: typeof response.body === 'string' ? response.body : JSON.stringify(response.body ?? '') };
}

function noResponse(nodeType: string): NodeResult {
  return { status: 'error', output: null, error: `${nodeType} needs a sampler response: put it under a sampler` };
}

function parseMatchNumber(matchNumber: unknown): number {
  return matchNumber === undefined || matchNumber === null || String(matchNumber).trim() === '' ? 1 : Number(matchNumber);
}

/**
 * JMeter match numbers: 0 = random, n > 0 = n-th match (1-based), -1 = all.
 * -1 follows JMeter's RegexExtractor: name = default value, name_1..name_N and
 * name_matchNr = N; name_(N+1)..name_(previous matchNr) are removed (returned
 * as undefined) so values from an earlier, larger match set do not stay behind.
 * `vars` are the thread's current variables.
 */
function pickMatches(
  name: string,
  matches: string[],
  matchNumber: unknown,
  defaultValue: unknown,
  vars: Record<string, unknown> = {}
): Record<string, unknown> {
  const n = parseMatchNumber(matchNumber);
  if (n < 0) {
    const values: Record<string, unknown> = { [name]: defaultValue, [`${name}_matchNr`]: String(matches.length) };
    matches.forEach((match, index) => {
      values[`${name}_${index + 1}`] = match;
    });
    const previous = Number(vars[`${name}_matchNr`]) || 0;
    for (let i = matches.length + 1; i <= previous; i++) values[`${name}_${i}`] = undefined;
    return values;
  }
  if (matches.length === 0) {
    return { [name]: defaultValue };
  }
  const index = n === 0 ? Math.floor(Math.random() * matches.length) : n - 1;
  return { [name]: index < matches.length ? matches[index] : defaultValue };
}

/** JMeter RegexExtractor.saveGroups: base_g0..base_gN and base_g = N; drops base_g(N+1).. from an earlier match. */
function saveRegexGroups(values: Record<string, unknown>, base: string, match: RegExpMatchArray, vars: Record<string, unknown>): void {
  const previous = Number(vars[`${base}_g`]) || 0;
  for (let g = 0; g < match.length; g++) values[`${base}_g${g}`] = match[g] ?? undefined;
  values[`${base}_g`] = String(match.length - 1);
  for (let g = match.length; g <= previous; g++) values[`${base}_g${g}`] = undefined;
}

/** JMeter RegexExtractor.removeGroups: removes base_g and base_g0..base_gN. */
function removeRegexGroups(values: Record<string, unknown>, base: string, vars: Record<string, unknown>): void {
  const groups = Number(vars[`${base}_g`]);
  if (!Number.isFinite(groups) || vars[`${base}_g`] === undefined) return;
  values[`${base}_g`] = undefined;
  for (let g = 0; g <= groups; g++) values[`${base}_g${g}`] = undefined;
}

function extracted(values: Record<string, unknown>): NodeResult {
  return { status: 'success', output: values, extractedValues: values };
}

/**
 * A syntax problem in a JSONPath, or undefined. jsonpath-plus reports none: it evaluates `$..[`
 * to the whole document. Checks: a start other than `$`, `@` or a name (Jayway puts `$.` before
 * a name), unbalanced brackets or parentheses outside quotes, an unterminated quote, empty
 * brackets, and a path that ends with `.`, `..` or `[`.
 */
export function jsonPathSyntaxError(path: string): string | undefined {
  const text = path.trim();
  if (text === '') return 'the path is empty';
  if (!/^[$@A-Za-z_]/.test(text)) return 'a path starts with $ or @';
  const open: string[] = [];
  let quote: string | undefined;
  let previous = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '[' || ch === '(') open.push(ch);
    else if (ch === ']' || ch === ')') {
      const expected = ch === ']' ? '[' : '(';
      if (open.pop() !== expected) return `unexpected "${ch}" at position ${i + 1}`;
      if (ch === ']' && previous === '[') return 'empty brackets []';
    }
    if (ch.trim()) previous = ch;
  }
  if (quote) return 'unterminated quote';
  if (/(\.|\[)$/.test(text)) return `the path ends with "${text.endsWith('..') ? '..' : text.slice(-1)}"`;
  if (open.length > 0) return `unclosed "${open[open.length - 1]}"`;
  return undefined;
}

function jsonPathValues(body: string, path: string): unknown[] {
  const problem = jsonPathSyntaxError(path);
  if (problem) throw new InvalidJsonPathError(`Invalid JSONPath "${path}": ${problem}`);
  const json = JSON.parse(body);
  return JSONPath({ path, json, wrap: true }) as unknown[];
}

class InvalidJsonPathError extends Error {}

function stringify(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function parseXml(body: string): { doc: Document | null; errors: string[] } {
  const errors: string[] = [];
  const parser = new DOMParser({
    errorHandler: (level: string, message: string) => {
      errors.push(`${level}: ${String(message).split("\n")[0]}`); // xmldom 0.8 reports unclosed tags as warnings
    },
  } as never);
  const doc = parser.parseFromString(body, 'text/xml') as unknown as Document;
  return { doc: errors.length === 0 ? doc : null, errors };
}

function xpathSelect(body: string, query: string): string[] {
  const { doc, errors } = parseXml(body);
  if (!doc) {
    throw new Error(`Response is not well-formed XML: ${errors[0]}`);
  }
  const result = xpath.select(query, doc as never);
  const nodes = Array.isArray(result) ? result : [result];
  return nodes.map((node) => {
    if (node === null || node === undefined) return '';
    if (typeof node !== 'object') return String(node);
    const n = node as { nodeValue?: string | null; textContent?: string | null };
    return n.nodeValue ?? n.textContent ?? '';
  });
}

/**
 * A JMeter-like scripting API for JavaScript scripts: `vars.get/put`, `prev`,
 * `log`. Scripts run in a node:vm context with a time limit. node:vm is not a
 * security boundary: only run plans you trust on an API server you control.
 */
function runScript(
  script: string,
  inputs: Record<string, unknown>,
  log: NodeLog,
  extra: Record<string, unknown> = {}
): { result: unknown; changed: Record<string, unknown> } {
  const changed: Record<string, unknown> = {};
  const values: Record<string, unknown> = { ...inputs };
  const response = responseOf(inputs);
  const sandbox = {
    vars: {
      get: (name: string) => (values[name] === undefined ? null : String(values[name])),
      put: (name: string, value: unknown) => {
        values[name] = value;
        changed[name] = value;
      },
    },
    prev: response
      ? {
          ...response,
          getResponseDataAsString: () => response.body,
          getResponseCode: () => String(response.statusCode ?? ''),
          getTime: () => response.duration ?? 0,
        }
      : null,
    response,
    inputs: values,
    log: {
      info: (message: unknown) => log('info', String(message)),
      warn: (message: unknown) => log('warn', String(message)),
      error: (message: unknown) => log('error', String(message)),
    },
    JSON,
    Math,
    Date,
    ...extra,
  };
  const result = vm.runInNewContext(`(function () {\n${script}\n})()`, sandbox, { timeout: SCRIPT_TIMEOUT_MS });
  return { result, changed };
}

function scriptLanguageError(nodeType: string, language: unknown): NodeResult {
  return {
    status: 'error',
    output: null,
    error: `${nodeType}: language "${String(language)}" is not supported; only javascript runs in TestCraft`,
  };
}

function isJavaScript(language: unknown): boolean {
  const value = String(language ?? 'javascript').toLowerCase();
  return value === 'javascript' || value === 'js' || value === 'ecmascript' || value === 'nashorn' || value === 'graal.js';
}

const Ajv = (AjvModule as unknown as { default?: typeof AjvModule }).default ?? AjvModule;
const ajv = new (Ajv as unknown as new (options: object) => { compile: (schema: object) => ((data: unknown) => boolean) & { errors?: Array<{ instancePath: string; message?: string }> | null } })({ allErrors: true, strict: false });

/**
 * Named containers started by plan runs that have not ended: container name -> owner (execution id).
 * docker-run removes a leftover container with the same name before it starts, so without this
 * a second run would kill a container that another run is still using.
 */
const containerOwners = new Map<string, string>();

/** Called when a plan run ends: its container names can be reused (and leftovers removed). */
export function releaseContainers(owner: string): void {
  for (const [name, by] of containerOwners) {
    if (by === owner) containerOwners.delete(name);
  }
}

/**
 * This API instance, as written in the testcraft.instance label of the containers it starts.
 * Stable across restarts, so leftovers of a killed instance are recognised; two instances on
 * one host differ by port.
 */
export function testcraftInstanceId(): string {
  return process.env.TESTCRAFT_INSTANCE_ID || `${hostname()}:${process.env.PORT ?? '3000'}`;
}

interface ContainerInfo {
  name: string;
  /** Started by TestCraft (label testcraft.managed=true). */
  managed: boolean;
  instance?: string;
  run?: string;
  running: boolean;
}

/** docker inspect of a container by name or id; undefined when there is none. */
async function inspectContainer(target: string): Promise<ContainerInfo | undefined> {
  const out = await new Promise<string | undefined>((done) => {
    const proc = spawn('docker', ['inspect', '--type', 'container', '-f', '{{.Name}} {{json .Config.Labels}} {{.State.Running}}', target]);
    let text = '';
    proc.stdout.on('data', (data) => { text += data.toString(); });
    proc.on('close', (code) => done(code === 0 ? text.trim() : undefined));
    proc.on('error', () => done(undefined));
  });
  if (!out) return undefined;
  const first = out.indexOf(' ');
  const last = out.lastIndexOf(' ');
  let labels: Record<string, string> = {};
  try {
    labels = (JSON.parse(out.slice(first + 1, last)) as Record<string, string> | null) ?? {};
  } catch { /* no labels */ }
  return {
    name: out.slice(0, first).replace(/^\//, ''),
    managed: labels['testcraft.managed'] === 'true',
    instance: labels['testcraft.instance'],
    run: labels['testcraft.run'],
    running: out.slice(last + 1) === 'true',
  };
}

function otherInstanceMessage(info: ContainerInfo): string {
  return `Container "${info.name}" is running for another TestCraft instance (${info.instance}, run ${info.run}); choose another name or stop it there`;
}

/** Why an existing container of that name must not be removed before docker-run; undefined for a leftover. */
function preRunRefusal(info: ContainerInfo, owner: string | undefined): string | undefined {
  if (!info.managed) {
    return `Container "${info.name}" exists and was not started by TestCraft; remove it or choose another name`;
  }
  if (info.instance === testcraftInstanceId()) {
    const liveRun = info.run !== undefined && info.run !== owner && [...containerOwners.values()].includes(info.run);
    return liveRun
      ? `Container name "${info.name}" is in use by another running plan (${info.run}). Use a different name or wait for that run to end.`
      : undefined;
  }
  return info.running ? otherInstanceMessage(info) : undefined;
}

/** Options of executeNodeTest. */
export interface ExecuteOptions {
  signal?: AbortSignal;
  owner?: string;
  resolved?: boolean;
  /**
   * Open connections of the calling thread. tcp-sampler keeps its socket here between samples
   * (JMeter "Re-use connection"); the caller closes them when the thread ends. Without it,
   * each tcp-sampler call opens and closes its own connection.
   */
  connections?: Map<string, unknown>;
  /**
   * DB samplers may connect to the TestCraft database itself. True only for callers with the
   * admin scope (dev mode included); everyone else gets an error for that address (B-1).
   */
  allowAppDatabase?: boolean;
}

/** tcp-sampler without eolByte: the response ends when no data arrives for this long after data came. */
export const TCP_IDLE_MS = 500;

/** JMeter TCPClientImpl: an EOL byte from -128 to 127 (a Java byte) ends the response; other values turn it off. */
function eolByteOf(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n >= -128 && n <= 127 ? n & 0xff : undefined;
}

/**
 * tcp-sampler: write requestData, then read the response. As in JMeter (TCPClientImpl.read),
 * the response ends when the server closes the connection or a read ends with eolByte. Without
 * eolByte it also ends TCP_IDLE_MS after the last data. timeout is the longest wait for data.
 * closeConnection = true closes the socket after the sample; otherwise the socket stays open for
 * the next sample of the same thread to the same server and port (reUseConnection, default true).
 */
async function tcpExchange(config: Record<string, unknown>, options: ExecuteOptions): Promise<NodeResult> {
  const net = await import('node:net');
  const { server, port, requestData, closeConnection } = config;
  const timeoutMs = Number(config.timeout) || 10000;
  const eol = eolByteOf(config.eolByte);
  const close = isTrue(closeConnection);
  const pool = !close && isTrue(config.reUseConnection, true) ? options.connections : undefined;
  const key = `tcp:${String(server)}:${Number(port)}`;
  let socket = pool?.get(key) as import('node:net').Socket | undefined;
  if (socket && (socket.destroyed || !socket.writable)) {
    pool?.delete(key);
    socket = undefined;
  }
  const reused = socket !== undefined;
  if (!socket) {
    socket = new net.Socket();
    // An error while the socket waits in the pool must not crash the process; the next sample reconnects.
    socket.on('error', () => undefined);
  }
  const sock = socket;

  return new Promise<NodeResult>((resolve) => {
    const chunks: Buffer[] = [];
    let idle: NodeJS.Timeout | undefined;
    let done = false;

    const cleanup = () => {
      done = true;
      if (idle) clearTimeout(idle);
      sock.setTimeout(0);
      sock.off('data', onData);
      sock.off('end', onEnd);
      sock.off('close', onEnd);
      sock.off('error', onError);
      sock.off('timeout', onTimeout);
      options.signal?.removeEventListener('abort', onAbort);
    };
    const finish = (endedBy: 'eol' | 'idle' | 'close') => {
      if (done) return;
      cleanup();
      if (pool && endedBy !== 'close' && !sock.destroyed) pool.set(key, sock);
      else {
        pool?.delete(key);
        sock.destroy();
      }
      resolve({
        status: 'success',
        output: {
          server,
          port,
          requestData,
          responseData: Buffer.concat(chunks).toString('utf8'),
          closeConnection,
          endedBy,
          connection: reused ? 'reused' : 'new',
        },
      });
    };
    const fail = (result: NodeResult) => {
      if (done) return;
      cleanup();
      pool?.delete(key);
      sock.destroy();
      resolve(result);
    };
    function onData(data: Buffer) {
      chunks.push(data);
      if (eol !== undefined) {
        if (data.length > 0 && data[data.length - 1] === eol) finish('eol');
        return;
      }
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => finish('idle'), Math.min(TCP_IDLE_MS, timeoutMs));
    }
    function onEnd() {
      finish('close');
    }
    function onError(err: Error) {
      fail({ status: 'error', output: null, error: err.message });
    }
    function onTimeout() {
      fail({
        status: 'timeout',
        output: { server, port, timedOut: true, responseData: Buffer.concat(chunks).toString('utf8') },
        error: `TCP read timed out after ${timeoutMs}ms${eol !== undefined ? ` waiting for eolByte ${config.eolByte}` : ''}`,
      });
    }
    function onAbort() {
      fail({ status: 'error', output: null, error: 'TCP sample stopped' });
    }

    if (options.signal?.aborted) return onAbort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    sock.on('data', onData);
    sock.on('end', onEnd);
    sock.on('close', onEnd);
    sock.on('error', onError);
    sock.on('timeout', onTimeout);
    sock.setTimeout(timeoutMs);
    const send = () => {
      if (requestData) sock.write(String(requestData));
      if (close) sock.end();
    };
    if (reused) send();
    else sock.connect(Number(port), String(server), send);
  });
}

export async function executeNodeTest(
  nodeType: string,
  rawConfig: Record<string, unknown>,
  inputs: Record<string, unknown>,
  log: NodeLog,
  /**
   * owner: the plan run (execution id) that owns the named containers this step starts.
   * resolved: the config's ${...} references were already replaced (the plan runner does this);
   * substituting again would evaluate text inside variable values, which JMeter never does.
   */
  options: ExecuteOptions = {}
): Promise<NodeResult> {
  const { signal, owner } = options;
  const context: Record<string, unknown> = { ...inputs };
  const config = (options.resolved ? { ...(rawConfig ?? {}) } : substituteVariables(rawConfig ?? {}, context)) as Record<string, unknown>;

  log('debug', `Executing ${nodeType}`);

  switch (nodeType) {
    // =========================================================================
    // HTTP REQUEST
    // =========================================================================
    case 'http-request': {
      const method = String(config.method ?? 'GET').toUpperCase();
      let url: URL;
      try {
        url = buildHttpUrl(config);
      } catch (err) {
        return { status: 'error', output: null, error: err instanceof Error ? err.message : 'Bad URL' };
      }
      const headers = headerRecord(config.headers);
      // JMeter skips arguments with an empty name (in the query string and in a form body).
      const parameters = nameValueList(config.parameters).filter((p) => p.name !== '');
      const formParameters = nameValueList(config.formParameters).filter((p) => p.name !== '');
      const sendsBody = !['GET', 'HEAD', 'OPTIONS', 'DELETE'].includes(method);
      let body: string | undefined;
      if (config.bodyData !== undefined && config.bodyData !== '') {
        body = typeof config.bodyData === 'string' ? config.bodyData : JSON.stringify(config.bodyData);
      } else if (formParameters.length > 0 || (sendsBody && parameters.length > 0)) {
        body = formEncode([...formParameters, ...(sendsBody ? parameters : [])]);
        if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) {
          headers['Content-Type'] = 'application/x-www-form-urlencoded';
        }
      }
      if (!sendsBody || body === undefined || config.bodyData) {
        // GET-style requests (and raw-body requests) send parameters in the query string.
        const queryParams = sendsBody && body !== undefined && !config.bodyData ? [] : parameters;
        if (queryParams.some((p) => p.encode === false || p.useEquals === false)) {
          // Pairs sent as written (or without "=") are appended as text: searchParams would encode them again.
          const text = formEncode(queryParams, true);
          url.search = url.search.length > 1 ? `${url.search.slice(1)}&${text}` : text;
        } else {
          for (const p of queryParams) url.searchParams.append(p.name, p.value);
        }
      }
      const timeoutMs = Number(config.responseTimeout) || 30000;
      const connectTimeoutMs = Number(config.connectTimeout) || 0;
      const followRedirects = isTrue(config.followRedirects, true);
      const warnings: string[] = [];
      // JMeter sends a body with any method (DELETE included); Node fetch cannot send one with GET or HEAD.
      let sentBody = body;
      if (body !== undefined && (method === 'GET' || method === 'HEAD')) {
        sentBody = undefined;
        warnings.push(`The request body was not sent: Node fetch cannot send a body with ${method} (JMeter can)`);
      }
      const dispatcher = connectTimeoutMs > 0 ? await connectTimeoutDispatcher(connectTimeoutMs) : undefined;
      if (connectTimeoutMs > 0 && !dispatcher) warnings.push('connectTimeout was not applied: no undici Agent is available');
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      // The step signal (cancel or node timeout) stops the request and the body read too (C-1).
      const requestSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
      const request: Record<string, unknown> = { method, url: url.toString(), headers, body: sentBody?.slice(0, 2000) };
      if (warnings.length > 0) request.warnings = warnings;
      for (const warning of warnings) log('warn', warning);
      log('debug', `HTTP ${method} ${url}`);
      const started = Date.now();
      try {
        // Redirects are followed here, hop by hop, so every hop's Set-Cookie is kept and sent on later hops.
        let hopUrl = url;
        let hopMethod = method;
        let hopBody = sentBody;
        const hopHeaders: Record<string, string> = { ...headers };
        const setCookies: string[] = [];
        const cookieHops: Array<{ url: string; setCookies: string[] }> = [];
        const jar = new Map<string, HopCookie>();
        const carryCookies = config.cookieManager !== false;
        const cookieKey = Object.keys(headers).find((h) => h.toLowerCase() === 'cookie');
        if (carryCookies && cookieKey) applySetCookies(jar, url, headers[cookieKey].split(';'));
        let response: Response;
        let redirects = 0;
        let tooManyRedirects = false;
        for (;;) {
          response = await fetch(hopUrl, {
            method: hopMethod,
            headers: hopHeaders,
            body: hopBody,
            redirect: 'manual',
            signal: requestSignal,
            ...(dispatcher ? { dispatcher } : {}),
          } as RequestInit);
          const hopCookies = response.headers.getSetCookie();
          setCookies.push(...hopCookies);
          cookieHops.push({ url: hopUrl.toString(), setCookies: hopCookies });
          const location = response.headers.get('location');
          if (!followRedirects || !REDIRECT_CODES.includes(response.status) || !location) break;
          if (redirects >= MAX_REDIRECTS) {
            tooManyRedirects = true;
            break;
          }
          redirects++;
          await response.body?.cancel();
          const next = new URL(location, hopUrl);
          if (response.status !== 307 && response.status !== 308 && hopMethod !== 'GET' && hopMethod !== 'HEAD') {
            // 301/302/303: the next hop is a GET without a body.
            hopMethod = 'GET';
            hopBody = undefined;
            for (const h of Object.keys(hopHeaders)) {
              if (['content-type', 'content-length'].includes(h.toLowerCase())) delete hopHeaders[h];
            }
          }
          if (carryCookies) {
            applySetCookies(jar, hopUrl, hopCookies);
            for (const h of Object.keys(hopHeaders)) if (h.toLowerCase() === 'cookie') delete hopHeaders[h];
            const cookieHeader = hopCookieHeader(jar, next);
            if (cookieHeader) hopHeaders.Cookie = cookieHeader;
          }
          hopUrl = next;
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        const text = decoderFor(response.headers.get('content-type')).decode(bytes);
        const duration = Date.now() - started;
        const ok = response.status >= 200 && response.status < 400 && !tooManyRedirects;
        const responseHeaders: Record<string, string> = {};
        response.headers.forEach((value, name) => {
          responseHeaders[name] = value;
        });
        return {
          status: ok ? 'success' : 'error',
          output: {
            statusCode: response.status,
            statusText: response.statusText,
            headers: responseHeaders,
            // Set-Cookie of every hop, in order; cookieHops says which URL set which.
            setCookies,
            cookieHops,
            body: text,
            bodySize: bytes.byteLength,
            duration,
            url: hopUrl.toString(),
            redirects,
            request,
            ...(warnings.length > 0 ? { warnings } : {}),
          },
          error: tooManyRedirects
            ? `Too many redirects: more than ${MAX_REDIRECTS}`
            : ok ? undefined : `HTTP ${response.status} ${response.statusText}`,
        };
      } catch (err) {
        if (signal?.aborted && !controller.signal.aborted) {
          return { status: 'error', output: { request, duration: Date.now() - started }, error: 'Stopped: the request was cancelled' };
        }
        const timedOut = err instanceof Error && err.name === 'AbortError';
        const cause = err instanceof Error ? (err as { cause?: { message?: string; code?: string } }).cause : undefined;
        const connectTimedOut = cause?.code === 'UND_ERR_CONNECT_TIMEOUT';
        return {
          status: timedOut || connectTimedOut ? 'timeout' : 'error',
          output: { request, duration: Date.now() - started },
          error: timedOut
            ? `No response within ${timeoutMs} ms`
            : connectTimedOut
              ? `Connect timeout: no connection to ${url.host} within ${connectTimeoutMs} ms`
              : `${err instanceof Error ? err.message : 'HTTP request failed'}${cause?.message ? `: ${cause.message}` : ''}`,
        };
      } finally {
        clearTimeout(timeoutId);
      }
    }

    // =========================================================================
    // GRAPHQL REQUEST
    // =========================================================================
    case 'graphql-request': {
      const { endpoint, query, variables, headers } = config;

      log('debug', `GraphQL request to ${endpoint}`);
      // responseTimeout (default 30000 ms, as http-request) and the step signal stop the request (C-1).
      const gqlTimeoutMs = Number(config.responseTimeout) || 30000;
      const gqlTimeout = new AbortController();
      const gqlTimer = setTimeout(() => gqlTimeout.abort(), gqlTimeoutMs);
      const gqlSignal = signal ? AbortSignal.any([gqlTimeout.signal, signal]) : gqlTimeout.signal;

      try {
        const response = await fetch(endpoint as string, {
          method: 'POST',
          signal: gqlSignal,
          headers: {
            'Content-Type': 'application/json',
            // An object or a [{ name, value }] list, as in the other samplers.
            ...headerRecord(headers),
          },
          body: JSON.stringify({
            query,
            variables: variables || {},
          }),
        });

        const responseText = await response.text();
        let responseBody: unknown;
        try {
          responseBody = JSON.parse(responseText);
        } catch {
          responseBody = responseText;
        }

        log('debug', `GraphQL response status: ${response.status}`);

        // Per the GraphQL spec, errors with no data mean the request failed even on HTTP 200.
        const body = responseBody as { data?: unknown; errors?: Array<{ message?: string }> } | null;
        const gqlErrors = body && typeof body === 'object' && Array.isArray(body.errors) && body.errors.length > 0 && body.data == null
          ? body.errors.map((e) => e?.message ?? String(e)).join('; ')
          : undefined;
        const ok = response.ok && !gqlErrors;

        return {
          status: ok ? 'success' : 'error',
          output: {
            statusCode: response.status,
            body: responseBody,
          },
          error: ok ? undefined : gqlErrors ? `GraphQL errors: ${gqlErrors}` : `GraphQL error: ${response.status}`,
        };
      } catch (err) {
        if (signal?.aborted && !gqlTimeout.signal.aborted) {
          return { status: 'error', output: null, error: 'Stopped: the request was cancelled' };
        }
        if (gqlTimeout.signal.aborted) {
          return { status: 'timeout', output: null, error: `No response within ${gqlTimeoutMs} ms` };
        }
        return {
          status: 'error',
          output: null,
          error: err instanceof Error ? err.message : 'GraphQL request failed',
        };
      } finally {
        clearTimeout(gqlTimer);
      }
    }

    // =========================================================================
    // YUGABYTE REQUEST (PostgreSQL compatible - replaces Redis)
    // =========================================================================
    case 'yugabyte-request':
    case 'postgresql-request':
    case 'database-request': {
      // No built-in connection defaults: they matched the TestCraft database (B-1).
      const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === '';
      for (const key of ['host', 'database', 'user'] as const) {
        if (blank(config[key])) return { status: 'error', output: null, error: `${nodeType} needs "${key}"` };
      }
      if (config.query === undefined || config.query === null) {
        return { status: 'error', output: null, error: `${nodeType} needs "query"` };
      }
      const host = String(config.host).trim();
      const database = String(config.database);
      const user = String(config.user);
      const port = blank(config.port) ? (nodeType === 'yugabyte-request' ? 5433 : 5432) : portOf(config.port);
      if (port === undefined) return { status: 'error', output: null, error: `port "${String(config.port)}" is not a valid port` };
      const parameters = Array.isArray(config.parameters) ? config.parameters : undefined;

      log('debug', `${nodeType} on ${host}:${port}/${database}`);
      const prepared = await dbClientConfig(
        { host, port, database, user, password: config.password, sslmode: config.sslmode, sslRootCert: config.sslRootCert, queryTimeout: config.queryTimeout },
        options
      );
      if ('error' in prepared) return { status: 'error', output: null, error: prepared.error };
      try {
        const results = await runDbQuery(prepared.config, String(config.query), parameters, signal);
        const out = dbOutput(results);
        if ('error' in out) return { status: 'error', output: { host, port, database }, error: out.error };
        const warnings = prepared.warning ? [prepared.warning] : [];
        return {
          status: 'success',
          output: { host, port, database, ...out.output, ...(warnings.length > 0 ? { warnings } : {}) },
        };
      } catch (err) {
        return {
          status: 'error',
          output: null,
          error: err instanceof Error ? err.message : 'Database query failed',
        };
      }
    }

    // =========================================================================
    // DOCKER RUN - REAL IMPLEMENTATION
    // =========================================================================
    case 'docker-run': {
      const {
        imageName,
        imageTag = 'latest',
        command: dockerCommand,
        args: dockerArgs = [],
        environment = {},
        volumes = [],
        ports = [],
        network,
        cpuLimit,
        memoryLimit,
        pullPolicy = 'ifNotPresent',
        removeAfterRun = true,
        detach: configDetach = false,
        name: containerName,
        timeout: dockerTimeout = 60000,
        waitForHealthy = false,
        healthCheckTimeout = 60000,
      } = config;

      if (typeof imageName !== 'string' || !imageName.trim()) {
        return {
          status: 'error',
          output: null,
          error: config.image !== undefined
            ? 'docker-run needs "imageName" (found "image"); put the tag in "imageTag"'
            : 'docker-run needs "imageName", for example imageName = "postgres", imageTag = "16"',
        };
      }

      // docker run --pull (Docker 20.10 or later). Kubernetes names are accepted too.
      const pullFlags: Record<string, string> = { always: 'always', never: 'never', missing: 'missing', ifnotpresent: 'missing' };
      const pullFlag = pullFlags[String(pullPolicy).trim().toLowerCase()];
      if (!pullFlag) {
        return {
          status: 'error',
          output: null,
          error: `docker-run "pullPolicy" must be "always", "never" or "ifNotPresent" (found "${String(pullPolicy)}")`,
        };
      }

      // Auto-detect database images that need detached mode
      const databaseImages = ['postgres', 'mysql', 'mariadb', 'mongodb', 'mongo', 'redis', 'yugabyte'];
      const isDatabase = databaseImages.some(db => (imageName as string).toLowerCase().includes(db));
      const detach = isTrue(configDetach) || isDatabase;

      // Generate random suffix for unique container names (unless user specified one)
      const randomSuffix = Math.random().toString(36).substring(2, 8);
      const sanitizedImageName = (imageName as string).replace(/[^a-z0-9]/gi, '-').toLowerCase();
      const autoContainerName = containerName
        ? containerName as string
        : `testcraft-${sanitizedImageName}-${randomSuffix}`;

      const fullImage = `${imageName}:${imageTag}`;
      log('info', `Docker run: ${fullImage}${detach ? ' (detached)' : ''}${isDatabase ? ' (database detected)' : ''}`);
      log('info', `Container name: ${autoContainerName}${!containerName ? ' (auto-generated)' : ''}`);

      if (containerName) {
        const usedBy = containerOwners.get(autoContainerName);
        if (usedBy !== undefined && usedBy !== owner) {
          return {
            status: 'error',
            output: null,
            error: `Container name "${autoContainerName}" is in use by another running plan (${usedBy}). Use a different name or wait for that run to end.`,
          };
        }
      }
      // Every container this run starts, named or generated: docker-stop refuses it to other runs.
      const ownedBefore = containerOwners.has(autoContainerName);
      if (owner) containerOwners.set(autoContainerName, owner);
      const runLabel = owner ?? 'adhoc';

      // Pre-run cleanup: a named container that is a TestCraft leftover is removed. A container
      // TestCraft did not start, or one that a live run (here or on another instance) uses, is not.
      let preRunCleanupPerformed = false;
      let preRunCleanupContainerRemoved = false;
      const notes: string[] = [];
      if (containerName) {
        log('info', `Pre-run cleanup: Checking for existing container: ${autoContainerName}`);
        preRunCleanupPerformed = true;
        const existing = await inspectContainer(autoContainerName);
        const refusal = existing ? preRunRefusal(existing, owner) : undefined;
        if (refusal) {
          if (!ownedBefore) containerOwners.delete(autoContainerName);
          log('warn', refusal);
          return { status: 'error', output: { containerName: autoContainerName }, error: refusal };
        }
        try {
          if (existing) {
            log('info', `Pre-run cleanup: Removing existing container: ${autoContainerName}`);
            await new Promise<void>((cleanupResolve) => {
              const stopProc = spawn('docker', ['rm', '-f', autoContainerName]);
              stopProc.on('close', () => cleanupResolve());
              stopProc.on('error', () => cleanupResolve());
            });
            preRunCleanupContainerRemoved = true;
            notes.push(`Removed leftover container ${autoContainerName} from run ${existing.run ?? 'unknown'}`);
            // Small delay to ensure port is released
            await new Promise(r => setTimeout(r, 500));
            log('info', `Pre-run cleanup: Container removed successfully`);
          } else {
            log('debug', `Pre-run cleanup: No existing container found`);
          }
        } catch {
          // Ignore cleanup errors
        }
      }

      return new Promise((resolve) => {
        const dockerCmdArgs: string[] = ['run'];

        // Detach mode for long-running containers
        if (detach) {
          dockerCmdArgs.push('-d');
        }

        // Container name for identification (always set for cleanup tracking)
        dockerCmdArgs.push('--name', autoContainerName);
        // Ownership lives on the container, so other instances and later runs can tell a leftover from a live container.
        dockerCmdArgs.push(
          '--label', 'testcraft.managed=true',
          '--label', `testcraft.instance=${testcraftInstanceId()}`,
          '--label', `testcraft.run=${runLabel}`,
        );

        // Auto-remove container after run (not compatible with detach for chaining)
        const autoRemove = isTrue(removeAfterRun, true) && !detach;
        if (autoRemove) {
          dockerCmdArgs.push('--rm');
        }

        dockerCmdArgs.push('--pull', pullFlag);

        // Add environment variables
        const envVars = environment as Record<string, string>;
        for (const [key, value] of Object.entries(envVars)) {
          dockerCmdArgs.push('-e', `${key}=${value}`);
        }

        // Add volume mounts
        const volumeList = volumes as Array<{ hostPath: string; containerPath: string; readOnly?: boolean }>;
        for (const vol of volumeList) {
          const mount = vol.readOnly
            ? `${vol.hostPath}:${vol.containerPath}:ro`
            : `${vol.hostPath}:${vol.containerPath}`;
          dockerCmdArgs.push('-v', mount);
        }

        // Add port mappings - support multiple formats:
        // 1. Array: [{hostPort: 15432, containerPort: 5432}]
        // 2. Object: {"5432": "15432"} (containerPort: hostPort)
        // 3. String array: ["5432:15432"]
        if (Array.isArray(ports)) {
          for (const port of ports) {
            if (typeof port === 'string') {
              // Format: "5432:15432" or "5432"
              dockerCmdArgs.push('-p', port);
            } else if (typeof port === 'object' && port !== null) {
              // Format: {hostPort: 15432, containerPort: 5432}
              const p = port as { hostPort: number; containerPort: number };
              dockerCmdArgs.push('-p', `${p.hostPort}:${p.containerPort}`);
            }
          }
        } else if (typeof ports === 'object' && ports !== null) {
          // Format: {"5432": "15432"} (containerPort: hostPort mapping)
          for (const [containerPort, hostPort] of Object.entries(ports as Record<string, string | number>)) {
            dockerCmdArgs.push('-p', `${hostPort}:${containerPort}`);
          }
        }

        // Add network
        if (network) {
          dockerCmdArgs.push('--network', network as string);
        }

        // Add resource limits
        if (cpuLimit) {
          dockerCmdArgs.push('--cpus', cpuLimit as string);
        }
        if (memoryLimit) {
          dockerCmdArgs.push('--memory', memoryLimit as string);
        }

        // Add image
        dockerCmdArgs.push(fullImage);

        // Add command and args
        if (dockerCommand) {
          dockerCmdArgs.push(dockerCommand as string);
        }
        const argsList = dockerArgs as string[];
        dockerCmdArgs.push(...argsList);

        log('debug', `Docker command: docker ${dockerCmdArgs.join(' ')}`);

        const startTime = Date.now();
        const proc = spawn('docker', dockerCmdArgs);

        let stdout = '';
        let stderr = '';
        // On a timeout or a cancelled run, stop the container itself: killing only the
        // `docker run` client leaves a container whose main process ignores SIGTERM running.
        let stopReason: string | undefined;
        const stopContainer = (reason: string) => {
          if (stopReason) return;
          stopReason = reason;
          log('warn', `${reason}: stopping ${autoContainerName}`);
          const stopper = spawn('docker', ['stop', '-t', '10', autoContainerName]);
          // No container yet (still pulling the image): stop the client instead.
          stopper.on('close', (stopCode) => { if (stopCode !== 0) proc.kill('SIGKILL'); });
          stopper.on('error', () => proc.kill('SIGKILL'));
        };
        const runTimer = setTimeout(
          () => stopContainer(`Container timed out after ${dockerTimeout} ms`),
          Number(dockerTimeout) || 60000
        );
        const onAbort = () => stopContainer('Run cancelled');
        if (!detach) signal?.addEventListener('abort', onAbort, { once: true });

        proc.stdout.on('data', (data) => { stdout += data.toString(); });
        proc.stderr.on('data', (data) => { stderr += data.toString(); });

        proc.on('close', async (code) => {
          clearTimeout(runTimer);
          signal?.removeEventListener('abort', onAbort);
          const duration = Date.now() - startTime;

          // A failed start (for example exit 125 on a port conflict) leaves a "Created" container
          // when --rm is not used: remove it, so generated names do not pile up.
          let removedAfterFailure = false;
          // Only a container this step created: on a name conflict the container there belongs to someone else.
          const created = code !== 0 && !autoRemove ? await inspectContainer(autoContainerName) : undefined;
          if (created && created.managed && created.instance === testcraftInstanceId() && created.run === runLabel) {
            removedAfterFailure = await new Promise<boolean>((done) => {
              const rm = spawn('docker', ['rm', '-f', autoContainerName]);
              rm.on('close', (rmCode) => done(rmCode === 0));
              rm.on('error', () => done(false));
            });
            log('info', `${removedAfterFailure ? 'Removed' : 'Could not remove'} container ${autoContainerName} after exit code ${code}`);
          }
          if (code !== 0 && !autoRemove && containerOwners.get(autoContainerName) === owner) containerOwners.delete(autoContainerName);

          // In detach mode, stdout contains the container ID
          const containerId = detach ? stdout.trim() : undefined;
          log('info', `Docker container ${detach ? 'started' : 'exited'} with code ${code}`, {
            duration,
            containerId,
            containerName: autoContainerName,
          });

          // Extract port mappings for chaining (e.g., DB_HOST, DB_PORT)
          const portMappings: Record<string, number> = {};
          if (Array.isArray(ports)) {
            for (const port of ports) {
              if (typeof port === 'string') {
                const [hostPort, containerPort] = port.includes(':')
                  ? port.split(':').map(Number)
                  : [Number(port), Number(port)];
                portMappings[`port_${containerPort}`] = hostPort;
              } else if (typeof port === 'object' && port !== null) {
                const p = port as { hostPort: number; containerPort: number };
                portMappings[`port_${p.containerPort}`] = p.hostPort;
              }
            }
          } else if (typeof ports === 'object' && ports !== null) {
            for (const [containerPort, hostPort] of Object.entries(ports as Record<string, string | number>)) {
              portMappings[`port_${containerPort}`] = Number(hostPort);
            }
          }

          // Wait for the container to be ready if requested (databases always are).
          let notReady: string | undefined;
          if (code === 0 && detach && (isTrue(waitForHealthy) || isDatabase) && containerId) {
            log('info', `Waiting for container ${containerId.slice(0, 12)} to be ready...`);
            const healthTimeout = Number(healthCheckTimeout) || 60000;
            const startHealthWait = Date.now();
            const isPostgres = (imageName as string).toLowerCase().includes('postgres');
            const docker = (args: string[]) => new Promise<{ code: number | null; out: string }>((done) => {
              const check = spawn('docker', args);
              let out = '';
              check.stdout.on('data', (d) => { out += d.toString(); });
              check.stderr.on('data', (d) => { out += d.toString(); });
              check.on('close', (c) => done({ code: c, out: out.trim() }));
              check.on('error', () => done({ code: -1, out: '' }));
            });
            notReady = `Container did not become ready within ${healthTimeout} ms`;
            while (Date.now() - startHealthWait < healthTimeout) {
              if (signal?.aborted) {
                notReady = 'Run cancelled while waiting for the container';
                break;
              }
              const state = await docker(['inspect', '--format', '{{.State.Running}} {{.State.ExitCode}}', containerId]);
              const [running, exitCode] = state.out.split(' ');
              if (state.code !== 0 || running !== 'true') {
                notReady = `Container stopped before it became ready (exit code ${exitCode ?? 'unknown'})`;
                break;
              }
              if (isPostgres) {
                // Probe over TCP: the image's temporary init server listens only on the Unix
                // socket, so a socket probe reports ready before the real server starts.
                if ((await docker(['exec', containerId, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'])).code === 0) {
                  notReady = undefined;
                  break;
                }
              } else {
                const firstPort = Object.values(portMappings)[0];
                if (firstPort) {
                  const net = await import('net');
                  const connected = await new Promise<boolean>((connResolve) => {
                    const socket = new net.Socket();
                    socket.setTimeout(1000);
                    socket.on('connect', () => { socket.destroy(); connResolve(true); });
                    socket.on('error', () => connResolve(false));
                    socket.on('timeout', () => { socket.destroy(); connResolve(false); });
                    socket.connect(firstPort, 'localhost');
                  });
                  if (connected) {
                    notReady = undefined;
                    break;
                  }
                } else if (Date.now() - startHealthWait >= 2000) {
                  // No port to probe: ready once it has kept running for 2 s.
                  notReady = undefined;
                  break;
                }
              }
              await new Promise((r) => setTimeout(r, 1000));
            }
            if (notReady) {
              log('warn', `${containerId.slice(0, 12)}: ${notReady}`);
              // Keep the last log lines: they usually say why the container is not ready.
              const logs = await docker(['logs', '--tail', '20', containerId]);
              if (logs.out) stderr += `${stderr ? '\n' : ''}${logs.out}`;
            } else {
              log('info', `Container ${containerId.slice(0, 12)} is ready after ${Date.now() - startHealthWait}ms`);
            }
          }

          const failure = stopReason
            ? `${stopReason}; container stopped`
            : code !== 0
              ? `Docker exit code: ${code}${lastErrorLine(stderr) ? `: ${lastErrorLine(stderr)}` : ''}`
              : notReady;

          resolve({
            status: failure ? 'error' : 'success',
            output: {
              image: fullImage,
              exitCode: code,
              stdout,
              stderr,
              duration,
              containerId,
              containerName: autoContainerName,
              containerNameAutoGenerated: !containerName,
              detached: detach,
              removedAfterFailure: removedAfterFailure || undefined,
              host: 'localhost',  // For local Docker
              preRunCleanup: preRunCleanupPerformed ? {
                performed: true,
                containerRemoved: preRunCleanupContainerRemoved,
              } : undefined,
              // "Removed leftover container ..." lines: shown in the step output and as run warnings.
              notes: notes.length > 0 ? notes : undefined,
              warnings: notes.length > 0 ? notes : undefined,
              ...portMappings,    // e.g., port_5432: 15432
            },
            error: failure,
          });
        });

        proc.on('error', (err) => {
          log('error', `Docker error: ${err.message}`);
          resolve({
            status: 'error',
            output: null,
            error: `Docker execution failed: ${err.message}`,
          });
        });
      });
    }

    // =========================================================================
    // DOCKER STOP - CLEANUP CONTAINERS
    // =========================================================================
    case 'docker-stop': {
      const { containerId, containerName: stopContainerName, remove = true } = config;
      const target = (containerId || stopContainerName) as string;

      if (!target) {
        return {
          status: 'error',
          output: null,
          error: 'Either containerId or containerName is required',
        };
      }

      // The target may be an id or a name: resolve the container's name, then refuse a
      // container that another running plan started.
      const info = await inspectContainer(String(target));
      const targetName = info?.name || String(target);
      const usedBy = containerOwners.get(targetName);
      if (usedBy !== undefined && usedBy !== owner) {
        return {
          status: 'error',
          output: null,
          error: `Container "${targetName}" is in use by another running plan (${usedBy}); docker-stop only stops containers of its own run or containers no running plan started.`,
        };
      }
      // A running container of another TestCraft instance belongs to a run there. A container
      // without the TestCraft labels may still be stopped: stopping is an explicit step.
      if (info?.managed && info.instance !== testcraftInstanceId() && info.running) {
        return { status: 'error', output: null, error: otherInstanceMessage(info) };
      }

      log('info', `Docker stop: ${target}`);

      return new Promise((resolve) => {
        const stopProc = spawn('docker', ['stop', target]);
        let stdout = '';
        let stderr = '';

        stopProc.stdout.on('data', (data) => { stdout += data.toString(); });
        stopProc.stderr.on('data', (data) => { stderr += data.toString(); });

        stopProc.on('close', (code) => {
          if (code !== 0) {
            resolve({
              status: 'error',
              output: { stdout, stderr },
              error: `Failed to stop container: ${stderr}`,
            });
            return;
          }

          // Optionally remove the container
          if (isTrue(remove, true)) {
            const rmProc = spawn('docker', ['rm', target]);
            rmProc.on('close', (rmCode) => {
              // The container is gone: its name is free again.
              if (rmCode === 0 && usedBy !== undefined) containerOwners.delete(targetName);
              resolve({
                status: 'success',
                output: {
                  stopped: true,
                  removed: rmCode === 0,
                  target,
                },
              });
            });
          } else {
            resolve({
              status: 'success',
              output: {
                stopped: true,
                removed: false,
                target,
              },
            });
          }
        });

        stopProc.on('error', (err) => {
          resolve({
            status: 'error',
            output: null,
            error: `Docker stop failed: ${err.message}`,
          });
        });
      });
    }

    // =========================================================================
    // K8S DEPLOY - REAL IMPLEMENTATION
    // =========================================================================
    case 'k8s-pod': {
      const k8sConfig = config as Record<string, unknown>;
      const {
        namespace = 'default',
        deploymentType = 'pod',
        imageName,
        imageTag = 'latest',
        command: k8sCommand,
        args: k8sArgs = [],
        environment = {},
        cpuRequest = '100m',
        cpuLimit = '500m',
        memoryRequest = '128Mi',
        memoryLimit = '512Mi',
        labels = {},
        waitForReady = true,
        readyTimeout = 60000,
      } = config;

      const fullImage = `${imageName}:${imageTag}`;
      const podName = `test-${Date.now()}-${Math.random().toString(36).substring(7)}`;

      log('info', `K8s deploy: ${fullImage} to namespace ${namespace}`);

      try {
        // Build pod spec
        const envVars = environment as Record<string, string>;
        const envList = Object.entries(envVars).map(([name, value]) => ({ name, value }));

        const containerSpec: Record<string, unknown> = {
          name: 'main',
          image: fullImage,
          env: envList,
          resources: {
            requests: { cpu: cpuRequest, memory: memoryRequest },
            limits: { cpu: cpuLimit, memory: memoryLimit },
          },
        };

        if (k8sCommand) {
          // Handle both string and array command formats
          containerSpec.command = Array.isArray(k8sCommand) ? k8sCommand : [k8sCommand];
        }
        if (k8sArgs && (k8sArgs as string[]).length > 0) {
          containerSpec.args = Array.isArray(k8sArgs) ? k8sArgs : [k8sArgs];
        }

        const podSpec = {
          apiVersion: 'v1',
          kind: 'Pod',
          metadata: {
            name: podName,
            namespace: namespace as string,
            labels: {
              'app.kubernetes.io/managed-by': 'testcraft',
              'testcraft.io/test': 'true',
              ...(labels as Record<string, string>),
            },
          },
          spec: {
            restartPolicy: 'Never',
            containers: [containerSpec],
          },
        };

        log('debug', `Creating pod ${podName} in namespace ${namespace}`);

        if (signal?.aborted) return { status: 'error', output: null, error: 'Stopped: the step was cancelled' };
        // Create pod using k8s client
        const createdPod = await k8sClient.createPod(podSpec as any);
        const createdPodName = createdPod.metadata?.name || podName;

        log('info', `Pod ${createdPodName} created`);
        // A cancel or node timeout deletes the pod, so the waits below end and nothing keeps running (C-1).
        const onPodAbort = () => {
          k8sClient.deletePod(createdPodName, namespace as string).catch(() => { /* best effort */ });
        };
        if (signal?.aborted) onPodAbort();
        else signal?.addEventListener('abort', onPodAbort, { once: true });
        try {

        // For one-shot pods (with command), skip ready check and wait for completion
        // For long-running pods, wait for ready first
        const isOneShotPod = Boolean(k8sCommand);

        if (waitForReady && !isOneShotPod) {
          log('debug', `Waiting for pod ${createdPodName} to be ready`);
          const isReady = await k8sClient.waitForPodReady(
            createdPodName,
            namespace as string,
            readyTimeout as number
          );

          if (!isReady) {
            // Get pod logs for debugging
            let podLogs = '';
            try {
              podLogs = await k8sClient.getPodLogs(createdPodName, namespace as string, 50);
            } catch { /* ignore */ }

            // Clean up the failed pod
            try {
              await k8sClient.deletePod(createdPodName, namespace as string);
            } catch { /* ignore */ }

            return {
              status: 'error',
              output: { podName: createdPodName, logs: podLogs },
              error: 'Pod failed to become ready within timeout',
            };
          }
        }

        // Wait for pod completion
        const completion = await k8sClient.waitForPodCompletion(
          createdPodName,
          namespace as string,
          readyTimeout as number
        );

        // Get pod logs
        let podLogs = '';
        try {
          podLogs = await k8sClient.getPodLogs(createdPodName, namespace as string, 100);
        } catch { /* ignore */ }

        // Get final pod status
        const finalPod = await k8sClient.getPod(createdPodName, namespace as string);
        const exitCode = finalPod.status?.containerStatuses?.[0]?.state?.terminated?.exitCode ?? -1;

        // Clean up pod
        try {
          await k8sClient.deletePod(createdPodName, namespace as string);
          log('debug', `Pod ${createdPodName} cleaned up`);
        } catch (err) {
          log('warn', `Failed to clean up pod ${createdPodName}`);
        }

        return {
          status: completion.success ? 'success' : 'error',
          output: {
            podName: createdPodName,
            namespace,
            image: fullImage,
            phase: completion.phase,
            exitCode,
            logs: podLogs,
          },
          error: completion.success ? undefined : `Pod ended in ${completion.phase} state`,
        };
        } catch (err) {
          if (signal?.aborted) return { status: 'error', output: { podName: createdPodName }, error: 'Stopped: the pod was deleted (step cancelled)' };
          throw err;
        } finally {
          signal?.removeEventListener('abort', onPodAbort);
        }
      } catch (err) {
        log('error', `K8s deploy error: ${err instanceof Error ? err.message : 'Unknown error'}`);
        return {
          status: 'error',
          output: null,
          error: err instanceof Error ? err.message : 'K8s deployment failed',
        };
      }
    }

    // =========================================================================
    // SHELL COMMAND
    // =========================================================================
    case 'shell-command': {
      const { command, arguments: args, environmentVariables, workingDirectory, timeout: shellTimeout, checkReturnCode, expectedReturnCode } = config;

      if (typeof command !== 'string' || !command.trim()) {
        return { status: 'error', output: null, error: 'shell-command needs "command": the program to run, for example "sh"' };
      }
      const unset = (value: unknown) => value === undefined || value === null || String(value).trim() === '';
      const timeoutMs = unset(shellTimeout) ? 0 : Number(shellTimeout);
      if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
        return { status: 'error', output: null, error: `shell-command "timeout" must be a number of milliseconds (found "${String(shellTimeout)}")` };
      }
      const expectedCode = unset(expectedReturnCode) ? 0 : Number(expectedReturnCode);
      if (!Number.isInteger(expectedCode)) {
        return { status: 'error', output: null, error: `shell-command "expectedReturnCode" must be a whole number (found "${String(expectedReturnCode)}")` };
      }
      // JMeter OS Process Sampler: with checkReturnCode = false any exit code passes.
      const anyCode = !isTrue(checkReturnCode, true);
      // JMeter OS Process Sampler "Working directory": the process starts there. Empty = the API's directory.
      const cwd = workingDirectory === undefined || workingDirectory === null || String(workingDirectory).trim() === ''
        ? undefined
        : String(workingDirectory);
      if (cwd !== undefined && !(existsSync(cwd) && statSync(cwd).isDirectory())) {
        return { status: 'error', output: null, error: `Working directory not found: "${cwd}"` };
      }

      return new Promise((resolve) => {
        // Only PATH and HOME from the API server: never its secrets.
        const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...(environmentVariables as Record<string, string>) };
        const argsList = args as string[] || [];

        log('debug', `Shell command: ${command} ${argsList.join(' ')}`);

        // Never use shell: true — spawn with an args array is safe without it
        // shell: true would allow injection via metacharacters in arguments
        // No stdin, as in JMeter: a program that reads stdin gets end-of-file instead of waiting forever.
        // detached: the command leads its own process group, so a stop reaches its background children too.
        const proc = spawn(command as string, argsList, { env, shell: false, cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });

        let stdout = '';
        let stderr = '';
        // A timeout or a cancelled run stops the command's whole process group: SIGTERM, then SIGKILL 2 s later.
        let stopping = false;
        let killTimer: NodeJS.Timeout | undefined;
        const killGroup = (sig: NodeJS.Signals) => {
          if (proc.pid === undefined) return;
          try {
            process.kill(-proc.pid, sig);
          } catch {
            // ESRCH: the group is gone already.
          }
        };
        const stop = () => {
          if (stopping) return;
          stopping = true;
          killGroup('SIGTERM');
          killTimer = setTimeout(() => killGroup('SIGKILL'), 2000);
          killTimer.unref();
          // The command itself has exited and a background child holds the pipes: do not wait for it.
          if (proc.exitCode !== null || proc.signalCode !== null) {
            proc.stdout.destroy();
            proc.stderr.destroy();
          }
        };
        let timedOut = false;
        const timeoutTimer = timeoutMs > 0
          ? setTimeout(() => { timedOut = true; stop(); }, timeoutMs)
          : undefined;
        const onAbort = () => stop();
        signal?.addEventListener('abort', onAbort, { once: true });
        const cleanup = () => {
          clearTimeout(timeoutTimer);
          // When stopping, the SIGKILL timer stays: children that ignore SIGTERM still end.
          if (!stopping) clearTimeout(killTimer);
          signal?.removeEventListener('abort', onAbort);
        };

        proc.stdout.on('data', (data) => { stdout += data.toString(); });
        proc.stderr.on('data', (data) => { stderr += data.toString(); });
        // A stopped process's own children can keep the output pipes open; do not wait for them.
        proc.on('exit', () => {
          if (stopping) {
            proc.stdout.destroy();
            proc.stderr.destroy();
          }
        });

        proc.on('close', (code, killSignal) => {
          cleanup();
          log('debug', `Shell command exited with code: ${code}, stdout: ${stdout.substring(0, 100)}`);
          if (timedOut) {
            resolve({
              status: 'timeout',
              output: { stdout, stderr, exitCode: code, timedOut: true },
              error: `timed out after ${timeoutMs} ms`,
            });
            return;
          }
          const passed = killSignal === null && code !== null && (anyCode || code === expectedCode);
          resolve({
            status: passed ? 'success' : 'error',
            output: { stdout, stderr, exitCode: code },
            error: passed
              ? undefined
              : killSignal
                ? `Stopped by ${killSignal}`
                : `Exit code: ${code}${expectedCode !== 0 ? ` (expected ${expectedCode})` : ''}`,
          });
        });

        proc.on('error', (err) => {
          cleanup();
          resolve({
            status: 'error',
            output: null,
            // "command" is one program; a whole command line there gives a bare ENOENT.
            error: (err as NodeJS.ErrnoException).code === 'ENOENT' && /\s/.test(command)
              ? `Program not found: "${command}". Put only the program in "command" and the rest in "arguments", for example command = "sh", arguments = ["-c", "<your command line>"]`
              : err.message,
          });
        });
      });
    }

    case 'jdbc-request': {
      const { connectionRef, queryType, query, resultVariable } = config;
      log('debug', `JDBC request: ${queryType}, connectionRef: ${connectionRef}`);

      // Connection settings, first found wins: explicit config (the plan runner copies the
      // settings of the matching jdbc-connection-config here), then the config `url`, then the
      // <connectionRef>_* variables of a context-setup node, then the DB_* and port_5432
      // variables (docker-run chaining), then the defaults. Plain thread variables named
      // host, port, database, user or password are not read: they would silently redirect the query.
      const ctx = inputs as Record<string, unknown>;
      const ref = connectionRef === undefined || connectionRef === null ? '' : String(connectionRef).trim();
      const explicit = (key: string): unknown => {
        const value = config[key];
        if (value === undefined || value === null || value === '') return undefined;
        if (typeof value === 'string' && /^\$\{[^}]*\}$/.test(value)) return undefined; // an unset ${var}
        return value;
      };
      const urlValue = explicit('url') ?? explicit('databaseUrl');
      let fromUrl: JdbcUrlParts = {};
      if (urlValue !== undefined) {
        try {
          fromUrl = parseJdbcUrl(String(urlValue));
        } catch (err) {
          return { status: 'error', output: null, error: err instanceof Error ? err.message : String(err) };
        }
      }
      const fromRef = (key: string): unknown => (ref ? ctx[`${ref}_${key}`] : undefined);
      if (ref && explicit('host') === undefined && fromUrl.host === undefined && fromRef('host') === undefined) {
        return {
          status: 'error',
          output: null,
          error: `No JDBC connection named "${ref}": add a jdbc-connection-config with name "${ref}" in scope, or a context-setup connection with that name`,
        };
      }
      const pick = (key: keyof JdbcUrlParts, fallback: unknown): unknown =>
        explicit(key) ?? fromUrl[key] ?? fromRef(key) ?? fallback;

      const host = String(pick('host', ctx.DB_HOST ?? 'localhost'));
      const port = portOf(pick('port', ctx.DB_PORT ?? ctx.port_5432 ?? 5432));
      const database = String(pick('database', ctx.DB_NAME ?? 'postgres'));
      // No built-in credentials (B-1): the user must be set; an unset password means none.
      const user = explicit('user') ?? explicit('username') ?? fromUrl.user ?? fromRef('user') ?? fromRef('username') ?? ctx.DB_USER;
      const password = pick('password', ctx.DB_PASSWORD);
      if (user === undefined || user === null || String(user).trim() === '') {
        return { status: 'error', output: null, error: 'jdbc-request needs "username" (in the request, the jdbc-connection-config or the JDBC URL)' };
      }
      if (port === undefined) return { status: 'error', output: null, error: `port "${String(pick('port', ''))}" is not a valid port` };

      // queryType (B-4): plain and prepared statements run; session statements cannot, since
      // each jdbc-request runs on its own connection with autocommit.
      const typeText = queryType === undefined || queryType === null ? '' : String(queryType).trim();
      const kind = jdbcQueryKind(typeText);
      if (kind === 'unsupported') {
        return { status: 'error', output: null, error: `queryType "${typeText}" is not supported; use Select Statement, Update Statement, Prepared Select Statement or Prepared Update Statement` };
      }
      if (query === undefined || query === null) return { status: 'error', output: null, error: 'jdbc-request needs "query"' };
      const parameters = jdbcParameters(config.parameters);
      const prepared = kind === 'prepared' || (kind === 'plain' && typeText === '' && parameters.length > 0);
      const text = prepared ? jdbcPlaceholders(String(query)) : String(query);

      log('info', `JDBC connecting to ${host}:${port}/${database} as ${String(user)}`);
      const sslmode = explicit('sslmode') ?? (urlValue !== undefined ? jdbcUrlSslMode(String(urlValue)) : undefined);
      const clientConfig = await dbClientConfig(
        { host, port, database, user: String(user), password, sslmode, sslRootCert: explicit('sslRootCert'), queryTimeout: config.queryTimeout },
        options
      );
      if ('error' in clientConfig) return { status: 'error', output: null, error: clientConfig.error };

      try {
        const results = await runDbQuery(clientConfig.config, text, prepared ? parameters : undefined, signal);
        const out = dbOutput(results);
        if ('error' in out) return { status: 'error', output: { connectionRef, queryType }, error: out.error };
        const result = out.main;
        log('info', `JDBC query executed, rowCount: ${result.rowCount}`);

        const values: Record<string, unknown> = {};
        if (resultVariable) values[String(resultVariable)] = result.rows;
        // JMeter "Variable names": comma-separated, one per column in order; a blank name skips
        // the column. Sets name_1..name_N (one per row) and name_# = N, and removes the
        // name_(N+1).. values left by an earlier, larger result. Only a query that returns
        // a result set sets them. Columns are taken by position, so repeated names work.
        if (config.variableNames && result.columns.length > 0) {
          const names = String(config.variableNames).split(',').map((n) => n.trim());
          result.columns.forEach((columnName, column) => {
            const name = names[column];
            if (!name) return;
            result.rows.forEach((row, index) => {
              values[`${name}_${index + 1}`] = jdbcValue(row[columnName]);
            });
          });
          for (const name of new Set(names.filter(Boolean))) {
            const previous = Number(ctx[`${name}_#`]) || 0;
            for (let i = result.rows.length + 1; i <= previous; i++) values[`${name}_${i}`] = undefined;
            values[`${name}_#`] = String(result.rows.length);
          }
        }

        const warnings = clientConfig.warning ? [clientConfig.warning] : [];
        return {
          status: 'success',
          output: {
            connectionRef,
            queryType,
            ...out.output,
            ...(warnings.length > 0 ? { warnings } : {}),
          },
          extractedValues: Object.keys(values).length > 0 ? values : undefined,
        };
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : 'JDBC query failed';
        log('error', `JDBC error: ${errorMsg}`);
        log('error', `JDBC connection details - host: ${host}, port: ${port}, database: ${database}, user: ${String(user)}`);
        return {
          status: 'error',
          output: null,
          error: errorMsg,
        };
      }
    }

    case 'tcp-sampler': {
      const { server, port, timeout, requestData, closeConnection } = config;
      // Without a host, socket.connect would quietly use localhost.
      if (typeof server !== 'string' || !server.trim()) {
        return {
          status: 'error',
          output: null,
          error: config.serverName !== undefined
            ? 'tcp-sampler needs "server" (found "serverName"); rename it to "server"'
            : 'tcp-sampler needs "server": the host name or IP address to connect to',
        };
      }
      log('debug', `TCP sampler: ${server}:${port}`);
      return tcpExchange(config, options);
    }

    case 'websocket-request': {
      const { serverUrl, message, responsePattern, closeConnection } = config;
      log('debug', `WebSocket request: ${serverUrl}`);

      // Attempt real WebSocket connection
      try {
        const WebSocket = (await import('ws')).default;
        if (signal?.aborted) return { status: 'error', output: null, error: 'Stopped: the request was cancelled' };
        const ws = new WebSocket(serverUrl as string);
        // responseTimeout (default 10000 ms) limits the wait for a reply.
        const wsTimeoutMs = Number(config.responseTimeout) || 10000;

        return new Promise((resolve) => {
          let responseData = '';
          let opened = false;
          let done = false;
          const matches = () =>
            responsePattern ? safeRegexTest(responsePattern as string, responseData) : true;
          // The step signal (cancel or node timeout) drops the connection at once (C-1).
          const onAbort = () => {
            if (done) return;
            done = true;
            clearTimeout(timeout);
            ws.terminate();
            resolve({ status: 'error', output: null, error: 'Stopped: the request was cancelled' });
          };
          signal?.addEventListener('abort', onAbort, { once: true });
          // Finish once: on the first reply that matches, when the server closes, or after responseTimeout.
          const finish = (reason: 'reply' | 'close' | 'timeout') => {
            if (done) return;
            done = true;
            clearTimeout(timeout);
            signal?.removeEventListener('abort', onAbort);
            if (reason === 'timeout') ws.terminate();
            else if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close();
            const patternMatch = matches();
            let error: string | undefined;
            if (!opened) {
              error = 'WebSocket connection timed out';
            } else if (!patternMatch) {
              error = responseData
                ? `Response pattern ${String(responsePattern)} not matched in: ${responseData.slice(0, 200)}`
                : reason === 'timeout'
                  ? `No reply received within ${wsTimeoutMs} ms`
                  : 'Server closed the connection without a reply';
            }
            resolve({
              status: error ? (opened ? 'error' : 'timeout') : 'success',
              output: { serverUrl, messageSent: message, response: responseData, patternMatch },
              error,
            });
          };
          const timeout = setTimeout(() => finish('timeout'), wsTimeoutMs);

          ws.on('open', () => {
            opened = true;
            if (message) {
              ws.send(message as string);
            } else if (!responsePattern) {
              finish('reply');
            }
          });

          ws.on('message', (data) => {
            responseData += data.toString();
            if (isTrue(closeConnection) || matches()) finish('reply');
          });

          ws.on('close', () => finish('close'));

          ws.on('error', (err) => {
            if (done) return;
            done = true;
            clearTimeout(timeout);
            signal?.removeEventListener('abort', onAbort);
            ws.terminate();
            resolve({
              status: 'error',
              output: null,
              error: err.message,
            });
          });
        });
      } catch (err) {
        return {
          status: 'error',
          output: null,
          error: err instanceof Error ? err.message : 'WebSocket connection failed',
        };
      }
    }
    // =========================================================================
    // CONTEXT SETUP - Configure database connections and context variables
    // =========================================================================
    case 'context-setup': {
      const { connections = [], variables = [] } = config;

      log('info', `Context Setup: ${(connections as unknown[]).length} connections, ${(variables as unknown[]).length} variables`);

      // Build extracted values from configured connections and variables
      const extractedValues: Record<string, unknown> = {};

      // Process database connections
      interface ConnectionConfig {
        name: string;
        type: string;
        host: string;
        port: number;
        database: string;
        username: string;
        password: string;
        options?: Record<string, string>;
      }

      for (const conn of connections as ConnectionConfig[]) {
        const { name, type, host, port, database, username, password, options = {} } = conn;

        // Build JDBC URL based on database type
        let jdbcUrl = '';
        let driverClass = '';

        switch (type) {
          case 'postgresql':
            jdbcUrl = `jdbc:postgresql://${host}:${port || 5432}/${database}`;
            driverClass = 'org.postgresql.Driver';
            break;
          case 'mysql':
            jdbcUrl = `jdbc:mysql://${host}:${port || 3306}/${database}`;
            driverClass = 'com.mysql.cj.jdbc.Driver';
            break;
          case 'mongodb':
            jdbcUrl = `mongodb://${host}:${port || 27017}/${database}`;
            driverClass = 'mongodb';
            break;
          case 'redis':
            jdbcUrl = `redis://${host}:${port || 6379}`;
            driverClass = 'redis';
            break;
          case 'yugabyte':
            jdbcUrl = `jdbc:yugabytedb://${host}:${port || 5433}/${database}`;
            driverClass = 'com.yugabyte.Driver';
            break;
          default:
            jdbcUrl = `jdbc:${type}://${host}:${port}/${database}`;
        }

        // Add options to JDBC URL if present
        if (Object.keys(options).length > 0) {
          const optionStr = Object.entries(options)
            .map(([k, v]) => `${k}=${v}`)
            .join('&');
          jdbcUrl += (jdbcUrl.includes('?') ? '&' : '?') + optionStr;
        }

        // Store connection info as context variables
        extractedValues[`${name}_url`] = jdbcUrl;
        extractedValues[`${name}_host`] = host;
        extractedValues[`${name}_port`] = port;
        extractedValues[`${name}_database`] = database;
        extractedValues[`${name}_username`] = username;
        extractedValues[`${name}_password`] = password;
        extractedValues[`${name}_driver`] = driverClass;

        log('info', `Connection "${name}" configured: ${type}://${host}:${port}/${database}`);
        log('debug', `Connection "${name}" variables: ${name}_url, ${name}_host, ${name}_port, ${name}_database, ${name}_username, ${name}_password`);
      }

      // Process context variables
      interface VariableConfig {
        name: string;
        value: string;
      }

      for (const variable of variables as VariableConfig[]) {
        const { name, value } = variable;
        extractedValues[name] = value;
        log('debug', `Variable "${name}" set to "${value}"`);
      }

      return {
        status: 'success',
        output: {
          connections: (connections as ConnectionConfig[]).map(c => ({
            name: c.name,
            type: c.type,
            host: c.host,
            port: c.port,
            database: c.database,
          })),
          variables: (variables as VariableConfig[]).map(v => ({ name: v.name, value: v.value })),
          message: `Context configured: ${(connections as unknown[]).length} connections, ${(variables as unknown[]).length} variables`,
        },
        extractedValues,
      };
    }

    // =========================================================================
    // TIMERS (delays in milliseconds, as in JMeter)
    // =========================================================================
    case 'constant-timer': {
      const delay = Number(config.delay) || 0;
      await sleep(delay);
      return { status: 'success', output: { delay } };
    }

    case 'uniform-random-timer': {
      const delay = Math.round((Number(config.delay) || 0) + Math.random() * (Number(config.range) || 0));
      await sleep(delay);
      return { status: 'success', output: { delay } };
    }

    case 'gaussian-random-timer': {
      const u1 = Math.random() || Number.EPSILON;
      const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * Math.random());
      const delay = gaussianTimerDelay(Number(config.delay) || 0, Number(config.deviation) || 0, z);
      await sleep(delay);
      return { status: 'success', output: { delay } };
    }

    case 'poisson-random-timer': {
      // JMeter: constant offset + a Poisson-distributed value with mean `lambda` ms.
      const lambda = Math.max(0, Number(config.lambda) || 0);
      let k = 0;
      if (lambda > 0) {
        // Normal approximation for large means keeps this O(1).
        if (lambda > 500) {
          const u1 = Math.random() || Number.EPSILON;
          const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * Math.random());
          k = Math.max(0, Math.round(lambda + z * Math.sqrt(lambda)));
        } else {
          const limit = Math.exp(-lambda);
          let p = 1;
          do {
            k++;
            p *= Math.random();
          } while (p > limit);
          k -= 1;
        }
      }
      const delay = (Number(config.delay) || 0) + k;
      await sleep(delay);
      return { status: 'success', output: { delay } };
    }

    // =========================================================================
    // ASSERTIONS (read inputs.response)
    // =========================================================================
    case 'response-assertion': {
      const response = responseOf(inputs);
      if (!response) return noResponse(nodeType);
      const patterns = ((config.patterns ?? config.testStrings ?? []) as unknown[]).map(String);
      // Values are read trimmed and case-insensitively; an unknown value fails the step.
      const testType = String(config.testType ?? 'contains').trim().toLowerCase();
      const fieldText = String(config.testField ?? 'response-data').trim().toLowerCase();
      const testField = RESPONSE_TEST_FIELD_ALIASES[fieldText] ?? fieldText;
      if (!RESPONSE_TEST_FIELDS.includes(testField)) {
        return {
          status: 'error',
          output: { testField, testType },
          error: `Unknown testField "${String(config.testField)}"; use one of: ${RESPONSE_TEST_FIELDS.join(', ')}`,
        };
      }
      if (!RESPONSE_TEST_TYPES.includes(testType)) {
        return {
          status: 'error',
          output: { testField, testType },
          error: `Unknown testType "${String(config.testType)}"; use one of: ${RESPONSE_TEST_TYPES.join(', ')} (negation = true inverts)`,
        };
      }
      const headerLines = (headers: Record<string, string> | undefined) =>
        Object.entries(headers ?? {}).map(([name, value]) => `${name}: ${value}`).join('\n');
      let testValue: string;
      switch (testField) {
        case 'response-code': testValue = String(response.statusCode ?? ''); break;
        case 'response-message': testValue = response.statusText ?? ''; break;
        case 'response-headers': testValue = headerLines(response.headers); break;
        case 'request-headers': testValue = headerLines(response.requestHeaders); break;
        case 'request-data': testValue = response.requestBody ?? ''; break;
        case 'url': testValue = response.url ?? ''; break;
        default: testValue = response.body;
      }
      if (testType !== 'equals' && testType !== 'substring') {
        // JMeter fails the assertion on a bad pattern ("Bad test configuration"), even with NOT.
        for (const pattern of patterns) {
          try {
            safeRegex(testType === 'matches' ? `^(?:${pattern})$` : pattern);
          } catch (err) {
            return {
              status: 'error',
              output: { testField, testType },
              error: `Invalid regular expression "${pattern}": ${err instanceof Error ? err.message : err}`,
            };
          }
        }
      }
      const check = (pattern: string): boolean => {
        switch (testType) {
          case 'equals': return testValue === pattern;
          case 'substring': return testValue.includes(pattern);
          case 'matches': return safeRegexTest(`^(?:${pattern})$`, testValue);
          default: return safeRegexTest(pattern, testValue); // contains = regex find
        }
      };
      const negation = isTrue(config.negation);
      const results = patterns.map((pattern) => ({ pattern, matched: check(pattern) !== negation }));
      const passed = patterns.length === 0
        ? false
        : isTrue(config.matchAny) ? results.some((r) => r.matched) : results.every((r) => r.matched);
      const failedPattern = results.find((r) => !r.matched)?.pattern ?? patterns[0];
      const detail = patterns.length === 0
        ? 'Response assertion has no patterns'
        : `${testField} ${negation ? 'should not' : 'should'} ${testType} "${failedPattern}" (actual: "${testValue.slice(0, 120)}")`;
      // JMeter custom failure message: replaces the generated text; the detail stays in the output.
      const customMessage = typeof config.customMessage === 'string' && config.customMessage.trim() ? config.customMessage : undefined;
      return {
        status: passed ? 'success' : 'error',
        output: { testField, testType, results, actual: testValue.slice(0, 500), ...(!passed && customMessage ? { detail } : {}) },
        error: passed ? undefined : customMessage ?? detail,
      };
    }

    case 'json-assertion': {
      const response = responseOf(inputs);
      if (!response) return noResponse(nodeType);
      const jsonPath = String(config.jsonPath ?? '$');
      let values: unknown[];
      try {
        values = jsonPathValues(response.body, jsonPath);
      } catch (err) {
        if (err instanceof InvalidJsonPathError) return { status: 'error', output: { jsonPath }, error: err.message };
        return { status: 'error', output: null, error: `Response is not JSON: ${err instanceof Error ? err.message : err}` };
      }
      let passed: boolean;
      let message: string;
      const actual = values.length === 1 ? values[0] : values;
      if (values.length === 0) {
        passed = false;
        message = `No value at ${jsonPath}`;
      } else if (config.expectNull) {
        passed = actual === null;
        message = `${jsonPath} should be null (actual: ${stringify(actual)})`;
      } else if (config.expectedValue !== undefined && config.expectedValue !== '') {
        const expected = String(config.expectedValue);
        passed = config.isRegex
          ? safeRegexTest(`^(?:${expected})$`, stringify(actual))
          : stringify(actual) === expected;
        message = `${jsonPath} = ${stringify(actual).slice(0, 120)}, expected ${config.isRegex ? 'match ' : ''}${expected}`;
      } else {
        passed = true;
        message = `${jsonPath} exists`;
      }
      if (config.invert) {
        passed = !passed;
        message = `inverted: ${message}`;
      }
      return {
        status: passed ? 'success' : 'error',
        output: { jsonPath, actual },
        error: passed ? undefined : message,
      };
    }

    case 'json-schema-assertion': {
      const response = responseOf(inputs);
      if (!response) return noResponse(nodeType);
      try {
        const schema = typeof config.schema === 'string' ? JSON.parse(config.schema) : config.schema;
        const validate = ajv.compile(schema as object);
        const valid = validate(JSON.parse(response.body));
        const errors = (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? ''}`.trim());
        return {
          status: valid ? 'success' : 'error',
          output: { valid, errors },
          error: valid ? undefined : `Schema validation failed: ${errors.join('; ')}`,
        };
      } catch (err) {
        return { status: 'error', output: null, error: `Schema check failed: ${err instanceof Error ? err.message : err}` };
      }
    }

    case 'duration-assertion': {
      const response = responseOf(inputs);
      if (!response) return noResponse(nodeType);
      const max = Number(config.maxDuration) || 0;
      const actual = response.duration ?? 0;
      const passed = actual <= max;
      return {
        status: passed ? 'success' : 'error',
        output: { maxDuration: max, actual },
        error: passed ? undefined : `Took ${actual} ms, limit ${max} ms`,
      };
    }

    case 'size-assertion': {
      const response = responseOf(inputs);
      if (!response) return noResponse(nodeType);
      const comparison = String(config.comparisonType ?? config.comparison ?? 'equals');
      const expected = Number(config.size) || 0;
      // JMeter checks the bytes received, not the decoded text.
      const actual = typeof response.bodySize === 'number' ? response.bodySize : encodedSize(response.body, response.headers);
      const ops: Record<string, (a: number, b: number) => boolean> = {
        equals: (a, b) => a === b,
        'not-equals': (a, b) => a !== b,
        'greater-than': (a, b) => a > b,
        'less-than': (a, b) => a < b,
        'greater-than-or-equal': (a, b) => a >= b,
        'less-than-or-equal': (a, b) => a <= b,
      };
      const op = ops[comparison];
      if (!op) return { status: 'error', output: null, error: `Unknown size comparison "${comparison}"` };
      const passed = op(actual, expected);
      return {
        status: passed ? 'success' : 'error',
        output: { comparison, expected, actual },
        error: passed ? undefined : `Size ${actual} bytes is not ${comparison} ${expected}`,
      };
    }

    case 'xpath-assertion': {
      const response = responseOf(inputs);
      if (!response) return noResponse(nodeType);
      try {
        const { doc, errors } = parseXml(response.body);
        if (!doc) return { status: 'error', output: null, error: `Response is not well-formed XML: ${errors[0]}` };
        const result = xpath.select(String(config.xpath ?? '/'), doc as never);
        let found = Array.isArray(result) ? result.length > 0 : Boolean(result);
        if (config.negate) found = !found;
        return {
          status: found ? 'success' : 'error',
          output: { xpath: config.xpath, found },
          error: found ? undefined : `XPath ${config.xpath} ${config.negate ? 'matched' : 'did not match'}`,
        };
      } catch (err) {
        return { status: 'error', output: null, error: `XPath error: ${err instanceof Error ? err.message : err}` };
      }
    }

    case 'xml-assertion': {
      const response = responseOf(inputs);
      if (!response) return noResponse(nodeType);
      const { doc, errors } = parseXml(response.body);
      const wellFormed = doc !== null && Boolean(doc.documentElement);
      return {
        status: wellFormed ? 'success' : 'error',
        output: { wellFormed, errors },
        error: wellFormed ? undefined : `Response is not well-formed XML: ${errors[0] ?? 'no root element'}`,
      };
    }

    case 'md5hex-assertion': {
      const response = responseOf(inputs);
      if (!response) return noResponse(nodeType);
      const actual = createHash('md5').update(response.body).digest('hex');
      const expected = String(config.md5hex ?? '').toLowerCase();
      const passed = actual === expected;
      return {
        status: passed ? 'success' : 'error',
        output: { expected, actual },
        error: passed ? undefined : `MD5 ${actual} != ${expected}`,
      };
    }

    case 'jsr223-assertion': {
      if (!isJavaScript(config.language)) return scriptLanguageError(nodeType, config.language);
      const failure = { failed: false, message: '' };
      const AssertionResult = {
        setFailure: (value: boolean) => { failure.failed = Boolean(value); },
        setFailureMessage: (message: string) => { failure.message = String(message); },
      };
      try {
        const { result, changed } = runScript(String(config.script ?? ''), inputs, log, { AssertionResult });
        const passed = !failure.failed && result !== false;
        return {
          status: passed ? 'success' : 'error',
          output: { result },
          error: passed ? undefined : failure.message || 'Assertion script failed',
          extractedValues: changed,
        };
      } catch (err) {
        return { status: 'error', output: null, error: `Script error: ${err instanceof Error ? err.message : err}` };
      }
    }

    // =========================================================================
    // EXTRACTORS (read inputs.response, return extractedValues)
    // =========================================================================
    case 'json-extractor': {
      const response = responseOf(inputs);
      if (!response) return noResponse(nodeType);
      // JMeter JSONPostProcessor: per-reference match numbers ("1;-1") and defaults;
      // computeConcatenation adds name_ALL (values joined with ",") for match number -1.
      const matchList = typeof config.matchNumber === 'string' && config.matchNumber.includes(';')
        ? config.matchNumber.split(';').map((s) => s.trim())
        : undefined;
      const matchFor = (index: number): unknown => (matchList ? matchList[index] : config.matchNumber);
      const extra = (config.extra as Array<Record<string, unknown>> | undefined) ?? [];
      const specs: Array<Record<string, unknown>> = [
        { variableName: config.variableName, jsonPath: config.jsonPath, defaultValue: config.defaultValue, matchNumber: matchFor(0) },
        ...extra.map((spec, i) => ({ ...spec, matchNumber: spec.matchNumber ?? matchFor(i + 1) })),
      ];
      const concat = isTrue(config.computeConcatenation) || isTrue(config.computeConcat);
      const values: Record<string, unknown> = {};
      const pathErrors: string[] = [];
      for (const spec of specs) {
        const name = String(spec.variableName ?? '');
        if (!name) continue;
        const defaultValue = spec.defaultValue ?? '';
        const n = parseMatchNumber(spec.matchNumber);
        // JMeter clears name_matchNr and name_1, name_2, ... before each extraction.
        values[`${name}_matchNr`] = undefined;
        for (let i = 1; inputs[`${name}_${i}`] !== undefined; i++) values[`${name}_${i}`] = undefined;
        let matches: string[];
        try {
          matches = jsonPathValues(response.body, String(spec.jsonPath ?? '$')).map(stringify);
        } catch (err) {
          // An invalid path sets the default and fails the step, like an invalid regex in the regex extractor.
          if (err instanceof InvalidJsonPathError) pathErrors.push(err.message);
          values[name] = defaultValue;
          continue;
        }
        if (matches.length === 0) {
          values[name] = defaultValue;
          values[`${name}_matchNr`] = '0';
          if (n < 0 && concat) values[`${name}_ALL`] = '';
        } else if (n < 0) {
          matches.forEach((match, index) => {
            values[`${name}_${index + 1}`] = match;
          });
          values[`${name}_matchNr`] = String(matches.length);
          if (concat) values[`${name}_ALL`] = matches.join(',');
        } else if (matches.length === 1) {
          // JSONPostProcessor.handleSingleResult: one value is stored whatever the match number.
          values[name] = matches[0];
          if (n !== 0) values[`${name}_matchNr`] = '1';
        } else {
          Object.assign(values, pickMatches(name, matches, n, defaultValue));
          // JSONPostProcessor sets name_matchNr for every match number except 0 (random).
          if (n !== 0) values[`${name}_matchNr`] = String(matches.length);
        }
      }
      if (pathErrors.length > 0) {
        return { status: 'error', output: values, extractedValues: values, error: pathErrors.join('; ') };
      }
      return extracted(values);
    }

    case 'regex-extractor': {
      const response = responseOf(inputs);
      if (!response) return noResponse(nodeType);
      const name = String(config.variableName ?? '');
      const source = config.useField === 'true' || config.useField === 'headers'
        ? Object.entries(response.headers ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n')
        : config.useField === 'code' ? String(response.statusCode ?? '') : response.body;
      const template = String(config.template ?? '$1$');
      const pattern = String(config.regularExpression ?? '');
      let regex: RegExp;
      try {
        regex = safeRegex(pattern, 'g');
      } catch (err) {
        // JMeter logs a bad pattern and keeps the default value; this fails only this extractor's step.
        const values = pickMatches(name, [], config.matchNumber, config.defaultValue ?? '', inputs);
        return {
          status: 'error',
          output: values,
          extractedValues: values,
          error: `Invalid regular expression "${pattern}": ${err instanceof Error ? err.message : err}`,
        };
      }
      const found: RegExpMatchArray[] = [];
      for (const match of source.matchAll(regex)) {
        found.push(match);
        if (found.length >= 1000) break;
      }
      const matches = found.map((match) => template.replace(/\$(\d+)\$/g, (_, group) => match[Number(group)] ?? ''));
      const defaultValue = config.defaultValue ?? '';
      const n = parseMatchNumber(config.matchNumber);
      // JMeter RegexExtractor also stores the groups of the chosen match: name_g0 (whole match),
      // name_g1.., and name_g = number of groups. With -1 each match gets name_N_g0.., name_N_g.
      // Group variables left from an earlier match with more groups are removed.
      if (n >= 0) {
        const index = found.length === 0 ? -1 : n === 0 ? Math.floor(Math.random() * found.length) : n - 1;
        const values: Record<string, unknown> = {};
        if (index >= 0 && index < found.length) {
          values[name] = matches[index];
          saveRegexGroups(values, name, found[index], inputs);
        } else {
          values[name] = defaultValue;
          removeRegexGroups(values, name, inputs);
        }
        return extracted(values);
      }
      const values = pickMatches(name, matches, n, defaultValue, inputs);
      removeRegexGroups(values, name, inputs);
      found.forEach((match, i) => saveRegexGroups(values, `${name}_${i + 1}`, match, inputs));
      const previous = Number(inputs[`${name}_matchNr`]) || 0;
      for (let i = found.length + 1; i <= previous; i++) removeRegexGroups(values, `${name}_${i}`, inputs);
      return extracted(values);
    }

    case 'boundary-extractor': {
      const response = responseOf(inputs);
      if (!response) return noResponse(nodeType);
      const left = String(config.leftBoundary ?? '');
      const right = String(config.rightBoundary ?? '');
      const matches: string[] = [];
      let from = 0;
      while (matches.length < 1000) {
        const start = response.body.indexOf(left, from);
        if (start === -1) break;
        const valueStart = start + left.length;
        const end = right ? response.body.indexOf(right, valueStart) : response.body.length;
        if (end === -1) break;
        matches.push(response.body.slice(valueStart, end));
        from = end + Math.max(right.length, 1);
      }
      return extracted(pickMatches(String(config.variableName ?? ''), matches, config.matchNumber, config.defaultValue ?? '', inputs));
    }

    case 'css-extractor': {
      const response = responseOf(inputs);
      if (!response) return noResponse(nodeType);
      const selector = String(config.cssSelector ?? config.selector ?? '');
      const attribute = config.attribute ? String(config.attribute) : '';
      try {
        const $ = cheerio.load(response.body);
        const matches = $(selector).toArray().map((el) => (attribute ? $(el).attr(attribute) ?? '' : $(el).text()));
        return extracted(pickMatches(String(config.variableName ?? ''), matches, config.matchNumber, config.defaultValue ?? '', inputs));
      } catch (err) {
        return { status: 'error', output: null, error: `CSS selector error: ${err instanceof Error ? err.message : err}` };
      }
    }

    case 'xpath-extractor': {
      const response = responseOf(inputs);
      if (!response) return noResponse(nodeType);
      try {
        const matches = xpathSelect(response.body, String(config.xpathQuery ?? ''));
        return extracted(pickMatches(String(config.variableName ?? ''), matches, config.matchNumber, config.defaultValue ?? '', inputs));
      } catch (err) {
        return { status: 'error', output: null, error: `XPath error: ${err instanceof Error ? err.message : err}` };
      }
    }

    // =========================================================================
    // SCRIPTS (JavaScript in node:vm)
    // =========================================================================
    case 'script-sampler':
    case 'jsr223-preprocessor':
    case 'jsr223-postprocessor': {
      if (!isJavaScript(config.language)) return scriptLanguageError(nodeType, config.language);
      try {
        const { result, changed } = runScript(String(config.script ?? ''), inputs, log);
        return { status: 'success', output: result === undefined ? null : result, extractedValues: changed };
      } catch (err) {
        return { status: 'error', output: null, error: `Script error: ${err instanceof Error ? err.message : err}` };
      }
    }


    default: {
      const planOnly = (Object.values(PLAN_ONLY_NODE_TYPES) as ReadonlyArray<readonly string[]>).some((types) => types.includes(nodeType));
      if (planOnly) {
        return {
          status: 'error',
          output: null,
          error: `${nodeType} runs only inside a plan: run the plan to use it`,
        };
      }
      return { status: 'error', output: null, error: `Node type "${nodeType}" is not supported by TestCraft` };
    }
  }
}

/** Evaluate an If/While controller condition against the variables. */
export function evaluateControllerCondition(condition: unknown, vars: Record<string, unknown>): boolean {
  return evaluateCondition(condition, vars);
}
