/**
 * Condition evaluator for controller nodes (if-controller).
 *
 * Evaluates a small comparison grammar without eval():
 *   expr    := and ('||' and)*
 *   and     := unary ('&&' unary)*
 *   unary   := '!' unary | operand (OP operand)?
 *   OP      := === | !== | == | != | >= | <= | > | <
 *   operand := "string" | 'string' | number | true | false | null | bareword
 *
 * `${name}` references are replaced from `context` first. A JMeter-style
 * `${__javaScript(...)}` wrapper is unwrapped and its body evaluated with
 * the same grammar. Anything outside the grammar throws.
 */

const OPERATORS = ['===', '!==', '==', '!=', '>=', '<=', '>', '<'] as const;
type Operator = (typeof OPERATORS)[number];

type Token =
  | { kind: 'value'; value: string | number | boolean | null }
  | { kind: 'op'; op: Operator }
  | { kind: 'and' | 'or' | 'not' };

const JS_WRAPPER = /^\$\{__(?:javaScript|groovy|jexl[23]?)\(([\s\S]*)\)\}$/;

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const end = input.indexOf(ch, i + 1);
      if (end === -1) throw new Error(`Unterminated string in condition: ${input}`);
      tokens.push({ kind: 'value', value: input.slice(i + 1, end) });
      i = end + 1;
      continue;
    }

    if (input.startsWith('&&', i)) {
      tokens.push({ kind: 'and' });
      i += 2;
      continue;
    }

    if (input.startsWith('||', i)) {
      tokens.push({ kind: 'or' });
      i += 2;
      continue;
    }

    const op = OPERATORS.find(candidate => input.startsWith(candidate, i));
    if (op) {
      tokens.push({ kind: 'op', op });
      i += op.length;
      continue;
    }

    if (ch === '!') {
      tokens.push({ kind: 'not' });
      i++;
      continue;
    }

    // Bare word: runs to whitespace or the next operator character.
    let end = i;
    while (end < input.length && !/[\s!=<>&|"']/.test(input[end])) end++;
    if (end === i) throw new Error(`Unexpected "${ch}" in condition: ${input}`);
    tokens.push({ kind: 'value', value: parseBareWord(input.slice(i, end)) });
    i = end;
  }

  return tokens;
}

function parseBareWord(word: string): string | number | boolean | null {
  if (word === 'true') return true;
  if (word === 'false') return false;
  if (word === 'null' || word === 'undefined') return null;
  if (word !== '' && !Number.isNaN(Number(word))) return Number(word);
  return word;
}

function truthy(value: string | number | boolean | null): boolean {
  if (typeof value === 'string') {
    return !['', 'false', '0', 'null', 'undefined'].includes(value.trim().toLowerCase());
  }
  return Boolean(value);
}

function compare(
  left: string | number | boolean | null,
  op: Operator,
  right: string | number | boolean | null
): boolean {
  const bothNumeric =
    left !== null && right !== null && left !== '' && right !== '' &&
    typeof left !== 'boolean' && typeof right !== 'boolean' &&
    !Number.isNaN(Number(left)) && !Number.isNaN(Number(right));

  const a = bothNumeric ? Number(left) : String(left);
  const b = bothNumeric ? Number(right) : String(right);

  switch (op) {
    case '==':
    case '===':
      return a === b;
    case '!=':
    case '!==':
      return a !== b;
    case '>':
      return a > b;
    case '<':
      return a < b;
    case '>=':
      return a >= b;
    case '<=':
      return a <= b;
  }
}

function substitute(input: string, context: Record<string, unknown>): string {
  return input.replace(/\$\{([A-Za-z_][\w.-]*)\}/g, (match, name: string) =>
    context[name] !== undefined ? String(context[name]) : match
  );
}

/**
 * Evaluate a condition to a boolean. Throws on syntax the grammar does not cover.
 */
export function evaluateCondition(
  condition: unknown,
  context: Record<string, unknown> = {}
): boolean {
  if (typeof condition === 'boolean') return condition;
  if (typeof condition === 'number') return condition !== 0;
  if (typeof condition !== 'string') return false;

  let source = condition.trim();
  const wrapped = JS_WRAPPER.exec(source);
  if (wrapped) source = wrapped[1];
  source = substitute(source, context);

  const tokens = tokenize(source);
  if (tokens.length === 0) return false;
  let position = 0;

  const parseUnary = (): boolean => {
    const token = tokens[position];
    if (!token) throw new Error(`Incomplete condition: ${condition}`);

    if (token.kind === 'not') {
      position++;
      return !parseUnary();
    }

    if (token.kind !== 'value') throw new Error(`Expected a value in condition: ${condition}`);
    position++;

    const next = tokens[position];
    if (next?.kind !== 'op') return truthy(token.value);

    const right = tokens[position + 1];
    if (right?.kind !== 'value') throw new Error(`Expected a value after ${next.op}: ${condition}`);
    position += 2;
    return compare(token.value, next.op, right.value);
  };

  const parseAnd = (): boolean => {
    let result = parseUnary();
    while (tokens[position]?.kind === 'and') {
      position++;
      const right = parseUnary();
      result = result && right;
    }
    return result;
  };

  const parseOr = (): boolean => {
    let result = parseAnd();
    while (tokens[position]?.kind === 'or') {
      position++;
      const right = parseAnd();
      result = result || right;
    }
    return result;
  };

  const result = parseOr();
  if (position < tokens.length) throw new Error(`Unsupported condition syntax: ${condition}`);
  return result;
}
