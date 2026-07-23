import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/database.js';
import { createIndexedDbDriver } from '../src/driver/indexeddb.js';
import { createMemoryDriver } from '../src/driver/memory.js';
import { WebDbMigrationError } from '../src/errors/index.js';
import { defineStore } from '../src/schema/index.js';

interface Item {
  id: string;
  name: string;
}

const itemsV1 = defineStore<Item>({ name: 'items', keyPath: 'id' });
const itemsV2 = defineStore<Item>({ name: 'items', keyPath: 'id', indexes: { byName: { keyPath: 'name' } } });

let sequence = 0;

for (const kind of ['indexeddb', 'memory'] as const) {
  describe(`schema migrations (${kind})`, () => {
    it('runs an explicit upgrade, preserves data, and creates the declared index', async () => {
      const name = `migration-${kind}-${sequence++}`;
      const driver = kind === 'memory' ? createMemoryDriver() : createIndexedDbDriver();
      const first = await openDatabase({ name, version: 1, stores: [itemsV1], driver });
      await first.repository(itemsV1).create({ id: 'one', name: 'Alpha' });
      first.close();

      const second = await openDatabase({
        name,
        version: 2,
        stores: [itemsV2],
        driver,
        migrations: {
          2: ({ schema }) => schema.createIndex('items', 'byName', { keyPath: 'name' }),
        },
      });
      expect(await second.repository(itemsV2).find({ name: 'Alpha' })).toEqual([{ id: 'one', name: 'Alpha' }]);
      second.close();
    });

    it('rejects a version upgrade with a missing migration', async () => {
      const name = `missing-migration-${kind}-${sequence++}`;
      const driver = kind === 'memory' ? createMemoryDriver() : createIndexedDbDriver();
      const first = await openDatabase({ name, version: 1, stores: [itemsV1], driver });
      first.close();
      await expect(openDatabase({ name, version: 2, stores: [itemsV2], driver })).rejects.toBeInstanceOf(WebDbMigrationError);
    });
  });
}
