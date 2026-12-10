/**
 * `${name}` variables and the common JMeter `${__function(args)}` calls.
 *
 * Supported: __P, __property, __UUID, __time, __Random, __RandomString,
 * __threadNum, __intSum, __longSum, __counter, __urlencode, __V, __eval,
 * __evalVar, and __jexl2/__jexl3/__groovy/__javaScript for boolean
 * conditions (evaluated by common/condition.ts).
 * An unknown variable or function stays in the text unchanged, as in JMeter.
 *
 * Values are substituted once, as in JMeter: text that a variable or function
 * inserts (for example a value extracted from a server response) is never
 * parsed again. Only __eval and __evalVar re-evaluate, on purpose.
 */

import { randomUUID } from 'node:crypto';
import { evaluateCondition } from '../../common/condition.js';

export interface FunctionContext {
  vars: Record<string, unknown>;
  properties: Record<string, string>;
  threadNum: number;
}

const OPEN = '\u0001';
const CLOSE = '\u0002';
const INNERMOST = /\$\{([^${}\u0001\u0002]*)\}/;

// Inserted text is stored with `$ { } ,` swapped for these markers, so the loop
// below does not parse it again and a comma in a value does not split arguments.
const PROTECT: Record<string, string> = { $: '\u0003', '{': '\u0004', '}': '\u0005', ',': '\u0006' };
const UNPROTECT: Record<string, string> = Object.fromEntries(Object.entries(PROTECT).map(([plain, marker]) => [marker, plain]));
const protect = (text: string): string => text.replace(/[${},]/g, (ch) => PROTECT[ch]);
const unprotect = (text: string): string => text.replace(/[\u0003-\u0006]/g, (ch) => UNPROTECT[ch]);

// __counter state: global counters per run (keyed by the run's properties object),
// per-thread counters keyed by the thread's variables object.
const COUNTERS = new WeakMap<object, Map<string, number>>();
const MAX_EVAL_DEPTH = 10;
let evalDepth = 0;

function toText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** __eval / __evalVar: evaluate text once more, with a depth limit against self-reference. */
function evaluateAgain(text: string, ctx: FunctionContext): string | undefined {
  if (evalDepth >= MAX_EVAL_DEPTH) return undefined;
  evalDepth++;
  try {
    return resolveString(text, ctx);
  } finally {
    evalDepth--;
  }
}

function splitArgs(text: string): string[] {
  const args: string[] = [];
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && text[i + 1] === ',') {
      current += ',';
      i++;
    } else if (ch === ',') {
      args.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  args.push(current);
  return args;
}

function formatTime(format: string, date: Date): string {
  if (!format) return String(date.getTime());
  if (format === '/1000') return String(Math.floor(date.getTime() / 1000));
  const pad = (value: number, size = 2) => String(value).padStart(size, '0');
  return format
    .replace(/yyyy/g, String(date.getFullYear()))
    .replace(/MM/g, pad(date.getMonth() + 1))
    .replace(/dd/g, pad(date.getDate()))
    .replace(/HH/g, pad(date.getHours()))
    .replace(/mm/g, pad(date.getMinutes()))
    .replace(/ss/g, pad(date.getSeconds()))
    .replace(/SSS/g, pad(date.getMilliseconds(), 3));
}

function callFunction(name: string, protectedArgs: string, ctx: FunctionContext): string | undefined {
  const args = splitArgs(protectedArgs).map(unprotect);
  const rawArgs = unprotect(protectedArgs);
  const store = (value: string, varName: string | undefined): string => {
    if (varName && varName.trim()) ctx.vars[varName.trim()] = value;
    return value;
  };
  switch (name) {
    case '__P':
    case '__property': {
      const value = ctx.properties[args[0]?.trim() ?? ''];
      return value ?? (args.length > 1 ? args[1] : name === '__P' ? '1' : '');
    }
    case '__UUID':
      return randomUUID();
    case '__time':
      return store(formatTime(args[0] ?? '', new Date()), args[1]);
    case '__Random': {
      const min = Number(args[0]);
      const max = Number(args[1]);
      if (!Number.isFinite(min) || !Number.isFinite(max)) return undefined;
      return store(String(Math.floor(min + Math.random() * (max - min + 1))), args[2]);
    }
    case '__RandomString': {
      const length = Number(args[0]) || 0;
      const chars = args[1] || 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
      let value = '';
      for (let i = 0; i < length; i++) value += chars[Math.floor(Math.random() * chars.length)];
      return store(value, args[2]);
    }
    case '__threadNum':
      return String(ctx.threadNum);
    case '__intSum': {
      const numbers = args.map((arg) => arg.trim()).filter((arg) => arg !== '');
      const last = numbers[numbers.length - 1];
      const varName = last !== undefined && Number.isNaN(Number(last)) ? numbers.pop() : undefined;
      return store(String(numbers.reduce((sum, value) => sum + Math.trunc(Number(value)), 0)), varName);
    }
    case '__longSum': {
      // JMeter LongSum: whole numbers (64-bit); a last argument that is not a number names the variable.
      const integer = /^[+-]?\d+$/;
      const numbers = args.map((arg) => arg.trim()).filter((arg) => arg !== '');
      const last = numbers[numbers.length - 1];
      const varName = last !== undefined && !integer.test(last) ? numbers.pop() : undefined;
      if (!numbers.every((value) => integer.test(value))) return undefined;
      return store(String(numbers.reduce((sum, value) => sum + BigInt(value), BigInt(0))), varName);
    }
    case '__counter': {
      // JMeter IterationCounter: TRUE = one counter per thread, FALSE = one counter shared by the run.
      // Each call text has its own counter (JMeter: each function instance in the plan).
      const perThread = (args[0] ?? '').trim().toLowerCase() === 'true';
      const owner: object = perThread ? ctx.vars : ctx.properties;
      let counters = COUNTERS.get(owner);
      if (!counters) COUNTERS.set(owner, (counters = new Map()));
      const next = (counters.get(rawArgs) ?? 0) + 1;
      counters.set(rawArgs, next);
      return store(String(next), args[1]);
    }
    case '__eval':
      return evaluateAgain(args.join(','), ctx);
    case '__evalVar': {
      const value = toText(ctx.vars[(args[0] ?? '').trim()]);
      return value === undefined ? '' : evaluateAgain(value, ctx);
    }
    case '__urlencode':
      return encodeURIComponent(rawArgs).replace(/%20/g, '+');
    case '__V': {
      // JMeter Variable: the value, else the default (2nd argument), else "${name}".
      const name = (args[0] ?? '').trim();
      const value = toText(ctx.vars[name]);
      if (value !== undefined) return value;
      return args.length > 1 ? args[1] : `\${${name}}`;
    }
    case '__jexl2':
    case '__jexl3':
    case '__groovy':
    case '__javaScript': {
      try {
        // Inner references are already resolved; a value holding ${x} stays literal.
        return String(evaluateCondition(rawArgs, {}));
      } catch {
        return undefined;
      }
    }
    default:
      return undefined;
  }
}

/** Replace variables and functions in one string, innermost first. */
export function resolveString(text: string, ctx: FunctionContext): string {
  if (!text.includes('${')) return text;
  let result = text;
  for (let guard = 0; guard < 1000; guard++) {
    const match = INNERMOST.exec(result);
    if (!match) break;
    const body = match[1];
    let replacement: string | undefined;
    const call = /^(__\w+)(?:\(([\s\S]*)\))?$/.exec(body.trim());
    if (call) {
      replacement = callFunction(call[1], call[2] ?? '', ctx);
    } else {
      replacement = toText(ctx.vars[unprotect(body).trim()]);
    }
    // Unresolved references are kept, with markers so the loop moves on.
    // Inserted values are protected so they are never parsed again.
    const text = replacement === undefined ? `${OPEN}${body}${CLOSE}` : protect(replacement);
    result = result.slice(0, match.index) + text + result.slice(match.index + match[0].length);
  }
  return unprotect(result.split(OPEN).join('${').split(CLOSE).join('}'));
}

/** Resolve every string inside a config value. */
export function resolveValue<T>(value: T, ctx: FunctionContext): T {
  if (typeof value === 'string') return resolveString(value, ctx) as T;
  if (Array.isArray(value)) return value.map((item) => resolveValue(item, ctx)) as T;
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) result[key] = resolveValue(item, ctx);
    return result as T;
  }
  return value;
}
