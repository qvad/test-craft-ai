import { describe, it, expect } from 'vitest';
import { maskSensitiveData } from '../common/logger.js';

describe('Logger utilities', () => {
  describe('maskSensitiveData', () => {
    it('should mask passwords in strings', () => {
      expect(maskSensitiveData('password=1234')).toContain('***MASKED***');
      expect(maskSensitiveData('password: 1234')).toContain('***MASKED***');
      expect(maskSensitiveData('password="1234"')).toContain('***MASKED***');
      expect(maskSensitiveData('password=\'1234\'')).toContain('***MASKED***');
    });

    it('should mask API keys and tokens in strings', () => {
      expect(maskSensitiveData('api_key=sk-1234')).toContain('***MASKED***');
      expect(maskSensitiveData('token=abcdefg')).toContain('***MASKED***');
      expect(maskSensitiveData('Bearer abcdefg')).toContain('***MASKED***');
    });

    it('should mask credentials in URLs', () => {
      expect(maskSensitiveData('postgres://user:password@localhost:5432/db')).toBe('postgres://user:***MASKED***@localhost:5432/db');
    });

    it('should mask AWS keys', () => {
      expect(maskSensitiveData('Your key is AKIA1234567890ABCDEF')).toContain('***AWS_KEY_MASKED***');
    });

    it('should mask sensitive keys in objects', () => {
      const obj = {
        password: '123',
        secret: 'abc',
        token: 'def',
        apikey: 'ghi',
        api_key: 'jkl',
        authorization: 'Bearer mno',
        safe: 'pqr'
      };
      const masked = maskSensitiveData(obj) as any;
      expect(masked.password).toBe('***MASKED***');
      expect(masked.secret).toBe('***MASKED***');
      expect(masked.token).toBe('***MASKED***');
      expect(masked.apikey).toBe('***MASKED***');
      expect(masked.api_key).toBe('***MASKED***');
      expect(masked.authorization).toBe('***MASKED***');
      expect(masked.safe).toBe('pqr');
    });

    it('should mask sensitive keys case-insensitively in objects', () => {
      const obj = { Password: '123' };
      const masked = maskSensitiveData(obj) as any;
      expect(masked.Password).toBe('***MASKED***');
    });

    it('should recursively mask objects', () => {
      const obj = {
        nested: {
          password: '123'
        }
      };
      const masked = maskSensitiveData(obj) as any;
      expect(masked.nested.password).toBe('***MASKED***');
    });

    it('should mask arrays', () => {
      const arr = ['password=123', { secret: 'abc' }];
      const masked = maskSensitiveData(arr) as any[];
      expect(masked[0]).toContain('***MASKED***');
      expect(masked[1].secret).toBe('***MASKED***');
    });

    it('should return null or non-object values as is', () => {
      expect(maskSensitiveData(null)).toBe(null);
      expect(maskSensitiveData(123)).toBe(123);
      expect(maskSensitiveData(true)).toBe(true);
    });
  });
});
