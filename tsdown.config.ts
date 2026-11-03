import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    database: 'src/database.ts',
    'repository/index': 'src/repository/index.ts',
    'driver/index': 'src/driver/index.ts',
    'driver/indexeddb': 'src/driver/indexeddb.ts',
    'driver/memory': 'src/driver/memory.ts',
    'schema/index': 'src/schema/index.ts',
    'filter/index': 'src/filter/index.ts',
    'errors/index': 'src/errors/index.ts',
    'cache/index': 'src/cache/index.ts',
    'idempotency/index': 'src/idempotency/index.ts',
  },
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  fixedExtension: true,
  dts: true,
  clean: true,
  unbundle: true,
  sourcemap: false,
  // REGEX, never bare strings: a string matches only the EXACT specifier and misses every
  // subpath — and repo-core is subpath-only here (`/cache`, `/filter`, `/repository`), so
  // the string matched NOTHING and the `peerDependencies` declaration was doing all the
  // externalizing. Falsified in ../mongokit/tsdown.config.ts. Inlining a sibling ships two
  // copies of a stateful kernel in one process (a correctness bug, not a size regression),
  // and the violating build still prints `✔ Build complete`.
  deps: { neverBundle: [/^@classytic\//, /^@spinekit\//] },
  outputOptions: {
    preserveModulesRoot: 'src',
  },
});
