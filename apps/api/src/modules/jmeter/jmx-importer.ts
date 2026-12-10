/**
 * JMeter (.jmx) importer
 *
 * Converts an Apache JMeter test plan into a TestCraft plan definition
 * (the `testcraft.plan` object that the HOCON parser produces and the plan
 * runner executes). Elements without a TestCraft equivalent are dropped and
 * reported in `warnings`, never silently ignored.
 *
 * JMX layout: every element is followed by a <hashTree> that holds its
 * children, so a <hashTree> is a list of (element, hashTree) pairs.
 */

import { XMLParser } from 'fast-xml-parser';
import { MAX_NESTING_DEPTH, checkNestingDepth } from '../hocon/hocon-syntax.js';

export interface ImportedNode {
  name: string;
  type: string;
  enabled?: boolean;
  description?: string;
  config?: Record<string, unknown>;
  children?: ImportedNode[];
}

export interface ImportedPlan {
  name: string;
  description?: string;
  version: string;
  tags: string[];
  variables?: Record<string, { type: 'string'; default: string }>;
  nodes: ImportedNode[];
}

export interface JmxImportResult {
  plan: ImportedPlan;
  warnings: string[];
  stats: {
    elements: number;
    imported: number;
    skipped: number;
    byType: Record<string, number>;
  };
}

/** A parsed XML element in fast-xml-parser's preserveOrder form. */
type XmlNode = Record<string, unknown> & { ':@'?: Record<string, string> };

interface JmxElement {
  tag: string;
  attrs: Record<string, string>;
  props: Map<string, unknown>;
  /** Property tags that could not be read (unknown tag, or no name): their values fall back to defaults. */
  unreadable: string[];
}

/**
 * Simple property tags. JMeter usually writes the name as an attribute
 * (<stringProp name="x">v</stringProp>), but some properties, such as
 * ThroughputController.percentThroughput (FloatProperty) and the Constant Throughput
 * Timer's throughput (doubleProp), are saved with <name> and <value> child elements.
 */
const PROP_TAGS = new Set([
  'stringProp', 'boolProp', 'intProp', 'longProp', 'doubleProp', 'floatProp',
  'StringProperty', 'BooleanProperty', 'IntegerProperty', 'LongProperty', 'DoubleProperty', 'FloatProperty',
]);
const BOOL_TAGS = new Set(['boolProp', 'BooleanProperty']);

/** JMeter listeners and GUI-only elements: TestCraft writes its own reports. */
const LISTENER_CLASSES = new Set([
  'ResultCollector', 'Summariser', 'BackendListener', 'MailerResultCollector',
  'ResultSaver', 'BeanShellListener', 'BSFListener', 'JSR223Listener', 'WorkBench',
  'ProxyControl', 'DebugPostProcessor',
]);

export class JmxImportError extends Error {}

function tagOf(node: XmlNode): string | undefined {
  return Object.keys(node).find((key) => key !== ':@' && key !== '#text');
}

function childrenOf(node: XmlNode, tag: string): XmlNode[] {
  const value = node[tag];
  return Array.isArray(value) ? (value as XmlNode[]) : [];
}

function textOf(node: XmlNode, tag: string): string {
  return childrenOf(node, tag)
    .map((child) => (child['#text'] === undefined ? '' : String(child['#text'])))
    .join('');
}

function attrsOf(node: XmlNode): Record<string, string> {
  const raw = node[':@'] ?? {};
  const attrs: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    attrs[key.replace(/^@_/, '')] = String(value);
  }
  return attrs;
}

/**
 * Read one property node. elementProp becomes a nested Map, collectionProp a list.
 */
function readProp(node: XmlNode, unreadable: string[], inCollection = false): { name: string; value: unknown } | undefined {
  const tag = tagOf(node);
  if (!tag) return undefined;
  const attrs = attrsOf(node);
  const name = attrs.name ?? '';
  if (PROP_TAGS.has(tag)) {
    if (attrs.name === undefined) {
      // <FloatProperty><name>x</name><value>50.0</value><savedValue>0.0</savedValue></FloatProperty>
      const parts = childrenOf(node, tag);
      const nameNode = parts.find((part) => tagOf(part) === 'name');
      if (nameNode) {
        const valueNode = parts.find((part) => tagOf(part) === 'value');
        const text = valueNode ? textOf(valueNode, 'value') : '';
        return { name: textOf(nameNode, 'name').trim(), value: BOOL_TAGS.has(tag) ? text.trim() === 'true' : text };
      }
      // A collection item needs no name; a property of an element does.
      if (!inCollection) {
        unreadable.push(tag);
        return undefined;
      }
    }
    const text = textOf(node, tag);
    if (BOOL_TAGS.has(tag)) return { name, value: text.trim() === 'true' };
    return { name, value: text };
  }
  if (tag === 'elementProp') {
    return { name, value: readProps(childrenOf(node, tag), attrs, unreadable) };
  }
  if (tag === 'collectionProp') {
    const items: unknown[] = [];
    for (const child of childrenOf(node, tag)) {
      const prop = readProp(child, unreadable, true);
      if (prop) items.push(prop.value);
    }
    return { name, value: items };
  }
  unreadable.push(attrs.name ? `${tag} "${attrs.name}"` : tag);
  return undefined;
}

function readProps(nodes: XmlNode[], attrs: Record<string, string> = {}, unreadable: string[] = []): Map<string, unknown> {
  const props = new Map<string, unknown>();
  for (const [key, value] of Object.entries(attrs)) {
    props.set(`@${key}`, value);
  }
  for (const node of nodes) {
    const prop = readProp(node, unreadable);
    if (prop) props.set(prop.name, prop.value);
  }
  return props;
}

function str(props: Map<string, unknown>, key: string, fallback = ''): string {
  const value = props.get(key);
  return value === undefined || value === null ? fallback : String(value);
}

function bool(props: Map<string, unknown>, key: string, fallback = false): boolean {
  const value = props.get(key);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string' && value !== '') return value.trim() === 'true';
  return fallback;
}

/** A number, or the raw text when it holds a JMeter expression such as ${__P(threads,1)}. */
function num(props: Map<string, unknown>, key: string, fallback?: number): number | string | undefined {
  const raw = str(props, key).trim();
  if (raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : raw;
}

function element(props: Map<string, unknown>, key: string): Map<string, unknown> {
  const value = props.get(key);
  return value instanceof Map ? value : new Map();
}

function list(props: Map<string, unknown>, key: string): unknown[] {
  const value = props.get(key);
  return Array.isArray(value) ? value : [];
}

/**
 * Arguments.arguments -> [{ name, value }]. useEquals is false when the argument's
 * Argument.metadata is not "=": JMeter (HTTPSamplerBase.getQueryString) writes the metadata
 * between name and value in the query string, so "d" is sent instead of "d=". The
 * HTTPArgument.use_equals flag itself is not read there; the GUI keeps both in step.
 */
function argumentList(args: Map<string, unknown>): Array<{ name: string; value: string; encode?: boolean; useEquals?: boolean }> {
  return list(args, 'Arguments.arguments')
    .filter((item): item is Map<string, unknown> => item instanceof Map)
    .map((item) => ({
      name: str(item, 'Argument.name'),
      value: str(item, 'Argument.value'),
      encode: item.has('HTTPArgument.always_encode') ? bool(item, 'HTTPArgument.always_encode') : undefined,
      useEquals: str(item, 'Argument.metadata') === '=' ? undefined : false,
    }));
}

function compact(config: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined || value === '') continue;
    if (Array.isArray(value) && value.length === 0) continue;
    result[key] = value;
  }
  return result;
}

/**
 * Assertion.test_type is a bit mask: MATCH=1 CONTAINS=2 NOT=4 EQUALS=8 SUBSTRING=16 OR=32.
 * JMeter ResponseAssertion checks contains, else equals, else substring, else matches:
 * a mask with no type bit (0, 4, 36) is evaluated as matches.
 */
function responseTestType(mask: number): { testType: string; negation: boolean; or: boolean } {
  let testType = 'matches';
  if (mask & 2) testType = 'contains';
  else if (mask & 8) testType = 'equals';
  else if (mask & 16) testType = 'substring';
  return { testType, negation: Boolean(mask & 4), or: Boolean(mask & 32) };
}

const RESPONSE_FIELDS: Record<string, string> = {
  'Assertion.response_data': 'response-data',
  'Assertion.response_data_as_document': 'response-data',
  'Assertion.response_code': 'response-code',
  'Assertion.response_message': 'response-message',
  'Assertion.response_headers': 'response-headers',
  'Assertion.request_headers': 'request-headers',
  'Assertion.request_data': 'request-data',
  'Assertion.sample_label': 'url',
};

type Converter = (el: JmxElement, warn: (message: string) => void) => { type: string; config: Record<string, unknown> } | null;

function httpSampler(el: JmxElement): { type: string; config: Record<string, unknown> } {
  const p = el.props;
  const args = argumentList(element(p, 'HTTPsampler.Arguments'));
  const rawBody = bool(p, 'HTTPSampler.postBodyRaw');
  const method = str(p, 'HTTPSampler.method', 'GET').toUpperCase();
  const config: Record<string, unknown> = {
    method,
    protocol: str(p, 'HTTPSampler.protocol') || undefined,
    serverName: str(p, 'HTTPSampler.domain') || undefined,
    port: num(p, 'HTTPSampler.port'),
    path: str(p, 'HTTPSampler.path') || undefined,
    contentEncoding: str(p, 'HTTPSampler.contentEncoding') || undefined,
    // "Follow redirects" and "Redirect automatically" both follow redirects; TestCraft follows them hop by hop.
    // Both missing means false in JMeter (HTTPSamplerBase getPropertyAsBoolean default), so the
    // imported sampler does not follow; native HOCON plans keep the followRedirects default of true.
    followRedirects: bool(p, 'HTTPSampler.follow_redirects') || bool(p, 'HTTPSampler.auto_redirects'),
    connectTimeout: num(p, 'HTTPSampler.connect_timeout'),
    responseTimeout: num(p, 'HTTPSampler.response_timeout'),
  };
  if (rawBody) {
    config.bodyData = args.map((arg) => arg.value).join('');
  } else if (args.length > 0) {
    // "URL Encode?" off (always_encode=false): the value is sent as written, as in JMeter.
    const params = args.map(({ name, value, encode }) => (encode === false ? { name, value, encode: false } : { name, value }));
    if (['POST', 'PUT', 'PATCH'].includes(method)) {
      // A form body always has name=value in JMeter (HttpClient UrlEncodedFormEntity).
      config.formParameters = params;
    } else {
      // Query string: an argument whose metadata is not "=" is sent without "=".
      config.parameters = params.map((param, i) => (args[i].useEquals === false ? { ...param, useEquals: false } : param));
    }
  }
  return { type: 'http-request', config: compact(config) };
}

/** SQL types (JMeter queryArgumentsTypes) whose plain-number values are imported as numbers. */
const NUMERIC_SQL_TYPES = new Set(['INTEGER', 'INT', 'BIGINT', 'SMALLINT', 'TINYINT', 'NUMERIC', 'DECIMAL', 'REAL', 'FLOAT', 'DOUBLE']);
const JDBC_SAMPLER_MAPPED = new Set(['dataSource', 'queryType', 'query', 'queryArguments', 'queryArgumentsTypes', 'variableNames', 'resultVariable', 'queryTimeout']);
const JDBC_SAMPLER_DEFAULTS: Record<string, string> = { resultSetHandler: 'Store as String', resultSetMaxRows: '' };
const JDBC_DATASOURCE_MAPPED = new Set(['dataSource', 'dbUrl', 'driver', 'username', 'password', 'autocommit']);
/** JMeter's own defaults: a property left at its default changes nothing and gets no warning. */
const JDBC_DATASOURCE_DEFAULTS: Record<string, string> = {
  autocommit: 'true', checkQuery: '', connectionAge: '5000', connectionProperties: '', initQuery: '', keepAlive: 'true',
  poolMax: '0', preinit: 'false', timeout: '10000', transactionIsolation: 'DEFAULT', trimInterval: '60000',
};

/** JMeter's comma-separated JDBC lists. Commas inside ${...} or double quotes do not split. */
function splitJdbcList(text: string): string[] {
  if (text.trim() === '') return [];
  const parts: string[] = [];
  let current = '';
  let braces = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '$' && text[i + 1] === '{') braces++;
    else if (ch === '}' && braces > 0) braces--;
    else if (ch === '"' && braces === 0) quoted = !quoted;
    if (ch === ',' && braces === 0 && !quoted) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts.map((part) => (/^".*"$/s.test(part) ? part.slice(1, -1).replace(/""/g, '"') : part));
}

/** One warning that lists the element's properties TestCraft does not import (B-4). */
function unmappedProps(el: JmxElement, mapped: Set<string>, defaults: Record<string, string>, warn: (message: string) => void): void {
  const dropped: string[] = [];
  for (const [key, value] of el.props) {
    if (key.startsWith('@') || mapped.has(key) || key === 'TestPlan.comments' || key === 'TestElement.comments') continue;
    const text = value instanceof Map || Array.isArray(value) ? '' : String(value ?? '');
    if (text.trim() === '' || text === defaults[key]) continue;
    // Connection properties can hold credentials: name them without the value.
    dropped.push(/propert|pass|secret|token/i.test(key) ? key : `${key}=${text}`);
  }
  if (dropped.length > 0) {
    warn(`"${el.attrs.testname || el.attrs.testclass || el.tag}" (${el.attrs.testclass || el.tag}): not imported: ${dropped.join(', ')}`);
  }
}

const CONVERTERS: Record<string, Converter> = {
  ThreadGroup: (el) => threadGroup('thread-group', el),
  SetupThreadGroup: (el) => threadGroup('setup-thread-group', el),
  PostThreadGroup: (el) => threadGroup('teardown-thread-group', el),

  HTTPSamplerProxy: httpSampler,
  HTTPSampler: httpSampler,
  HTTPSampler2: httpSampler,

  ConfigTestElement: (el, warn) => {
    const gui = str(el.props, '@guiclass');
    if (gui === 'HttpDefaultsGui') {
      const p = el.props;
      return {
        type: 'http-request-defaults',
        config: compact({
          protocol: str(p, 'HTTPSampler.protocol') || undefined,
          serverName: str(p, 'HTTPSampler.domain') || undefined,
          port: num(p, 'HTTPSampler.port'),
          path: str(p, 'HTTPSampler.path') || undefined,
          contentEncoding: str(p, 'HTTPSampler.contentEncoding') || undefined,
          connectTimeout: num(p, 'HTTPSampler.connect_timeout'),
          responseTimeout: num(p, 'HTTPSampler.response_timeout'),
          parameters: argumentList(element(p, 'HTTPsampler.Arguments'))
            .map(({ name, value, useEquals }) => (useEquals === false ? { name, value, useEquals } : { name, value })),
        }),
      };
    }
    warn(`Config element with GUI class "${gui || 'unknown'}" has no TestCraft equivalent`);
    return null;
  },

  HeaderManager: (el) => ({
    type: 'http-header-manager',
    config: {
      headers: list(el.props, 'HeaderManager.headers')
        .filter((item): item is Map<string, unknown> => item instanceof Map)
        .map((item) => ({ name: str(item, 'Header.name'), value: str(item, 'Header.value') })),
    },
  }),

  CookieManager: (el) => ({
    type: 'http-cookie-manager',
    config: compact({
      clearEachIteration: bool(el.props, 'CookieManager.clearEachIteration'),
      // Cookies are cleared each iteration when the thread group has same_user_on_next_iteration=false.
      controlledByThreadGroup: bool(el.props, 'CookieManager.controlledByThreadGroup') || undefined,
      cookies: list(el.props, 'CookieManager.cookies')
        .filter((item): item is Map<string, unknown> => item instanceof Map)
        .map((item) => ({
          name: str(item, '@name'),
          value: str(item, 'Cookie.value'),
          domain: str(item, 'Cookie.domain'),
          path: str(item, 'Cookie.path', '/'),
          secure: bool(item, 'Cookie.secure') || undefined,
        })),
    }),
  }),

  AuthManager: (el) => ({
    type: 'http-authorization-manager',
    config: {
      authorizations: list(el.props, 'AuthManager.auth_list')
        .filter((item): item is Map<string, unknown> => item instanceof Map)
        .map((item) => ({
          url: str(item, 'Authorization.url'),
          username: str(item, 'Authorization.username'),
          password: str(item, 'Authorization.password'),
          mechanism: str(item, 'Authorization.mechanism', 'BASIC'),
        })),
    },
  }),

  Arguments: (el) => ({
    type: 'user-defined-variables',
    config: { variables: argumentList(el.props).map(({ name, value }) => ({ name, value })) },
  }),

  CSVDataSet: (el) => ({
    type: 'csv-data-set',
    config: compact({
      filename: str(el.props, 'filename'),
      variableNames: str(el.props, 'variableNames'),
      delimiter: str(el.props, 'delimiter', ','),
      ignoreFirstLine: bool(el.props, 'ignoreFirstLine'),
      recycle: bool(el.props, 'recycle', true),
      stopThread: bool(el.props, 'stopThread'),
      // Always written: JMeter's default is false, native HOCON plans default to true.
      quotedData: bool(el.props, 'quotedData'),
      shareMode: str(el.props, 'shareMode') || undefined,
    }),
  }),

  CounterConfig: (el) => ({
    type: 'counter',
    config: compact({
      variableName: str(el.props, 'CounterConfig.name'),
      start: num(el.props, 'CounterConfig.start', 1),
      end: num(el.props, 'CounterConfig.end'),
      increment: num(el.props, 'CounterConfig.incr', 1),
      format: str(el.props, 'CounterConfig.format') || undefined,
      perThread: bool(el.props, 'CounterConfig.per_user'),
      resetOnThreadGroupIteration: bool(el.props, 'CounterConfig.reset_on_tg_iteration') || undefined,
    }),
  }),

  RandomVariableConfig: (el) => ({
    type: 'random-variable',
    config: compact({
      variableName: str(el.props, 'variableName'),
      minimum: num(el.props, 'minimumValue', 0),
      maximum: num(el.props, 'maximumValue', 100),
      outputFormat: str(el.props, 'outputFormat') || undefined,
      perThread: bool(el.props, 'perThread'),
      seed: num(el.props, 'randomSeed'),
    }),
  }),

  LoopController: (el) => ({
    type: 'loop-controller',
    config: { loops: bool(el.props, 'LoopController.continue_forever') && str(el.props, 'LoopController.loops') === '-1' ? -1 : num(el.props, 'LoopController.loops', 1) },
  }),
  IfController: (el) => ({
    type: 'if-controller',
    config: compact({
      condition: str(el.props, 'IfController.condition'),
      evaluateAll: bool(el.props, 'IfController.evaluateAll'),
      useExpression: bool(el.props, 'IfController.useExpression'),
    }),
  }),
  WhileController: (el) => ({
    type: 'while-controller',
    config: { condition: str(el.props, 'WhileController.condition') },
  }),
  ForeachController: (el) => ({
    type: 'foreach-controller',
    config: compact({
      inputVariable: str(el.props, 'ForeachController.inputVal'),
      outputVariable: str(el.props, 'ForeachController.returnVal'),
      startIndex: num(el.props, 'ForeachController.startIndex'),
      endIndex: num(el.props, 'ForeachController.endIndex'),
      useSeparator: bool(el.props, 'ForeachController.useSeparator', true),
    }),
  }),
  SwitchController: (el) => ({
    type: 'switch-controller',
    config: { switchValue: str(el.props, 'SwitchController.value') },
  }),
  TransactionController: (el) => ({
    type: 'transaction-controller',
    config: { generateParentSample: bool(el.props, 'TransactionController.parent'), includeTimers: bool(el.props, 'TransactionController.includeTimers') },
  }),
  GenericController: () => ({ type: 'simple-controller', config: {} }),
  RecordingController: () => ({ type: 'simple-controller', config: {} }),
  OnceOnlyController: () => ({ type: 'once-only-controller', config: {} }),
  RandomController: () => ({ type: 'random-controller', config: {} }),
  RandomOrderController: () => ({ type: 'random-order-controller', config: {} }),
  InterleaveControl: () => ({ type: 'interleave-controller', config: {} }),
  RunTime: (el) => ({ type: 'runtime-controller', config: { seconds: num(el.props, 'RunTime.seconds', 1) } }),
  ThroughputController: (el) => {
    const style = Number(str(el.props, 'ThroughputController.style', '0'));
    const percent = el.props.get('ThroughputController.percentThroughput');
    const max = el.props.get('ThroughputController.maxThroughput');
    return {
      type: 'throughput-controller',
      config: compact({
        style: style === 1 ? 'percent' : 'total',
        percentThroughput: percent instanceof Map ? Number(str(percent, 'value', '100')) : num(el.props, 'ThroughputController.percentThroughput'),
        maxThroughput: max instanceof Map ? Number(str(max, 'value', '1')) : num(el.props, 'ThroughputController.maxThroughput'),
        perThread: bool(el.props, 'ThroughputController.perThread'),
      }),
    };
  },

  ResponseAssertion: (el) => {
    const raw = Number(str(el.props, 'Assertion.test_type', '2'));
    const mask = Number.isFinite(raw) ? raw : 2;
    const { testType, negation, or } = responseTestType(mask);
    const strings = list(el.props, 'Asserion.test_strings').concat(list(el.props, 'Assertion.test_strings')).map(String);
    return {
      type: 'response-assertion',
      config: compact({
        testField: RESPONSE_FIELDS[str(el.props, 'Assertion.test_field')] ?? 'response-data',
        testType,
        negation: negation || undefined,
        matchAny: or || undefined,
        patterns: strings,
        assumeSuccess: bool(el.props, 'Assertion.assume_success') || undefined,
        customMessage: str(el.props, 'Assertion.custom_message') || undefined,
      }),
    };
  },
  JSONPathAssertion: (el) => ({
    type: 'json-assertion',
    config: compact({
      jsonPath: str(el.props, 'JSON_PATH'),
      expectedValue: bool(el.props, 'JSONVALIDATION') ? str(el.props, 'EXPECTED_VALUE') : undefined,
      isRegex: bool(el.props, 'ISREGEX') || undefined,
      expectNull: bool(el.props, 'EXPECT_NULL') || undefined,
      invert: bool(el.props, 'INVERT') || undefined,
    }),
  }),
  DurationAssertion: (el) => ({ type: 'duration-assertion', config: { maxDuration: num(el.props, 'DurationAssertion.duration', 0) } }),
  SizeAssertion: (el) => {
    const ops: Record<string, string> = { '1': 'equals', '2': 'not-equals', '3': 'greater-than', '4': 'less-than', '5': 'greater-than-or-equal', '6': 'less-than-or-equal' };
    return {
      type: 'size-assertion',
      config: { size: num(el.props, 'SizeAssertion.size', 0), comparisonType: ops[str(el.props, 'SizeAssertion.operator', '1')] ?? 'equals' },
    };
  },
  XPathAssertion: (el) => ({ type: 'xpath-assertion', config: compact({ xpath: str(el.props, 'XPath.xpath'), negate: bool(el.props, 'XPath.negate') || undefined }) }),
  XPath2Assertion: (el) => ({ type: 'xpath-assertion', config: compact({ xpath: str(el.props, 'XPath.xpath'), negate: bool(el.props, 'XPath.negate') || undefined }) }),
  MD5HexAssertion: (el) => ({ type: 'md5hex-assertion', config: { md5hex: str(el.props, 'MD5HexAssertion.size') } }),
  XMLAssertion: () => ({ type: 'xml-assertion', config: {} }),
  // JMeter checks the page with JTidy; TestCraft has no equivalent.
  HTMLAssertion: (el, warn) => {
    warn(`"${el.attrs.testname || 'HTML Assertion'}" (HTMLAssertion) has no TestCraft equivalent and was not imported`);
    return null;
  },

  JSONPostProcessor: (el) => {
    const names = str(el.props, 'JSONPostProcessor.referenceNames').split(';').map((s) => s.trim());
    const paths = str(el.props, 'JSONPostProcessor.jsonPathExprs').split(';').map((s) => s.trim());
    const defaults = str(el.props, 'JSONPostProcessor.defaultValues').split(';');
    // match_numbers holds one number per reference name: "1;-1". JMeter reads a blank field,
    // or a missing entry, as 0 (a random match); TestCraft's own default is 1, so write 0.
    const matchNumbers = str(el.props, 'JSONPostProcessor.match_numbers').split(';').map((s) => s.trim());
    const matchNumber = (i: number): number | string | undefined => {
      const raw = matchNumbers[i] ?? '';
      if (raw === '') return 0;
      return Number.isFinite(Number(raw)) ? Number(raw) : raw;
    };
    return {
      type: 'json-extractor',
      config: compact({
        variableName: names[0],
        jsonPath: paths[0],
        defaultValue: defaults[0] || undefined,
        matchNumber: matchNumber(0),
        computeConcatenation: bool(el.props, 'JSONPostProcessor.compute_concat') || undefined,
        extra: names.length > 1
          ? names.slice(1).map((name, i) => compact({ variableName: name, jsonPath: paths[i + 1] ?? '', defaultValue: defaults[i + 1] ?? '', matchNumber: matchNumber(i + 1) }))
          : undefined,
      }),
    };
  },
  RegexExtractor: (el) => ({
    type: 'regex-extractor',
    config: compact({
      variableName: str(el.props, 'RegexExtractor.refname'),
      regularExpression: str(el.props, 'RegexExtractor.regex'),
      template: str(el.props, 'RegexExtractor.template', '$1$'),
      defaultValue: str(el.props, 'RegexExtractor.default') || undefined,
      matchNumber: num(el.props, 'RegexExtractor.match_number', 1),
      useField: str(el.props, 'RegexExtractor.useHeaders') || undefined,
    }),
  }),
  BoundaryExtractor: (el) => ({
    type: 'boundary-extractor',
    config: compact({
      variableName: str(el.props, 'BoundaryExtractor.refname'),
      leftBoundary: str(el.props, 'BoundaryExtractor.lboundary'),
      rightBoundary: str(el.props, 'BoundaryExtractor.rboundary'),
      defaultValue: str(el.props, 'BoundaryExtractor.default') || undefined,
      matchNumber: num(el.props, 'BoundaryExtractor.match_number', 1),
    }),
  }),
  XPathExtractor: (el) => ({
    type: 'xpath-extractor',
    config: compact({ variableName: str(el.props, 'XPathExtractor.refname'), xpathQuery: str(el.props, 'XPathExtractor.xpathQuery'), defaultValue: str(el.props, 'XPathExtractor.default') || undefined }),
  }),
  XPath2Extractor: (el) => ({
    type: 'xpath-extractor',
    config: compact({ variableName: str(el.props, 'XPathExtractor2.refname'), xpathQuery: str(el.props, 'XPathExtractor2.xpathQuery'), defaultValue: str(el.props, 'XPathExtractor2.default') || undefined }),
  }),
  HtmlExtractor: (el) => ({
    type: 'css-extractor',
    config: compact({
      variableName: str(el.props, 'HtmlExtractor.refname'),
      cssSelector: str(el.props, 'HtmlExtractor.expr'),
      attribute: str(el.props, 'HtmlExtractor.attribute') || undefined,
      defaultValue: str(el.props, 'HtmlExtractor.default') || undefined,
    }),
  }),

  ConstantTimer: (el) => ({ type: 'constant-timer', config: { delay: num(el.props, 'ConstantTimer.delay', 0) } }),
  UniformRandomTimer: (el) => ({ type: 'uniform-random-timer', config: { delay: num(el.props, 'ConstantTimer.delay', 0), range: num(el.props, 'RandomTimer.range', 0) } }),
  GaussianRandomTimer: (el) => ({ type: 'gaussian-random-timer', config: { delay: num(el.props, 'ConstantTimer.delay', 0), deviation: num(el.props, 'RandomTimer.range', 0) } }),
  PoissonRandomTimer: (el) => ({ type: 'poisson-random-timer', config: { delay: num(el.props, 'ConstantTimer.delay', 0), lambda: num(el.props, 'RandomTimer.range', 0) } }),
  ConstantThroughputTimer: (el, warn) => {
    const throughput = el.props.get('throughput');
    const calcMode = str(el.props, 'calcMode', '0').trim();
    if (calcMode !== '' && calcMode !== '0') {
      warn(`"${el.attrs.testname || 'Constant Throughput Timer'}": calcMode ${calcMode} is not supported; TestCraft paces each thread on its own ("this thread only")`);
    }
    return { type: 'constant-throughput-timer', config: { throughput: throughput instanceof Map ? Number(str(throughput, 'value', '60')) : num(el.props, 'throughput', 60) } };
  },

  JDBCSampler: (el, warn) => {
    const p = el.props;
    const label = el.attrs.testname || 'JDBC Request';
    const types = splitJdbcList(str(p, 'queryArgumentsTypes')).map((t) => t.trim().toUpperCase());
    const parameters = splitJdbcList(str(p, 'queryArguments')).map((value, i) =>
      NUMERIC_SQL_TYPES.has(types[i] ?? '') && /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value.trim()) : value);
    // JMeter's queryTimeout is in seconds; 0 or less means no limit.
    const timeoutSeconds = Number(str(p, 'queryTimeout').trim());
    const queryTimeout = Number.isFinite(timeoutSeconds) && timeoutSeconds > 0 ? Math.round(timeoutSeconds * 1000)
      : /\$\{/.test(str(p, 'queryTimeout')) ? str(p, 'queryTimeout') : undefined;
    if (typeof queryTimeout === 'string') warn(`"${label}" (JDBCSampler): queryTimeout ${queryTimeout} is in seconds in JMeter and in milliseconds in TestCraft; check the value`);
    unmappedProps(el, JDBC_SAMPLER_MAPPED, JDBC_SAMPLER_DEFAULTS, warn);
    return {
      type: 'jdbc-request',
      config: compact({
        connectionRef: str(p, 'dataSource'),
        queryType: str(p, 'queryType'),
        query: str(p, 'query'),
        parameters,
        variableNames: str(p, 'variableNames') || undefined,
        resultVariable: str(p, 'resultVariable') || undefined,
        queryTimeout,
      }),
    };
  },
  JDBCDataSource: (el, warn) => {
    const label = el.attrs.testname || 'JDBC Connection Configuration';
    if (str(el.props, 'autocommit').trim() === 'false' || el.props.get('autocommit') === false) {
      warn(`"${label}" (JDBCDataSource): autocommit=false is not supported; each jdbc-request runs in its own connection with autocommit; Commit/Rollback query types are not supported`);
    }
    unmappedProps(el, JDBC_DATASOURCE_MAPPED, JDBC_DATASOURCE_DEFAULTS, warn);
    return {
      type: 'jdbc-connection-config',
      config: compact({
        name: str(el.props, 'dataSource'),
        url: str(el.props, 'dbUrl'),
        driver: str(el.props, 'driver'),
        username: str(el.props, 'username'),
        password: str(el.props, 'password'),
      }),
    };
  },
  // JMeter starts the program without a shell: argv is the command followed by the argument values.
  SystemSampler: (el, warn) => {
    const p = el.props;
    const args = list(element(p, 'SystemSampler.arguments'), 'Arguments.arguments')
      .filter((item): item is Map<string, unknown> => item instanceof Map)
      .map((item) => str(item, 'Argument.value'));
    const environment: Record<string, string> = {};
    for (const { name, value } of argumentList(element(p, 'SystemSampler.environment'))) {
      if (name) environment[name] = value;
    }
    const files = ['stdin', 'stdout', 'stderr'].filter((key) => str(p, `SystemSampler.${key}`).trim() !== '');
    if (files.length > 0) {
      warn(`"${el.attrs.testname || 'OS Process Sampler'}": ${files.join(', ')} file redirection is not supported and was dropped`);
    }
    const timeout = num(p, 'SystemSampler.timeout');
    // JMeter's default is false: any exit code passes. TestCraft's default requires exit code 0, so write it.
    const checkReturnCode = bool(p, 'SystemSampler.checkReturnCode');
    return {
      type: 'shell-command',
      config: compact({
        command: str(p, 'SystemSampler.command'),
        arguments: args,
        environmentVariables: Object.keys(environment).length > 0 ? environment : undefined,
        workingDirectory: str(p, 'SystemSampler.directory') || undefined,
        timeout: typeof timeout === 'number' && timeout <= 0 ? undefined : timeout,
        checkReturnCode,
        expectedReturnCode: checkReturnCode ? num(p, 'SystemSampler.expectedReturnCode', 0) : undefined,
      }),
    };
  },
  JSR223Sampler: (el, warn) => jsr223('script-sampler', el, warn),
  JSR223PreProcessor: (el, warn) => jsr223('jsr223-preprocessor', el, warn),
  JSR223PostProcessor: (el, warn) => jsr223('jsr223-postprocessor', el, warn),
  JSR223Assertion: (el, warn) => jsr223('jsr223-assertion', el, warn),
  TCPSampler: (el) => ({
    type: 'tcp-sampler',
    config: compact({
      server: str(el.props, 'TCPSampler.server'),
      port: num(el.props, 'TCPSampler.port'),
      requestData: str(el.props, 'TCPSampler.request'),
      timeout: num(el.props, 'TCPSampler.timeout'),
      closeConnection: el.props.has('TCPSampler.closeConnection') ? bool(el.props, 'TCPSampler.closeConnection') : undefined,
      reUseConnection: el.props.has('TCPSampler.reUseConnection') ? bool(el.props, 'TCPSampler.reUseConnection') : undefined,
      // "End of line (EOL) byte value"; empty means none (JMeter then uses the tcp.eolByte property).
      eolByte: num(el.props, 'TCPSampler.EolByte'),
    }),
  }),
};

function threadGroup(type: string, el: JmxElement): { type: string; config: Record<string, unknown> } {
  const p = el.props;
  const main = element(p, 'ThreadGroup.main_controller');
  const forever = bool(main, 'LoopController.continue_forever') && str(main, 'LoopController.loops') === '-1';
  return {
    type,
    config: compact({
      threads: num(p, 'ThreadGroup.num_threads', 1),
      rampUp: num(p, 'ThreadGroup.ramp_time', 0),
      loops: forever ? -1 : num(main, 'LoopController.loops', 1),
      duration: bool(p, 'ThreadGroup.scheduler') ? num(p, 'ThreadGroup.duration') : undefined,
      delay: bool(p, 'ThreadGroup.scheduler') ? num(p, 'ThreadGroup.delay') : undefined,
      onSampleError: str(p, 'ThreadGroup.on_sample_error', 'continue'),
      // JMeter's default is true; only false is written (a new user each iteration).
      sameUserOnNextIteration: bool(p, 'ThreadGroup.same_user_on_next_iteration', true) ? undefined : false,
    }),
  };
}

function jsr223(type: string, el: JmxElement, warn: (message: string) => void): { type: string; config: Record<string, unknown> } | null {
  const language = str(el.props, 'scriptLanguage', 'groovy').toLowerCase();
  if (!['javascript', 'js', 'nashorn', 'graal.js', 'ecmascript'].includes(language)) {
    warn(`${el.attrs.testname || el.tag}: JSR223 ${language} scripts cannot run in TestCraft (only JavaScript); imported disabled`);
    return { type, config: { language, script: str(el.props, 'script'), disabledReason: `unsupported language ${language}` } };
  }
  return { type, config: { language: 'javascript', script: str(el.props, 'script') } };
}

/**
 * Walk a <hashTree> list: each element is followed by its own <hashTree>.
 */
function walk(
  allItems: XmlNode[],
  stats: JmxImportResult['stats'],
): Array<{ el: JmxElement; children: XmlNode[] }> {
  const items = allItems.filter((item) => tagOf(item) !== undefined);
  const pairs: Array<{ el: JmxElement; children: XmlNode[] }> = [];
  for (let i = 0; i < items.length; i++) {
    const tag = tagOf(items[i]);
    if (!tag || tag === 'hashTree') continue;
    const attrs = attrsOf(items[i]);
    const unreadable: string[] = [];
    const el: JmxElement = { tag, attrs, props: readProps(childrenOf(items[i], tag), attrs, unreadable), unreadable };
    let children: XmlNode[] = [];
    const next = items[i + 1];
    if (next && tagOf(next) === 'hashTree') {
      children = childrenOf(next, 'hashTree');
      i++;
    }
    stats.elements++;
    pairs.push({ el, children });
  }
  return pairs;
}

/**
 * Count the elements in a subtree that is not imported. Removing an element in JMeter
 * removes its whole subtree, so every element below it is skipped too.
 */
function countElements(items: XmlNode[]): number {
  const scratch: JmxImportResult['stats'] = { elements: 0, imported: 0, skipped: 0, byType: {} };
  for (const { children } of walk(items, scratch)) {
    scratch.elements += countElements(children);
  }
  return scratch.elements;
}

/** Skip an element and its subtree; returns the text to append to the warning. */
function skipSubtree(children: XmlNode[], stats: JmxImportResult['stats']): string {
  const below = countElements(children);
  stats.elements += below;
  stats.skipped += 1 + below;
  return below === 0 ? '' : ` (with its ${below} child element${below === 1 ? '' : 's'})`;
}

function convertTree(items: XmlNode[], warn: (message: string) => void, stats: JmxImportResult['stats'], depth = 1): ImportedNode[] {
  // Each node level is at least two JSON levels (the node and its children list), so a deeper
  // tree is over the plan nesting limit; stop before the recursion gets that deep (D-12).
  if (depth * 2 > MAX_NESTING_DEPTH) {
    throw new JmxImportError(`Elements nested deeper than ${MAX_NESTING_DEPTH / 2} levels; the plan nesting limit is ${MAX_NESTING_DEPTH}`);
  }
  const nodes: ImportedNode[] = [];
  for (const { el, children } of walk(items, stats)) {
    const testclass = el.attrs.testclass || el.tag;
    const label = el.attrs.testname || testclass;
    if (LISTENER_CLASSES.has(testclass)) {
      const withChildren = skipSubtree(children, stats);
      warn(`"${label}" (${testclass}) was not imported${withChildren}: TestCraft writes its own reports`);
      continue;
    }
    const converter = CONVERTERS[testclass];
    if (!converter) {
      const withChildren = skipSubtree(children, stats);
      warn(`"${label}" (${testclass}) has no TestCraft equivalent and was not imported${withChildren}`);
      continue;
    }
    const converted = converter(el, warn);
    if (!converted) {
      // The converter already explained why the element itself was dropped.
      const withChildren = skipSubtree(children, stats);
      if (withChildren) warn(`"${label}" (${testclass}) was not imported${withChildren}`);
      continue;
    }
    if (el.unreadable.length > 0) {
      warn(`"${label}" (${testclass}): could not read ${el.unreadable.join(', ')}; the default value is used`);
    }
    stats.imported++;
    stats.byType[converted.type] = (stats.byType[converted.type] ?? 0) + 1;
    const node: ImportedNode = { name: label, type: converted.type };
    const disabledReason = converted.config.disabledReason;
    if (el.attrs.enabled === 'false' || disabledReason) {
      node.enabled = false;
    }
    if (disabledReason) {
      node.description = `Imported disabled: ${String(disabledReason)}`;
      delete converted.config.disabledReason;
    }
    const comment = str(el.props, 'TestPlan.comments') || str(el.props, 'TestElement.comments');
    if (comment && !node.description) node.description = comment;
    if (Object.keys(converted.config).length > 0) node.config = converted.config;
    const kids = convertTree(children, warn, stats, depth + 1);
    if (kids.length > 0) node.children = kids;
    nodes.push(node);
  }
  return nodes;
}

/**
 * Convert JMX text to a TestCraft plan.
 */
export function importJmx(jmxContent: string, options: { name?: string } = {}): JmxImportResult {
  if (typeof jmxContent !== 'string' || !jmxContent.includes('jmeterTestPlan')) {
    throw new JmxImportError('Not a JMeter test plan: missing <jmeterTestPlan> root element');
  }
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: false,
    processEntities: true,
    htmlEntities: true,
  });
  let doc: XmlNode[];
  try {
    doc = parser.parse(jmxContent) as XmlNode[];
  } catch (err) {
    throw new JmxImportError(`Invalid XML: ${err instanceof Error ? err.message : String(err)}`);
  }
  const root = doc.find((node) => tagOf(node) === 'jmeterTestPlan');
  if (!root) {
    throw new JmxImportError('Not a JMeter test plan: missing <jmeterTestPlan> root element');
  }
  const top = childrenOf(root, 'jmeterTestPlan').find((node) => tagOf(node) === 'hashTree');
  if (!top) {
    throw new JmxImportError('JMeter test plan has no <hashTree>');
  }

  const warnings: string[] = [];
  const warn = (message: string) => {
    if (!warnings.includes(message)) warnings.push(message);
  };
  const stats: JmxImportResult['stats'] = { elements: 0, imported: 0, skipped: 0, byType: {} };

  const [testPlan, ...outside] = walk(childrenOf(top, 'hashTree'), stats);
  if (!testPlan || (testPlan.el.attrs.testclass || testPlan.el.tag) !== 'TestPlan') {
    throw new JmxImportError('JMeter test plan does not start with a TestPlan element');
  }
  // The TestPlan element becomes the plan itself, not a node: keep
  // elements === imported + skipped so the counts shown to users add up.
  stats.elements--;
  // Elements beside the TestPlan (for example the old WorkBench) never run in JMeter either.
  for (const { el, children } of outside) {
    const withChildren = skipSubtree(children, stats);
    warn(`"${el.attrs.testname || el.tag}" (${el.attrs.testclass || el.tag}) is outside the test plan and was not imported${withChildren}`);
  }

  const variables: Record<string, { type: 'string'; default: string }> = {};
  for (const arg of argumentList(element(testPlan.el.props, 'TestPlan.user_defined_variables'))) {
    if (arg.name) variables[arg.name] = { type: 'string', default: arg.value };
  }

  const nodes = convertTree(testPlan.children, warn, stats);
  if (bool(testPlan.el.props, 'TestPlan.serialize_threadgroups')) {
    warn('"Run thread groups consecutively" is not supported: TestCraft starts all regular thread groups at the same time');
  }
  if (nodes.length === 0) {
    warn('The plan has no elements TestCraft can run');
  }

  const name = options.name?.trim() || testPlan.el.attrs.testname || 'Imported JMeter plan';
  const description = str(testPlan.el.props, 'TestPlan.comments') || `Imported from JMeter (${stats.imported} of ${stats.imported + stats.skipped} elements)`;
  const plan: ImportedPlan = {
    name,
    description,
    version: '1.0',
    tags: ['jmeter-import'],
    variables: Object.keys(variables).length > 0 ? variables : undefined,
    nodes,
  };
  try {
    checkNestingDepth(plan);
  } catch (err) {
    throw new JmxImportError(err instanceof Error ? err.message : String(err));
  }
  return { plan, warnings, stats };
}
