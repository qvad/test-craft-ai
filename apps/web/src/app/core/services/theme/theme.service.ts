import { Injectable, signal, computed, effect, inject, PLATFORM_ID } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { SettingsService } from '../settings/settings.service';
import {
  THEMES,
  ThemeDefinition,
  ThemeId,
  ThemeMode,
  ThemeSetting,
  getThemeDefinition,
  isThemeId,
  normalizeThemeSetting,
  resolveThemeSetting,
  SYSTEM_DARK_THEME,
  SYSTEM_LIGHT_THEME
} from './themes';

export type { ThemeId, ThemeSetting, ThemeMode, ThemeDefinition } from './themes';
export { THEMES } from './themes';

/** Stored preference (kept as `Theme` for existing imports). */
export type Theme = ThemeSetting;
/** Light/dark mode of the active theme. */
export type ResolvedTheme = ThemeMode;

/** Query parameter that selects a theme, e.g. `?theme=paper-ink` (used for screenshots). */
export const THEME_QUERY_PARAM = 'theme';

/**
 * Manages the colour theme.
 *
 * - Ten named themes (the Caddy dashboard palettes) plus 'system', which picks
 *   Editorial Gold or Paper & Ink from the OS light/dark preference.
 * - Persists the choice through SettingsService (localStorage).
 * - Applies html[data-theme="<id>"] and a .dark-mode / .light-mode class on
 *   <html> and <body>; PrimeNG's darkModeSelector is `.dark-mode`.
 * - Honours `?theme=<id|system>` on load and stores it.
 */
@Injectable({
  providedIn: 'root'
})
export class ThemeService {
  private readonly platformId = inject(PLATFORM_ID);
  private readonly settingsService = inject(SettingsService);
  private readonly isBrowser = isPlatformBrowser(this.platformId);

  /**
   * All selectable themes, in dashboard order. A getter, not a field: as a
   * field initializer it read `undefined` in the full `ng test` bundle
   * (chunk evaluation order), while a lazy read always sees the registry.
   */
  get themes(): readonly ThemeDefinition[] {
    return THEMES;
  }

  /** System preference for dark mode */
  private readonly systemPrefersDark = signal(this.getSystemPreference());

  /** Current theme setting (a theme id or 'system'). */
  readonly theme = computed<ThemeSetting>(() =>
    normalizeThemeSetting(this.settingsService.generalSettings().theme)
  );

  /** Concrete theme after resolving 'system'. */
  readonly activeTheme = computed<ThemeId>(() =>
    resolveThemeSetting(this.theme(), this.systemPrefersDark())
  );

  /** Definition (name, mode, swatches) of the active theme. */
  readonly activeDefinition = computed(() => getThemeDefinition(this.activeTheme()));

  /** Light or dark mode of the active theme. */
  readonly resolvedTheme = computed<ResolvedTheme>(() => this.activeDefinition().mode);

  /** Whether dark mode is active */
  readonly isDark = computed(() => this.resolvedTheme() === 'dark');

  /** Whether light mode is active */
  readonly isLight = computed(() => this.resolvedTheme() === 'light');

  constructor() {
    if (this.isBrowser) {
      try {
        const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
        mediaQuery.addEventListener('change', (e) => this.systemPrefersDark.set(e.matches));
      } catch {
        // matchMedia unavailable (old browsers, some test environments)
      }
      this.applyQueryParam();
    }

    effect(() => {
      this.applyTheme(this.activeTheme());
    });
  }

  /** Set the theme preference. Legacy 'light'/'dark' values are accepted and migrated. */
  setTheme(theme: ThemeSetting | 'light' | 'dark'): void {
    this.settingsService.updateGeneralSettings({ theme: normalizeThemeSetting(theme) });
  }

  /** Toggle between the dark default (Editorial Gold) and the light theme (Paper & Ink). */
  toggle(): void {
    this.setTheme(this.isDark() ? SYSTEM_LIGHT_THEME : SYSTEM_DARK_THEME);
  }

  /** Cycle through the themes in list order, then 'system'. */
  cycle(): void {
    const current = this.theme();
    if (current === 'system') {
      this.setTheme(THEMES[0].id);
      return;
    }
    const index = THEMES.findIndex((t) => t.id === current);
    this.setTheme(index >= THEMES.length - 1 ? 'system' : THEMES[index + 1].id);
  }

  private applyQueryParam(): void {
    try {
      const value = new URLSearchParams(window.location.search).get(THEME_QUERY_PARAM);
      if (value === 'system' || value === 'light' || value === 'dark' || isThemeId(value)) {
        this.setTheme(value);
      }
    } catch {
      // ignore malformed URLs
    }
  }

  private getSystemPreference(): boolean {
    if (!this.isBrowser) return true;
    try {
      return window.matchMedia('(prefers-color-scheme: dark)').matches;
    } catch {
      return true;
    }
  }

  private applyTheme(id: ThemeId): void {
    if (!this.isBrowser) return;

    const mode = getThemeDefinition(id).mode;
    const dark = mode === 'dark';
    const root = document.documentElement;
    root.setAttribute('data-theme', id);
    for (const el of [root, document.body]) {
      if (!el) continue;
      el.classList.toggle('dark-mode', dark);
      el.classList.toggle('light-mode', !dark);
    }
  }
}
