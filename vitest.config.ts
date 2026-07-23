import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // `fake-indexeddb/auto` installs indexedDB + IDB* globals so the real
    // IndexedDB driver runs unchanged under Node — no DOM env needed.
    environment: 'node',
    setupFiles: ['fake-indexeddb/auto'],
    include: ['tests/**/*.test.ts'],
  },
});
