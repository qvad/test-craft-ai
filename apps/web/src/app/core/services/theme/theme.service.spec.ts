import { TestBed } from '@angular/core/testing';
import { ThemeService, THEMES } from './theme.service';
import { normalizeThemeSetting, resolveThemeSetting } from './themes';

const STORAGE_KEY = 'testcraft-settings';

function stubMatchMedia(prefersDark: boolean): () => void {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) =>
    ({
      matches: query.includes('dark') ? prefersDark : !prefersDark,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false
    }) as MediaQueryList) as typeof window.matchMedia;
  return () => (window.matchMedia = original);
}

function createService(): ThemeService {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({});
  const service = TestBed.inject(ThemeService);
  TestBed.tick();
  return service;
}

describe('ThemeService', () => {
  beforeEach(() => {
    localStorage.clear();
    window.history.replaceState(null, '', '/');
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.className = '';
    document.body.className = '';
  });

  afterEach(() => {
    localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  it('should expose the ten dashboard themes in order', () => {
    const service = createService();
    expect(service.themes.map((t) => t.id)).toEqual([
      'editorial-gold',
      'copper-brutalist',
      'forest-terminal',
      'oxblood-salon',
      'paper-ink',
      'noir-hairline',
      'olive-workbench',
      'sandstone-soft',
      'swiss-mono-grid',
      'ember-glow'
    ]);
    expect(THEMES.filter((t) => t.mode === 'light').map((t) => t.id)).toEqual(['paper-ink']);
    for (const t of THEMES) {
      expect(t.swatches.length).toBe(4);
      expect(t.name.length).toBeGreaterThan(0);
    }
  });

  it('should default to editorial-gold and apply data-theme + dark-mode', () => {
    const service = createService();
    expect(service.theme()).toBe('editorial-gold');
    expect(service.activeTheme()).toBe('editorial-gold');
    expect(service.isDark()).toBe(true);
    expect(document.documentElement.getAttribute('data-theme')).toBe('editorial-gold');
    expect(document.documentElement.classList.contains('dark-mode')).toBe(true);
    expect(document.body.classList.contains('dark-mode')).toBe(true);
    expect(document.documentElement.classList.contains('light-mode')).toBe(false);
  });

  it('should switch to paper-ink with light-mode classes', () => {
    const service = createService();
    service.setTheme('paper-ink');
    TestBed.tick();
    expect(service.resolvedTheme()).toBe('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('paper-ink');
    expect(document.documentElement.classList.contains('light-mode')).toBe(true);
    expect(document.body.classList.contains('light-mode')).toBe(true);
    expect(document.documentElement.classList.contains('dark-mode')).toBe(false);
  });

  it('should persist the theme through settings storage', () => {
    const service = createService();
    service.setTheme('ember-glow');
    TestBed.tick();
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY)!);
    expect(saved.general.theme).toBe('ember-glow');

    const reloaded = createService();
    expect(reloaded.theme()).toBe('ember-glow');
  });

  it('should migrate legacy setTheme values', () => {
    const service = createService();
    service.setTheme('light');
    expect(service.theme()).toBe('paper-ink');
    service.setTheme('dark');
    expect(service.theme()).toBe('editorial-gold');
  });

  it('should migrate legacy stored values', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ general: { theme: 'light' } }));
    expect(createService().activeTheme()).toBe('paper-ink');
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ general: { theme: 'dark' } }));
    expect(createService().activeTheme()).toBe('editorial-gold');
  });

  describe('system', () => {
    let restore: () => void;
    afterEach(() => restore?.());

    it('should resolve to editorial-gold when the OS prefers dark', () => {
      restore = stubMatchMedia(true);
      const service = createService();
      service.setTheme('system');
      TestBed.tick();
      expect(service.activeTheme()).toBe('editorial-gold');
      expect(document.documentElement.getAttribute('data-theme')).toBe('editorial-gold');
    });

    it('should resolve to paper-ink when the OS prefers light', () => {
      restore = stubMatchMedia(false);
      const service = createService();
      service.setTheme('system');
      TestBed.tick();
      expect(service.activeTheme()).toBe('paper-ink');
      expect(document.documentElement.classList.contains('light-mode')).toBe(true);
    });
  });

  it('should toggle between editorial-gold and paper-ink', () => {
    const service = createService();
    service.setTheme('ember-glow');
    service.toggle();
    expect(service.theme()).toBe('paper-ink');
    service.toggle();
    expect(service.theme()).toBe('editorial-gold');
  });

  it('should cycle through all themes and then system', () => {
    const service = createService();
    const seen: string[] = [service.theme()];
    for (let i = 0; i < THEMES.length; i++) {
      service.cycle();
      seen.push(service.theme());
    }
    expect(seen.slice(0, THEMES.length)).toEqual(THEMES.map((t) => t.id));
    expect(seen[THEMES.length]).toBe('system');
    service.cycle();
    expect(service.theme()).toBe('editorial-gold');
  });

  describe('?theme= query parameter', () => {
    it('should apply and persist a valid theme id', () => {
      window.history.replaceState(null, '', '/?theme=ember-glow');
      const service = createService();
      expect(service.theme()).toBe('ember-glow');
      expect(document.documentElement.getAttribute('data-theme')).toBe('ember-glow');
    });

    it('should ignore unknown values', () => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ general: { theme: 'forest-terminal' } }));
      window.history.replaceState(null, '', '/?theme=not-a-theme');
      const service = createService();
      expect(service.theme()).toBe('forest-terminal');
    });
  });

  describe('helpers', () => {
    it('normalizeThemeSetting maps legacy and unknown values', () => {
      expect(normalizeThemeSetting('dark')).toBe('editorial-gold');
      expect(normalizeThemeSetting('light')).toBe('paper-ink');
      expect(normalizeThemeSetting('system')).toBe('system');
      expect(normalizeThemeSetting('noir-hairline')).toBe('noir-hairline');
      expect(normalizeThemeSetting(undefined)).toBe('editorial-gold');
      expect(normalizeThemeSetting('x')).toBe('editorial-gold');
    });

    it('resolveThemeSetting resolves system from the OS preference', () => {
      expect(resolveThemeSetting('system', true)).toBe('editorial-gold');
      expect(resolveThemeSetting('system', false)).toBe('paper-ink');
      expect(resolveThemeSetting('swiss-mono-grid', false)).toBe('swiss-mono-grid');
    });
  });
});
