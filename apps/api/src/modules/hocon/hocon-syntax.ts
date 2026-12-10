/**
 * HOCON syntax reader for TestCraft test plans.
 *
 * Converts HOCON text into a plain object. Supported subset:
 *   - comments: `#`, `//`, and block comments
 *   - root braces optional
 *   - `key = value`, `key : value`, `key { ... }`, `key += value`
 *   - dotted keys (`a.b = 1`) and quoted keys (`"a.b" = 1`)
 *   - objects, arrays, commas or newlines as separators, trailing commas
 *   - strings: "double", 'single', and """multi-line"""
 *   - unquoted values: numbers, true/false/null, bare words
 *   - value concatenation on one line (`foo "bar" ${baz}`)
 *   - duplicate object keys merge; other duplicate keys take the last value
 *   - `include "file"` is recorded under the `include` key (the caller resolves it)
 *
 * Substitutions:
 *   - `${name}` is kept as text. The caller resolves it later (some names only
 *     exist at run time).
 *   - `${?NAME}` reads NAME from `options.env` while parsing. Without
 *     `options.env` no name is set; process.env is never read, so a plan
 *     cannot read the server environment.
 *     When it is the first part of a value and NAME is set, it is the whole
 *     value and the rest of the line is ignored. When NAME is not set, the rest
 *     of the line is the value. `port = ${?PORT} 6379` therefore means
 *     "PORT, default 6379". With nothing left, the key is omitted.
 */

export class HoconSyntaxError extends Error {
  /** line 0 means the error has no position (a JSON plan checked with checkNestingDepth). */
  constructor(
    message: string,
    public readonly line: number,
    public readonly column: number
  ) {
    super(line > 0 ? `${message} (line ${line}, column ${column})` : message);
    this.name = 'HoconSyntaxError';
  }
}

export interface HoconSyntaxOptions {
  /** Source for `${?NAME}`. Defaults to an empty object: no name is set. */
  env?: Record<string, string | undefined>;
  /** Receives non-fatal findings, for example a `\u` not followed by 4 hex digits. */
  warnings?: string[];
}

/**
 * The deepest object/array nesting a plan may have. Deeper input would overflow recursive
 * code (parser, structuredClone, serializer, runner) and give a 500 or a stored plan that
 * cannot run.
 */
export const MAX_NESTING_DEPTH = 1000;
/**
 * Limit for HOCON text: the plan sits at level 3 of a file (root, testcraft, plan), so a plan
 * of MAX_NESTING_DEPTH levels serialized with its wrapper parses back. The message names the
 * plan limit.
 */
const TEXT_NESTING_LIMIT = MAX_NESTING_DEPTH + 2;

/**
 * Throw HoconSyntaxError when `value` has objects or arrays nested deeper than `limit`
 * levels (the outermost object or array is level 1). Iterative, so it does not overflow itself.
 */
export function checkNestingDepth(value: unknown, limit: number = MAX_NESTING_DEPTH): void {
  if (typeof value !== 'object' || value === null) return;
  const stack: Array<[unknown, number]> = [[value, 1]];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const [current, depth] = stack.pop()!;
    if (typeof current !== 'object' || current === null || seen.has(current)) continue;
    if (depth > limit) throw new HoconSyntaxError(`Nesting deeper than ${limit} levels`, 0, 0);
    seen.add(current);
    const children = Array.isArray(current) ? current : Object.values(current);
    for (const child of children) {
      if (typeof child === 'object' && child !== null) stack.push([child, depth + 1]);
    }
  }
}

type HoconObject = Record<string, unknown>;

type Piece =
  | { kind: 'quoted' | 'unquoted' | 'substitution'; text: string; gap: string }
  | { kind: 'optional'; text: string | undefined; gap: string };

const NUMBER = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function isPlainObject(value: unknown): value is HoconObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function typed(text: string): unknown {
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null') return null;
  // A number keeps its text when the number would print differently (1.10, 00123, 1e3, 2^53 + 1),
  // as Lightbend ConfigNumber keeps originalText. Config readers convert with Number().
  if (NUMBER.test(text) && String(Number(text)) === text) return Number(text);
  return text;
}

function mergeInto(target: HoconObject, source: HoconObject): void {
  for (const [key, value] of Object.entries(source)) {
    const existing = target[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      mergeInto(existing, value);
    } else {
      target[key] = value;
    }
  }
}

class Reader {
  private pos = 0;
  /** Objects and arrays open at the current position (the root object counts as 1). */
  private depth = 0;

  constructor(
    private readonly src: string,
    private readonly env: Record<string, string | undefined>,
    private readonly warnings?: string[]
  ) {}

  private lineAt(at: number): number {
    return this.src.slice(0, at).split('\n').length;
  }

  /** Enter an object or array. */
  private enter(at: number): void {
    if (this.depth + 1 > TEXT_NESTING_LIMIT) {
      this.fail(`Nesting deeper than ${MAX_NESTING_DEPTH} levels`, at);
    }
    this.depth++;
  }

  parseRoot(): HoconObject {
    this.skipSeparators();
    this.depth = 1;
    let root: HoconObject;
    if (this.src[this.pos] === '{') {
      this.pos++;
      root = this.parseMembers(true);
    } else {
      root = this.parseMembers(false);
    }
    this.skipSeparators();
    if (this.pos < this.src.length) this.fail(`Unexpected "${this.src[this.pos]}"`);
    return root;
  }

  private fail(message: string, at: number = this.pos): never {
    const before = this.src.slice(0, at);
    const line = before.split('\n').length;
    const column = at - before.lastIndexOf('\n');
    throw new HoconSyntaxError(message, line, column);
  }

  /** True when a comment starts at the current position. Skips it. */
  private skipComment(): boolean {
    const ch = this.src[this.pos];
    if (ch === '#' || this.src.startsWith('//', this.pos)) {
      const end = this.src.indexOf('\n', this.pos);
      this.pos = end === -1 ? this.src.length : end;
      return true;
    }
    if (this.src.startsWith('/*', this.pos)) {
      const end = this.src.indexOf('*/', this.pos + 2);
      if (end === -1) this.fail('Unterminated block comment');
      this.pos = end + 2;
      return true;
    }
    return false;
  }

  /** Skip whitespace, newlines, commas and comments. */
  private skipSeparators(): void {
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos];
      if (ch === ',' || /\s/.test(ch)) {
        this.pos++;
      } else if (!this.skipComment()) {
        return;
      }
    }
  }

  /** Skip whitespace, newlines and comments (not commas). */
  private skipBlank(): void {
    while (this.pos < this.src.length) {
      if (/\s/.test(this.src[this.pos])) {
        this.pos++;
      } else if (!this.skipComment()) {
        return;
      }
    }
  }

  /** Skip spaces and tabs. Returns the skipped text. */
  private skipInline(): string {
    const start = this.pos;
    while (this.pos < this.src.length && /[ \t\r]/.test(this.src[this.pos])) this.pos++;
    return this.src.slice(start, this.pos);
  }

  private parseMembers(braced: boolean): HoconObject {
    const open = this.pos - 1;
    const obj: HoconObject = {};

    for (;;) {
      this.skipSeparators();

      if (this.pos >= this.src.length) {
        if (braced) this.fail('Missing closing "}"', open);
        return obj;
      }

      if (this.src[this.pos] === '}') {
        if (!braced) this.fail('Unexpected "}"');
        this.pos++;
        return obj;
      }

      this.parseMember(obj);
    }
  }

  private parseMember(obj: HoconObject): void {
    const keyStart = this.pos;
    const path = this.parseKey();

    // include "file"
    if (path.length === 1 && path[0] === 'include' && this.src[this.pos] !== '"') {
      const save = this.pos;
      this.skipInline();
      const quote = this.src[this.pos];
      if (quote === '"') {
        const file = this.readQuoted('"');
        const existing = obj.include;
        if (existing === undefined) obj.include = file;
        else if (Array.isArray(existing)) existing.push(file);
        else obj.include = [existing, file];
        return;
      }
      this.pos = save;
    }

    this.skipBlank();
    const ch = this.src[this.pos];
    let append = false;
    let value: unknown;

    // A dotted key nests its value path.length - 1 objects deeper.
    const extra = path.length - 1;
    if (this.depth + extra > TEXT_NESTING_LIMIT) {
      this.fail(`Nesting deeper than ${MAX_NESTING_DEPTH} levels`, keyStart);
    }
    this.depth += extra;
    if (ch === '{') {
      value = this.parseValue();
    } else {
      if (this.src.startsWith('+=', this.pos)) {
        append = true;
        this.pos += 2;
      } else if (ch === '=' || ch === ':') {
        this.pos++;
      } else {
        this.fail(`Expected "=", ":" or "{" after key "${path.join('.')}"`, keyStart);
      }

      this.skipInline();
      const next = this.src[this.pos];
      if (next === undefined || next === '\n' || next === '#' || this.src.startsWith('//', this.pos)) {
        // The value may start on the next line when it is an object or array.
        const save = this.pos;
        this.skipBlank();
        if (this.src[this.pos] !== '{' && this.src[this.pos] !== '[') {
          this.fail(`Missing value for key "${path.join('.')}"`, save);
        }
      }
      value = this.parseValue();
    }
    this.depth -= extra;

    if (value === undefined) return;

    let target = obj;
    for (const part of path.slice(0, -1)) {
      const child = target[part];
      if (isPlainObject(child)) {
        target = child;
      } else {
        const created: HoconObject = {};
        target[part] = created;
        target = created;
      }
    }

    const leaf = path[path.length - 1];
    const existing = target[leaf];

    if (append) {
      // HOCON: `a += x` is `a = ${?a} [x]`, so a value that is set must be an array.
      if (existing !== undefined && !Array.isArray(existing)) {
        const kind = existing === null ? 'null' : isPlainObject(existing) ? 'an object' : `a ${typeof existing}`;
        this.fail(`"${path.join('.')}" += needs an array, but "${path.join('.')}" is ${kind}`, keyStart);
      }
      target[leaf] = Array.isArray(existing) ? [...existing, value] : [value];
    } else if (isPlainObject(existing) && isPlainObject(value)) {
      mergeInto(existing, value);
    } else {
      target[leaf] = value;
    }
  }

  private parseKey(): string[] {
    const ch = this.src[this.pos];
    if (ch === '"' || ch === "'") return [this.readQuoted(ch)];

    const start = this.pos;
    while (this.pos < this.src.length && !/[\s=:{}\[\],"#+]/.test(this.src[this.pos])) this.pos++;
    const key = this.src.slice(start, this.pos);
    if (key === '') this.fail(`Expected a key but found "${ch}"`);
    const parts = key.split('.');
    // HOCON: an empty path element must be quoted ("a."".b"); a.b. or a..b is an error.
    if (parts.some((part) => part === '')) this.fail(`Empty path element in key "${key}"`, start);
    return parts;
  }

  private parseValue(): unknown {
    const ch = this.src[this.pos];
    if (ch === '{' || ch === '[') {
      const at = this.pos;
      this.enter(at);
      try {
        if (ch === '[') return this.parseArray();
        this.pos++;
        return this.parseMembers(true);
      } finally {
        this.depth--;
      }
    }
    return this.parseScalar();
  }

  private parseArray(): unknown[] {
    const open = this.pos;
    this.pos++;
    const items: unknown[] = [];

    for (;;) {
      this.skipSeparators();
      if (this.pos >= this.src.length) this.fail('Missing closing "]"', open);
      if (this.src[this.pos] === ']') {
        this.pos++;
        return items;
      }
      if (this.src[this.pos] === '}') this.fail('Unexpected "}" inside array');
      const value = this.parseValue();
      if (value !== undefined) items.push(value);
    }
  }

  /** A scalar: one or more pieces on the same line, concatenated. */
  private parseScalar(): unknown {
    const pieces: Piece[] = [];

    for (;;) {
      const gap = this.skipInline();
      const ch = this.src[this.pos];

      if (ch === undefined || ch === '\n' || ch === ',' || ch === '}' || ch === ']') break;
      if (ch === '#' || this.src.startsWith('//', this.pos)) break;
      if (this.src.startsWith('/*', this.pos)) {
        this.skipComment();
        continue;
      }

      if (this.src.startsWith('"""', this.pos)) {
        let end = this.src.indexOf('"""', this.pos + 3);
        if (end === -1) this.fail('Unterminated """ string');
        // Extra quotes before the closing """ belong to the string: """a""""" is a"".
        while (this.src[end + 3] === '"') end++;
        pieces.push({ kind: 'quoted', text: this.src.slice(this.pos + 3, end), gap });
        this.pos = end + 3;
      } else if (ch === '"' || ch === "'") {
        pieces.push({ kind: 'quoted', text: this.readQuoted(ch), gap });
      } else if (this.src.startsWith('${', this.pos)) {
        const end = this.src.indexOf('}', this.pos);
        if (end === -1) this.fail('Unterminated ${...} substitution');
        const inner = this.src.slice(this.pos + 2, end).trim();
        this.pos = end + 1;
        if (inner.startsWith('?')) {
          pieces.push({ kind: 'optional', text: this.env[inner.slice(1).trim()], gap });
        } else {
          pieces.push({ kind: 'substitution', text: '${' + inner + '}', gap });
        }
      } else {
        const start = this.pos;
        while (this.pos < this.src.length) {
          const c = this.src[this.pos];
          if (/[\s,}\]"]/.test(c) || this.src.startsWith('${', this.pos)) break;
          this.pos++;
        }
        if (this.pos === start) this.fail(`Unexpected "${ch}"`);
        pieces.push({ kind: 'unquoted', text: this.src.slice(start, this.pos), gap });
      }
    }

    // `${?NAME} fallback`: a set NAME in first position is the whole value.
    const first = pieces[0];
    if (first?.kind === 'optional' && first.text !== undefined) return typed(first.text);

    const present = pieces.filter(
      (piece): piece is Piece & { text: string } => piece.text !== undefined
    );
    if (present.length === 0) return undefined;

    if (present.length === 1) {
      const only = present[0];
      return only.kind === 'unquoted' || only.kind === 'optional' ? typed(only.text) : only.text;
    }

    return present.map((piece, index) => (index === 0 ? '' : piece.gap) + piece.text).join('');
  }

  private readQuoted(quote: string): string {
    const start = this.pos;
    this.pos++;
    let out = '';

    for (;;) {
      const ch = this.src[this.pos];
      if (ch === undefined || ch === '\n') this.fail('Unterminated string', start);
      this.pos++;

      if (ch === quote) return out;
      if (ch !== '\\') {
        out += ch;
        continue;
      }

      const esc = this.src[this.pos++];
      switch (esc) {
        case 'n': out += '\n'; break;
        case 't': out += '\t'; break;
        case 'r': out += '\r'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case '"': case "'": case '\\': case '/': out += esc; break;
        case 'u': {
          const hex = this.src.slice(this.pos, this.pos + 4);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            this.pos += 4;
          } else {
            // Kept as written (stored plans use it); reported so validate and execute show it.
            this.warnings?.push(`\\u not followed by 4 hex digits at line ${this.lineAt(this.pos - 2)}; kept as written`);
            out += '\\u';
          }
          break;
        }
        default:
          // Unknown escape (for example a regex "\d+"): keep it as written.
          out += '\\' + (esc ?? '');
      }
    }
  }
}

/**
 * Parse HOCON text into a plain object. Throws HoconSyntaxError with line and column.
 */
export function parseHoconText(text: string, options: HoconSyntaxOptions = {}): HoconObject {
  // No process.env fallback: a plan must never see the server environment.
  const root = new Reader(text.replace(/^﻿/, ''), options.env ?? {}, options.warnings).parseRoot();
  // Merged objects never nest deeper than their parts; this is a cheap safety net.
  checkNestingDepth(root, TEXT_NESTING_LIMIT);
  return root;
}
