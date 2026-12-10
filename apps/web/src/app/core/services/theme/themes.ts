/**
 * Theme registry. The ten palettes come from the self-hosted Caddy dashboard
 * (/var/www/dashboard/themes/01..10); their full token sets live in styles.css
 * under html[data-theme="<id>"]. Keep ids in sync with that file and with the
 * pre-paint script in index.html.
 */

export type ThemeId =
  | 'editorial-gold'
  | 'copper-brutalist'
  | 'forest-terminal'
  | 'oxblood-salon'
  | 'paper-ink'
  | 'noir-hairline'
  | 'olive-workbench'
  | 'sandstone-soft'
  | 'swiss-mono-grid'
  | 'ember-glow';

/** Stored preference: a concrete theme or 'system' (follow the OS light/dark setting). */
export type ThemeSetting = ThemeId | 'system';

export type ThemeMode = 'light' | 'dark';

export interface ThemeDefinition {
  id: ThemeId;
  name: string;
  mode: ThemeMode;
  /** Preview colours for pickers: [app background, surface, accent, text]. */
  swatches: readonly [string, string, string, string];
}

export const DEFAULT_THEME: ThemeId = 'editorial-gold';
/** Theme used by 'system' when the OS prefers dark. */
export const SYSTEM_DARK_THEME: ThemeId = 'editorial-gold';
/** Theme used by 'system' when the OS prefers light. */
export const SYSTEM_LIGHT_THEME: ThemeId = 'paper-ink';

export const THEMES: readonly ThemeDefinition[] = [
  { id: 'editorial-gold', name: 'Editorial Gold', mode: 'dark', swatches: ['#161719', '#1e2022', '#c4a27a', '#e6e4e0'] },
  { id: 'copper-brutalist', name: 'Copper Brutalist', mode: 'dark', swatches: ['#181412', '#201a17', '#c96f4e', '#f0e8e0'] },
  { id: 'forest-terminal', name: 'Forest Terminal', mode: 'dark', swatches: ['#121714', '#1a211c', '#8fbf9a', '#dfe8dd'] },
  { id: 'oxblood-salon', name: 'Oxblood Salon', mode: 'dark', swatches: ['#1a1313', '#241a19', '#c2846c', '#ece0da'] },
  { id: 'paper-ink', name: 'Paper & Ink', mode: 'light', swatches: ['#f4eee3', '#fbf6ee', '#9a4a32', '#26221d'] },
  { id: 'noir-hairline', name: 'Noir Hairline', mode: 'dark', swatches: ['#0e0e10', '#151517', '#d9c37e', '#f2f2f2'] },
  { id: 'olive-workbench', name: 'Olive Workbench', mode: 'dark', swatches: ['#161810', '#1f2318', '#b0a46c', '#e4e5d8'] },
  { id: 'sandstone-soft', name: 'Sandstone Soft', mode: 'dark', swatches: ['#1e1a15', '#27221c', '#d9a47f', '#ede4d6'] },
  { id: 'swiss-mono-grid', name: 'Swiss Mono Grid', mode: 'dark', swatches: ['#141416', '#1b1b1e', '#d1a153', '#e9e9ea'] },
  { id: 'ember-glow', name: 'Ember Glow', mode: 'dark', swatches: ['#191310', '#221b16', '#e0703a', '#f0e6da'] }
];

const THEME_IDS = new Set<string>(THEMES.map((t) => t.id));

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && THEME_IDS.has(value);
}

export function getThemeDefinition(id: ThemeId): ThemeDefinition {
  return THEMES.find((t) => t.id === id) ?? THEMES[0];
}

/**
 * Normalises any stored or requested value to a ThemeSetting.
 * Legacy values: 'dark' -> editorial-gold, 'light' -> paper-ink.
 * Unknown values fall back to the default theme.
 */
export function normalizeThemeSetting(value: unknown): ThemeSetting {
  if (value === 'system') return 'system';
  if (value === 'dark') return SYSTEM_DARK_THEME;
  if (value === 'light') return SYSTEM_LIGHT_THEME;
  if (isThemeId(value)) return value;
  return DEFAULT_THEME;
}

/** Resolves a setting to a concrete theme, given the OS preference. */
export function resolveThemeSetting(setting: ThemeSetting, systemPrefersDark: boolean): ThemeId {
  if (setting === 'system') return systemPrefersDark ? SYSTEM_DARK_THEME : SYSTEM_LIGHT_THEME;
  return setting;
}
