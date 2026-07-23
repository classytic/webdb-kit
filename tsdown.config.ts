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
  },
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  fixedExtension: true,
  dts: true,
  clean: true,
  unbundle: true,
  sourcemap: false,
  deps: { neverBundle: ['@classytic/repo-core'] },
  outputOptions: {
    preserveModulesRoot: 'src',
  },
});
