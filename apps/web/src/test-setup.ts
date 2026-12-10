// Loaded before every spec (angular.json -> test.options.setupFiles).
// zone.js is loaded for tests only (angular.json -> build.configurations.test.polyfills)
// so fakeAsync()/tick() work; the shipped app stays zoneless.
// This patch runs the global describe/it/beforeEach inside the ProxyZone that fakeAsync needs.
import 'zone.js/plugins/vitest-patch';

// jsdom has no matchMedia; ThemeService reads it at construction.
if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

// jsdom has no ResizeObserver; PrimeNG components create one.
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as unknown as typeof ResizeObserver;
}
