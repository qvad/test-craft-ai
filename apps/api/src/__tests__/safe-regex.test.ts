import { describe, it, expect } from 'vitest';
import { safeRegex, safeRegexTest, safeRegexExec } from '../common/safe-regex.js';

describe('SafeRegex', () => {
  describe('safeRegex', () => {
    it('should allow simple safe regex patterns', () => {
      const regex = safeRegex('^[a-z]+$');
      expect(regex).toBeInstanceOf(RegExp);
      expect(regex.test('abc')).toBe(true);
      expect(regex.test('123')).toBe(false);
    });

    it('should allow regex with flags', () => {
      const regex = safeRegex('^[a-z]+$', 'i');
      expect(regex.test('ABC')).toBe(true);
    });

    it('should reject patterns that are too long', () => {
      const longPattern = 'a'.repeat(1025);
      expect(() => safeRegex(longPattern)).toThrow(/Regex pattern too long/);
    });

    it('should reject patterns with nested quantifiers (ReDoS)', () => {
      // (a+)+ is a classic ReDoS pattern
      expect(() => safeRegex('(a+)+')).toThrow(/contains nested quantifiers/);
      expect(() => safeRegex('(a*)*')).toThrow(/contains nested quantifiers/);
      expect(() => safeRegex('(a+)*')).toThrow(/contains nested quantifiers/);
      expect(() => safeRegex('(a*)+')).toThrow(/contains nested quantifiers/);
      expect(() => safeRegex('(a+){2,}')).toThrow(/contains nested quantifiers/);
    });

    it('should allow non-nested quantifiers', () => {
      expect(safeRegex('a+')).toBeInstanceOf(RegExp);
      expect(safeRegex('(a+)')).toBeInstanceOf(RegExp);
      expect(safeRegex('a+b+')).toBeInstanceOf(RegExp);
    });
  });

  describe('safeRegexTest', () => {
    it('should return true for matching safe patterns', () => {
      expect(safeRegexTest('^[0-9]+$', '123')).toBe(true);
    });

    it('should return false for non-matching safe patterns', () => {
      expect(safeRegexTest('^[0-9]+$', 'abc')).toBe(false);
    });

    it('should return false for dangerous patterns instead of throwing', () => {
      expect(safeRegexTest('(a+)+', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa!')).toBe(false);
    });
  });

  describe('safeRegexExec', () => {
    it('should return match result for safe patterns', () => {
      const result = safeRegexExec('(\\d+)', 'abc 123 def');
      expect(result).not.toBeNull();
      expect(result![0]).toBe('123');
    });

    it('should return null for non-matching safe patterns', () => {
      expect(safeRegexExec('\\d+', 'abc')).toBeNull();
    });

    it('should return null for dangerous patterns instead of throwing', () => {
      expect(safeRegexExec('(a+)+', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa!')).toBeNull();
    });
  });
});
