// Runs the SAME suite against both drivers — the real IndexedDB driver (via
// fake-indexeddb, installed globally in vitest.config setupFiles) and the
// in-memory driver — proving the Repository behaves identically on each.
//
// Imports hit the src subpaths directly (no root barrel) — the same tree the
// package's `exports` map ships.

import { describe, it, expect, beforeEach } from 'vitest';
import { openDatabase, type WebDatabase } from '../src/database.js';
import { defineStore } from '../src/schema/index.js';
import type { WebRepository } from '../src/repository/index.js';
import { createMemoryDriver } from '../src/driver/memory.js';
import { WebDbKeyMutationError } from '../src/errors/index.js';
import { and, eq, gt, gte, lt } from '@classytic/repo-core/filter';

interface Rule {
  id: string;
  orgId: string;
  payee: string;
  account: string;
  amount: number;
}

const rules = defineStore<Rule>({
  name: 'rules',
  keyPath: 'id',
  indexes: { byOrg: { keyPath: 'orgId' }, byAmount: { keyPath: 'amount' } },
});

let dbSeq = 0;

function makeDb(kind: 'indexeddb' | 'memory'): Promise<WebDatabase> {
  return openDatabase({
    name: `test-${kind}-${dbSeq++}`,
    version: 1,
    stores: [rules],
    ...(kind === 'memory' ? { driver: createMemoryDriver() } : {}),
  });
}

for (const kind of ['indexeddb', 'memory'] as const) {
  describe(`WebRepository (${kind} driver)`, () => {
    let db: WebDatabase;
    let repo: WebRepository<Rule>;

    beforeEach(async () => {
      db = await makeDb(kind);
      repo = db.repository(rules);
    });

    it('create → getById round-trips; create rejects a duplicate key', async () => {
      await repo.create({ id: 'r1', orgId: 'o1', payee: 'BP', account: '449', amount: -84.5 });
      expect(await repo.getById('r1')).toMatchObject({ payee: 'BP', account: '449' });
      await expect(repo.create({ id: 'r1', orgId: 'o1', payee: 'dup', account: 'x', amount: 0 })).rejects.toThrow();
    });

    it('getById returns null on miss (documented convention)', async () => {
      expect(await repo.getById('nope')).toBeNull();
    });

    it('upsert inserts then replaces by key', async () => {
      await repo.upsert({ id: 'r1', orgId: 'o1', payee: 'BP', account: '449', amount: -10 });
      await repo.upsert({ id: 'r1', orgId: 'o1', payee: 'BP Fuel', account: '449', amount: -20 });
      expect(await repo.count()).toBe(1);
      expect(await repo.getById('r1')).toMatchObject({ payee: 'BP Fuel', amount: -20 });
    });

    it('update merges a patch and returns the doc; null on miss', async () => {
      await repo.upsert({ id: 'r1', orgId: 'o1', payee: 'BP', account: '449', amount: -10 });
      const updated = await repo.update('r1', { account: '420' });
      expect(updated).toMatchObject({ payee: 'BP', account: '420' });
      expect(await repo.update('ghost', { account: 'x' })).toBeNull();
    });

    it('serializes concurrent patches so one update cannot erase the other', async () => {
      await repo.upsert({ id: 'r1', orgId: 'o1', payee: 'BP', account: '449', amount: -10 });
      await Promise.all([
        repo.update('r1', { payee: 'BP Fuel' }),
        repo.update('r1', { account: '420' }),
      ]);
      expect(await repo.getById('r1')).toMatchObject({ payee: 'BP Fuel', account: '420' });
    });

    it('rejects primary-key mutation without creating a second document', async () => {
      await repo.upsert({ id: 'r1', orgId: 'o1', payee: 'BP', account: '449', amount: -10 });
      await expect(repo.update('r1', { id: 'r2' })).rejects.toBeInstanceOf(WebDbKeyMutationError);
      expect(await repo.getById('r1')).not.toBeNull();
      expect(await repo.getById('r2')).toBeNull();
      expect(await repo.count()).toBe(1);
    });

    it('rolls back every write when a transaction callback fails', async () => {
      await expect(
        db.transaction([rules], 'readwrite', async (tx) => {
          await tx.put('rules', { id: 'rolled-back', orgId: 'o1', payee: 'X', account: 'x', amount: 1 });
          throw new Error('stop');
        }),
      ).rejects.toThrow('stop');
      expect(await repo.getById('rolled-back')).toBeNull();
    });

    it('delete returns a result then null on the second call', async () => {
      await repo.upsert({ id: 'r1', orgId: 'o1', payee: 'BP', account: '449', amount: -10 });
      expect(await repo.delete('r1')).toMatchObject({ id: 'r1' });
      expect(await repo.delete('r1')).toBeNull();
    });

    it('find({ orgId }) resolves a custom index name through its keyPath', async () => {
      await repo.putMany([
        { id: 'a', orgId: 'o1', payee: 'BP', account: '449', amount: -1 },
        { id: 'b', orgId: 'o1', payee: 'Coles', account: '429', amount: -2 },
        { id: 'c', orgId: 'o2', payee: 'Woolies', account: '429', amount: -3 },
      ]);
      const o1 = await repo.find({ orgId: 'o1' });
      expect(o1.map((r) => r.id).sort()).toEqual(['a', 'b']);
    });

    it('find accepts the repo-core Filter IR (and/eq/gt)', async () => {
      await repo.putMany([
        { id: 'a', orgId: 'o1', payee: 'BP', account: '449', amount: -1 },
        { id: 'b', orgId: 'o1', payee: 'Coles', account: '429', amount: 50 },
      ]);
      const res = await repo.find(and(eq('orgId', 'o1'), gt('amount', 0)));
      expect(res.map((r) => r.id)).toEqual(['b']);
    });

    it('getAll sorts + paginates', async () => {
      await repo.putMany([
        { id: 'a', orgId: 'o1', payee: 'A', account: 'x', amount: 30 },
        { id: 'b', orgId: 'o1', payee: 'B', account: 'x', amount: 10 },
        { id: 'c', orgId: 'o1', payee: 'C', account: 'x', amount: 20 },
      ]);
      const page1 = (await repo.getAll({ sort: 'amount', page: 1, limit: 2 })) as Rule[];
      expect(page1.map((r) => r.amount)).toEqual([10, 20]);
      const desc = (await repo.getAll({ sort: '-amount', limit: 1 })) as Rule[];
      expect(desc[0]?.amount).toBe(30);
    });

    it('uses an indexed range with bounded ascending and descending pages', async () => {
      await repo.putMany([
        { id: 'a', orgId: 'o1', payee: 'A', account: 'x', amount: 10 },
        { id: 'b', orgId: 'o1', payee: 'B', account: 'x', amount: 20 },
        { id: 'c', orgId: 'o1', payee: 'C', account: 'x', amount: 30 },
        { id: 'd', orgId: 'o1', payee: 'D', account: 'x', amount: 40 },
      ]);
      const middle = await repo.getAll({ filters: and(gte('amount', 20), lt('amount', 40)), sort: 'amount', limit: 10 });
      expect(middle.map((row) => row.amount)).toEqual([20, 30]);
      const descending = await repo.getAll({ filters: gte('amount', 20), sort: '-amount', page: 2, limit: 2 });
      expect(descending.map((row) => row.amount)).toEqual([20]);
    });

    it('idField reflects the schema keyPath', () => {
      expect(repo.idField).toBe('id');
    });
  });
}

describe('WebDatabase durability helpers', () => {
  it('persist()/estimate() degrade gracefully when navigator.storage is absent', async () => {
    const db = await openDatabase({ name: `dur-${dbSeq++}`, version: 1, stores: [rules], driver: createMemoryDriver() });
    expect(await db.persist()).toBe(false);
    expect(await db.estimate()).toBeNull();
  });
});
