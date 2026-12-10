import { describe, it, expect } from 'vitest';
import { evaluateCondition } from '../common/condition.js';

describe('evaluateCondition', () => {
  it.each([
    ['inactive == "active"', false],
    ['active == "active"', true],
    ['"active" == "active"', true],
    ['15 > 10', true],
    ['5 > 10', false],
    ['10 >= 10', true],
    ['9 < 10 && 2 != 3', true],
    ['9 > 10 || 2 == 2', true],
    ['!true', false],
    ['true', true],
    ['false', false],
    ['0', false],
    ['', false],
  ])('%s -> %s', (condition, expected) => {
    expect(evaluateCondition(condition)).toBe(expected);
  });

  it('substitutes ${name} from the context', () => {
    expect(evaluateCondition('${status} == "active"', { status: 'active' })).toBe(true);
    expect(evaluateCondition('"${status}" == "active"', { status: 'inactive' })).toBe(false);
  });

  it('unwraps ${__javaScript(...)}', () => {
    expect(evaluateCondition('${__javaScript(${value} > 10)}', { value: 15 })).toBe(true);
    expect(evaluateCondition('${__javaScript(${value} > 10)}', { value: 5 })).toBe(false);
  });

  it('accepts booleans and numbers', () => {
    expect(evaluateCondition(true)).toBe(true);
    expect(evaluateCondition(0)).toBe(false);
  });

  it('throws on syntax outside the grammar', () => {
    expect(() => evaluateCondition('1 == ')).toThrow();
    expect(() => evaluateCondition('"open')).toThrow();
  });
});
