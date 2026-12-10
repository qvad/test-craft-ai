import { ApplicationConfig, provideBrowserGlobalErrorListeners } from '@angular/core';
import { provideRouter } from '@angular/router';
import { provideHttpClient, withInterceptorsFromDi } from '@angular/common/http';
import { provideAnimationsAsync } from '@angular/platform-browser/animations/async';
import { providePrimeNG } from 'primeng/config';
import { definePreset } from '@primeng/themes';
import Aura from '@primeng/themes/aura';

import { routes } from './app.routes';
import { API_CONFIG, defaultApiConfig } from './core/services/api/api.config';

/**
 * A 50..950 scale built from one CSS variable, so PrimeNG follows whatever
 * html[data-theme] sets. 500 is the variable itself; lighter steps mix in
 * white, darker steps mix in black.
 */
function scaleOf(cssVar: string): Record<number, string> {
  const tint = (pct: number) => `color-mix(in srgb, var(${cssVar}) ${pct}%, white)`;
  const shade = (pct: number) => `color-mix(in srgb, var(${cssVar}) ${pct}%, black)`;
  return {
    50: tint(10),
    100: tint(20),
    200: tint(38),
    300: tint(58),
    400: tint(80),
    500: `var(${cssVar})`,
    600: shade(85),
    700: shade(70),
    800: shade(55),
    900: shade(42),
    950: shade(28)
  };
}

/**
 * Neutral scale between two theme variables: step 0 is `from`, 950 is `to`.
 * Light mode runs surface -> text, dark mode runs text -> app background, which
 * matches how Aura reads its surface palette in each scheme.
 */
function neutralScale(from: string, to: string): Record<number, string> {
  const steps = [0, 50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950];
  const out: Record<number, string> = {};
  for (const step of steps) {
    const pct = Math.round((step / 950) * 100);
    out[step] =
      pct === 0 ? `var(${from})` : pct === 100 ? `var(${to})` : `color-mix(in srgb, var(${to}) ${pct}%, var(${from}))`;
  }
  return out;
}

/** Tokens shared by both schemes: every colour PrimeNG paints comes from --tc-*. */
const themedScheme = {
  primary: {
    color: 'var(--tc-primary)',
    contrastColor: 'var(--tc-on-primary)',
    hoverColor: 'var(--tc-primary-hover)',
    activeColor: 'var(--tc-primary-active)'
  },
  highlight: {
    background: 'var(--tc-primary-soft)',
    focusBackground: 'color-mix(in srgb, var(--tc-primary) 24%, transparent)',
    color: 'var(--tc-text-primary)',
    focusColor: 'var(--tc-text-primary)'
  },
  mask: {
    background: 'rgba(0, 0, 0, 0.5)',
    color: 'var(--tc-text-secondary)'
  },
  formField: {
    background: 'var(--tc-bg-input)',
    disabledBackground: 'var(--tc-bg-raised)',
    filledBackground: 'var(--tc-bg-raised)',
    filledHoverBackground: 'var(--tc-bg-raised)',
    filledFocusBackground: 'var(--tc-bg-raised)',
    borderColor: 'var(--tc-border-dark)',
    hoverBorderColor: 'var(--tc-text-muted)',
    focusBorderColor: 'var(--tc-primary)',
    invalidBorderColor: 'var(--tc-danger)',
    color: 'var(--tc-text-primary)',
    disabledColor: 'var(--tc-text-disabled)',
    placeholderColor: 'var(--tc-text-muted)',
    invalidPlaceholderColor: 'var(--tc-danger)',
    floatLabelColor: 'var(--tc-text-muted)',
    floatLabelFocusColor: 'var(--tc-primary)',
    floatLabelActiveColor: 'var(--tc-text-muted)',
    floatLabelInvalidColor: 'var(--tc-danger)',
    iconColor: 'var(--tc-text-muted)',
    shadow: 'none'
  },
  text: {
    color: 'var(--tc-text-primary)',
    hoverColor: 'var(--tc-text-primary)',
    mutedColor: 'var(--tc-text-muted)',
    hoverMutedColor: 'var(--tc-text-secondary)'
  },
  content: {
    background: 'var(--tc-bg-surface)',
    hoverBackground: 'var(--tc-bg-hover)',
    borderColor: 'var(--tc-border)',
    color: 'var(--tc-text-primary)',
    hoverColor: 'var(--tc-text-primary)'
  },
  overlay: {
    select: {
      background: 'var(--tc-dropdown-bg)',
      borderColor: 'var(--tc-border)',
      color: 'var(--tc-text-primary)'
    },
    popover: {
      background: 'var(--tc-dropdown-bg)',
      borderColor: 'var(--tc-border)',
      color: 'var(--tc-text-primary)'
    },
    modal: {
      background: 'var(--tc-modal-bg)',
      borderColor: 'var(--tc-border)',
      color: 'var(--tc-text-primary)'
    }
  },
  list: {
    option: {
      focusBackground: 'var(--tc-bg-hover)',
      selectedBackground: '{highlight.background}',
      selectedFocusBackground: '{highlight.focus.background}',
      color: 'var(--tc-text-primary)',
      focusColor: 'var(--tc-text-primary)',
      selectedColor: '{highlight.color}',
      selectedFocusColor: '{highlight.focus.color}',
      icon: { color: 'var(--tc-text-muted)', focusColor: 'var(--tc-text-secondary)' }
    },
    optionGroup: { background: 'transparent', color: 'var(--tc-text-muted)' }
  },
  navigation: {
    item: {
      focusBackground: 'var(--tc-bg-hover)',
      activeBackground: 'var(--tc-bg-active)',
      color: 'var(--tc-text-primary)',
      focusColor: 'var(--tc-text-primary)',
      activeColor: 'var(--tc-text-primary)',
      icon: {
        color: 'var(--tc-text-muted)',
        focusColor: 'var(--tc-text-secondary)',
        activeColor: 'var(--tc-text-secondary)'
      }
    },
    submenuLabel: { background: 'transparent', color: 'var(--tc-text-muted)' },
    submenuIcon: {
      color: 'var(--tc-text-muted)',
      focusColor: 'var(--tc-text-secondary)',
      activeColor: 'var(--tc-text-secondary)'
    }
  }
};

/**
 * Theme-variable preset: PrimeNG's primary, surface and severity palettes point
 * at the --tc-* tokens in styles.css, so switching html[data-theme] recolours
 * every PrimeNG component without reloading.
 */
const TestCraftTheme = definePreset(Aura, {
  primitive: {
    // Severity palettes (success/warn/danger/info buttons, tags, messages, toasts).
    green: scaleOf('--tc-success'),
    emerald: scaleOf('--tc-success'),
    orange: scaleOf('--tc-warning'),
    amber: scaleOf('--tc-warning'),
    yellow: scaleOf('--tc-warning'),
    red: scaleOf('--tc-danger'),
    rose: scaleOf('--tc-danger'),
    sky: scaleOf('--tc-info'),
    blue: scaleOf('--tc-info')
  },
  semantic: {
    primary: scaleOf('--tc-primary'),
    focusRing: {
      width: '2px',
      style: 'solid',
      color: 'var(--tc-primary)',
      offset: '2px',
      shadow: 'none'
    },
    colorScheme: {
      light: {
        surface: neutralScale('--tc-bg-surface', '--tc-text-primary'),
        ...themedScheme
      },
      dark: {
        surface: neutralScale('--tc-text-primary', '--tc-bg-app'),
        ...themedScheme
      }
    }
  },
  components: {
    tooltip: {
      colorScheme: {
        light: { root: { background: 'var(--tc-tooltip-bg)', color: 'var(--tc-tooltip-text)' } },
        dark: { root: { background: 'var(--tc-tooltip-bg)', color: 'var(--tc-tooltip-text)' } }
      }
    }
  }
});

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideRouter(routes),
    provideHttpClient(withInterceptorsFromDi()),
    provideAnimationsAsync(),
    providePrimeNG({
      theme: {
        preset: TestCraftTheme,
        options: {
          darkModeSelector: '.dark-mode',
          cssLayer: false
        }
      },
      ripple: true
    }),
    { provide: API_CONFIG, useValue: defaultApiConfig }
  ]
};
