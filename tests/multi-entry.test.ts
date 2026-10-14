// Equality on an ARRAY field matches when any element equals the value (MongoDB semantics) —
// what a `multiEntry` index answers. The in-memory re-check must agree with the index, or a
// lookup by one of several codes (barcode, SKU, case code) finds nothing on either driver.

import { beforeEach, describe, expect, it } from 'vitest';
import { anyOf, eq } from '@classytic/repo-core/filter';
import { openDatabase, type WebDatabase } from '../src/database.js';
import { createMemoryDriver } from '../src/driver/memory.js';
import type { WebRepository } from '../src/repository/index.js';
import { defineStore } from '../src/schema/index.js';

// Flat-record filters are typed by the field's own type (`string[]`); element equality is the runtime contract under test.
const flat = (record: Record<string, unknown>) => record as never;

interface Item {
  id: string;
  name: string;
  codes: string[];
}

const items = defineStore<Item>({
  name: 'items',
  keyPath: 'id',
  indexes: { byCode: { keyPath: 'codes', multiEntry: true } },
});

let seq = 0;

for (const kind of ['indexeddb', 'memory'] as const) {
  describe(`multiEntry equality (${kind} driver)`, () => {
    let db: WebDatabase;
    let repo: WebRepository<Item>;

    beforeEach(async () => {
      db = await openDatabase({
        name: `multi-${kind}-${seq++}`,
        version: 1,
        stores: [items],
        ...(kind === 'memory' ? { driver: createMemoryDriver() } : {}),
      });
      repo = db.repository(items);
      await repo.create({ id: 'cup', name: 'Cup', codes: ['sku:CUP-1', 'barcode:0200000000011'] });
      await repo.create({ id: 'plate', name: 'Plate', codes: ['sku:PLATE-1'] });
    });

    it('finds a record by ANY one of its codes — flat record form', async () => {
      expect((await repo.getAll({ filters: flat({ codes: 'barcode:0200000000011' }) })).map((d) => d.id)).toEqual(['cup']);
      expect((await repo.getAll({ filters: flat({ codes: 'sku:CUP-1' }) })).map((d) => d.id)).toEqual(['cup']);
    });

    it('finds by code through the Filter IR, and $in / $ne agree', async () => {
      expect((await repo.getAll({ filters: eq('codes', 'sku:PLATE-1') })).map((d) => d.id)).toEqual(['plate']);
      expect((await repo.getAll({ filters: anyOf('codes', ['sku:PLATE-1', 'nope']) })).map((d) => d.id)).toEqual(['plate']);
      expect((await repo.getAll({ filters: flat({ codes: { $ne: 'sku:CUP-1' } }) })).map((d) => d.id)).toEqual(['plate']);
    });

    it('a code no record carries matches nothing', async () => {
      expect(await repo.getAll({ filters: flat({ codes: 'sku:MISSING' }) })).toEqual([]);
    });
  });
}
