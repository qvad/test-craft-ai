import { Injectable, signal, computed, effect } from '@angular/core';
import { ThemeSetting, DEFAULT_THEME, normalizeThemeSetting } from '../theme/themes';

/**
 * General application settings.
 */
export interface GeneralSettings {
  /** Theme preference: a theme id or 'system'. Legacy 'dark'/'light' are migrated on load. */
  theme: ThemeSetting;
}

/**
 * Execution settings.
 */
export interface ExecutionSettings {
  /** Stop the run at the first failed step (sent as plan.settings.stopOnError). */
  stopOnFailure: boolean;
}

/**
 * Complete application settings.
 */
export interface AppSettings {
  general: GeneralSettings;
  execution: ExecutionSettings;
}

const DEFAULT_SETTINGS: AppSettings = {
  general: {
    theme: DEFAULT_THEME
  },
  execution: {
    stopOnFailure: false
  }
};

const STORAGE_KEY = 'testcraft-settings';

/**
 * Browser-local user preferences, persisted to localStorage.
 * AI provider settings live on the API server (see AIApiService.status).
 */
@Injectable({
  providedIn: 'root'
})
export class SettingsService {
  private readonly _settings = signal<AppSettings>(this.loadSettings());

  readonly settings = this._settings.asReadonly();

  /** General settings */
  readonly generalSettings = computed(() => this._settings().general);

  /** Execution settings */
  readonly executionSettings = computed(() => this._settings().execution);

  constructor() {
    effect(() => {
      this.saveSettings(this._settings());
    });
  }

  /**
   * Updates general settings.
   */
  updateGeneralSettings(updates: Partial<GeneralSettings>): void {
    this._settings.update((s) => ({
      ...s,
      general: { ...s.general, ...updates }
    }));
  }

  /**
   * Updates execution settings.
   */
  updateExecutionSettings(updates: Partial<ExecutionSettings>): void {
    this._settings.update((s) => ({
      ...s,
      execution: { ...s.execution, ...updates }
    }));
  }

  /**
   * Resets all settings to defaults.
   */
  resetToDefaults(): void {
    this._settings.set({ ...DEFAULT_SETTINGS });
  }

  private loadSettings(): AppSettings {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as Partial<AppSettings>;
        return this.mergeSettings(DEFAULT_SETTINGS, parsed);
      }
    } catch (e) {
      console.warn('Failed to load settings:', e);
    }
    return { ...DEFAULT_SETTINGS };
  }

  private saveSettings(settings: AppSettings): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch (e) {
      console.warn('Failed to save settings:', e);
    }
  }

  /**
   * Merges saved settings with defaults. Fields removed from the app
   * (old AI provider keys, timeouts) are dropped.
   */
  private mergeSettings(defaults: AppSettings, saved: Partial<AppSettings>): AppSettings {
    return {
      general: {
        // Migrates legacy 'dark'/'light' and drops unknown ids.
        theme: normalizeThemeSetting(saved.general?.theme ?? defaults.general.theme)
      },
      execution: {
        stopOnFailure: saved.execution?.stopOnFailure === true
      }
    };
  }
}
