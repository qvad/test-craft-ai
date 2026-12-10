import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Stop Vite from walking up to a PostCSS config outside this repo.
  css: { postcss: {} },
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        'node_modules/',
        'dist/',
        '**/*.d.ts',
        '**/*.test.ts',
        '**/types.ts',
      ],
    },
    testTimeout: 30000,
  },
});
