import { TestBed } from '@angular/core/testing';
import { SettingsService } from './settings.service';

describe('SettingsService', () => {
  let service: SettingsService;
  const STORAGE_KEY = 'testcraft-settings';

  beforeEach(() => {
    localStorage.clear();
    TestBed.configureTestingModule({});
    service = TestBed.inject(SettingsService);
  });

  afterEach(() => {
    localStorage.clear();
  });

  const reload = () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({});
    return TestBed.inject(SettingsService);
  };

  describe('defaults', () => {
    it('uses the default theme and does not stop on failure', () => {
      expect(service.generalSettings().theme).toBe('editorial-gold');
      expect(service.executionSettings()).toEqual({ stopOnFailure: false });
    });

    it('has no AI settings (AI is configured on the API server)', () => {
      expect(Object.keys(service.settings())).toEqual(['general', 'execution']);
    });
  });

  describe('updates', () => {
    it('updates stopOnFailure', () => {
      service.updateExecutionSettings({ stopOnFailure: true });
      expect(service.executionSettings().stopOnFailure).toBe(true);
    });

    it('updates the theme', () => {
      service.updateGeneralSettings({ theme: 'paper-ink' });
      expect(service.generalSettings().theme).toBe('paper-ink');
    });

    it('resetToDefaults restores defaults', () => {
      service.updateExecutionSettings({ stopOnFailure: true });
      service.updateGeneralSettings({ theme: 'paper-ink' });
      service.resetToDefaults();
      expect(service.executionSettings().stopOnFailure).toBe(false);
      expect(service.generalSettings().theme).toBe('editorial-gold');
    });
  });

  describe('persistence', () => {
    it('saves to localStorage and loads on the next start', () => {
      service.updateExecutionSettings({ stopOnFailure: true });
      TestBed.tick();
      expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).execution.stopOnFailure).toBe(true);
      expect(reload().executionSettings().stopOnFailure).toBe(true);
    });

    it('drops removed fields (old AI provider settings, timeouts) from saved data', () => {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          general: { theme: 'paper-ink', defaultTimeout: 45000 },
          ai: { provider: 'openai', openai: { apiKey: 'sk-old' } },
          execution: { stopOnFailure: true, maxThreads: 50 }
        })
      );
      const fresh = reload();
      expect(fresh.settings()).toEqual({ general: { theme: 'paper-ink' }, execution: { stopOnFailure: true } });
    });

    it('uses defaults for corrupted data', () => {
      localStorage.setItem(STORAGE_KEY, 'not json');
      expect(reload().executionSettings().stopOnFailure).toBe(false);
    });
  });

  describe('theme migration', () => {
    const loadWithTheme = (theme: unknown) => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ general: { theme } }));
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({});
      return TestBed.inject(SettingsService);
    };

    it("should migrate legacy 'dark' to editorial-gold", () => {
      expect(loadWithTheme('dark').generalSettings().theme).toBe('editorial-gold');
    });

    it("should migrate legacy 'light' to paper-ink", () => {
      expect(loadWithTheme('light').generalSettings().theme).toBe('paper-ink');
    });

    it("should keep 'system' and known theme ids", () => {
      expect(loadWithTheme('system').generalSettings().theme).toBe('system');
      expect(loadWithTheme('ember-glow').generalSettings().theme).toBe('ember-glow');
    });

    it('should fall back to the default for unknown theme values', () => {
      expect(loadWithTheme('neon-pink').generalSettings().theme).toBe('editorial-gold');
      expect(loadWithTheme(42).generalSettings().theme).toBe('editorial-gold');
    });

    it('should use defaults when localStorage throws', () => {
      const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('blocked');
      });
      try {
        TestBed.resetTestingModule();
        TestBed.configureTestingModule({});
        const fresh = TestBed.inject(SettingsService);
        expect(fresh.generalSettings().theme).toBe('editorial-gold');
      } finally {
        spy.mockRestore();
      }
    });
  });

});
