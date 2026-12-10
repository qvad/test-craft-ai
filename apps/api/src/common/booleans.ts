/**
 * Boolean config values and the enum lists that the validator and the runtime share.
 *
 * Values are read after `${}` and `__P()` are resolved, so a string such as "false"
 * must not act as true. The rules follow HOCON getBoolean.
 */

const TRUE_WORDS = new Set(['true', 'yes', 'on']);
const FALSE_WORDS = new Set(['false', 'no', 'off']);

/** HOCON getBoolean rules: true/yes/on and false/no/off (any case, trimmed), plus real booleans. */
export function parseBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return undefined;
  const text = value.trim().toLowerCase();
  if (TRUE_WORDS.has(text)) return true;
  if (FALSE_WORDS.has(text)) return false;
  return undefined;
}

/** parseBoolean(value) ?? defaultValue */
export function isTrue(value: unknown, defaultValue = false): boolean {
  return parseBoolean(value) ?? defaultValue;
}

/** Config keys that hold booleans; the validator checks these. */
export const BOOLEAN_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'negation',
  'matchAny',
  'assumeSuccess',
  'includeTimers',
  'generateParentSample',
  'perThread',
  'ignoreFirstLine',
  'recycle',
  'stopThread',
  'clearEachIteration',
  'controlledByThreadGroup',
  'sameUserOnNextIteration',
  'followRedirects',
  'computeConcatenation',
  'computeConcat',
  'checkReturnCode',
  'detach',
  'removeAfterRun',
  'waitForHealthy',
  'remove',
  'closeConnection',
  'reUseConnection',
  'quotedData',
  'resetOnThreadGroupIteration',
  'secure',
  'continueOnError',
]);

/** Response assertion `testField` values (compared trimmed and lower case). */
export const RESPONSE_TEST_FIELDS: readonly string[] = [
  'response-data',
  'response-code',
  'response-message',
  'response-headers',
  'url',
  'request-headers',
  'request-data',
];

/** Other spellings of `testField` that existing plans use (the plan schema example, the skills). */
export const RESPONSE_TEST_FIELD_ALIASES: Readonly<Record<string, string>> = {
  'response-text': 'response-data',
  document: 'response-data',
};

/** Response assertion `testType` values (compared trimmed and lower case). */
export const RESPONSE_TEST_TYPES: readonly string[] = ['contains', 'matches', 'equals', 'substring'];

/** Throughput controller `style` values (compared trimmed and lower case). */
export const THROUGHPUT_STYLES: readonly string[] = ['percent', 'total'];
