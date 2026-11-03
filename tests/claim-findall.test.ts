// `claim` (atomic CAS state transition) and `findAll` (sort + limit, no
// pagination) — repo-core's StandardRepo contract, the scenarios sqlitekit's
// claim suite and repo-core's findAll conformance use. Run against BOTH drivers.

import { describe, it, expect, beforeEach } from 'vitest';
import { eq, lt, or } from '@classytic/repo-core/filter';
import { openDatabase, type WebDatabase } from '../src/database.js';
import { defineStore } from '../src/schema/index.js';
import type { WebRepository } from '../src/repository/index.js';
import { createMemoryDriver } from '../src/driver/memory.js';
import { WebDbKeyMutationError } from '../src/errors/index.js';

interface Job {
  id: string;
  name: string;
  status: string;
  phase?: string;
  category?: string;
  count: number;
  paused?: boolean;
  retryAt?: number;
  version?: number;
  workerId?: string | null;
}

const jobs = defineStore<Job>({ name: 'jobs', keyPath: 'id', indexes: { byStatus: { keyPath: 'status' } } });

let seq = 0;
const makeDb = (kind: 'indexeddb' | 'memory'): Promise<WebDatabase> =>
  openDatabase({
    name: `claim-${kind}-${seq++}`,
    version: 1,
    stores: [jobs],
    ...(kind === 'memory' ? { driver: createMemoryDriver() } : {}),
  });

// repo-core types `ClaimTransition.where` as a flat record while documenting that kits
// compile portable Filter IR there too (sqlitekit, this kit) — cast until the type says so.
const ir = (f: unknown) => f as Record<string, unknown>;

const job = (id: string, extra: Partial<Job> = {}): Job => ({ id, name: id, status: 'pending', count: 0, ...extra });

for (const kind of ['indexeddb', 'memory'] as const) {
  describe(`[${kind}] claim — atomic CAS state transition`, () => {
    let repo: WebRepository<Job>;
    beforeEach(async () => {
      repo = (await makeDb(kind)).repository(jobs);
    });

    it('transitions from → to and returns the updated doc', async () => {
      await repo.create(job('j1'));
      const claimed = await repo.claim('j1', { from: 'pending', to: 'running' }, { workerId: 'w-1' });
      expect(claimed).toMatchObject({ id: 'j1', status: 'running', workerId: 'w-1' });
      expect((await repo.getById('j1'))?.status).toBe('running');
    });

    it('returns null when the state does not match `from`, or the id does not exist', async () => {
      await repo.create(job('j1', { status: 'done' }));
      expect(await repo.claim('j1', { from: 'pending', to: 'running' })).toBeNull();
      expect((await repo.getById('j1'))?.status).toBe('done');
      expect(await repo.claim('missing', { from: 'pending', to: 'running' })).toBeNull();
    });

    it('accepts an array `from` and a non-status field', async () => {
      await repo.create(job('j1', { phase: 'review' }));
      expect(await repo.claim('j1', { field: 'phase', from: ['draft', 'review'], to: 'live' })).toMatchObject({
        phase: 'live',
        status: 'pending',
      });
    });

    it('exactly one of many concurrent claims wins', async () => {
      await repo.create(job('j1'));
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => repo.claim('j1', { from: 'pending', to: 'running' }, { workerId: `w-${i}` })),
      );
      const winners = results.filter(Boolean);
      expect(winners).toHaveLength(1);
      expect((await repo.getById('j1'))?.workerId).toBe(winners[0]?.workerId);
    });

    describe('compound `where`', () => {
      it('skips paused docs (flat record)', async () => {
        await repo.create(job('j1', { paused: true }));
        expect(await repo.claim('j1', { from: 'pending', to: 'running', where: { paused: { $ne: true } } })).toBeNull();
        await repo.create(job('j2'));
        expect(await repo.claim('j2', { from: 'pending', to: 'running', where: { paused: { $ne: true } } })).not.toBeNull();
      });

      it('only fires when the retry timer elapsed (Filter IR)', async () => {
        await repo.create(job('j1', { retryAt: 2000 }));
        expect(await repo.claim('j1', { from: 'pending', to: 'running', where: ir(lt('retryAt', 1000)) })).toBeNull();
        expect(await repo.claim('j1', { from: 'pending', to: 'running', where: ir(lt('retryAt', 3000)) })).not.toBeNull();
      });

      it('AND-merges an $or predicate', async () => {
        await repo.create(job('j1', { category: 'b' }));
        const where = ir(or(eq('category', 'a'), eq('count', 0)));
        expect(await repo.claim('j1', { from: 'pending', to: 'running', where })).not.toBeNull();
      });

      it('canonical CAS keys win over duplicates in a flat `where`', async () => {
        await repo.create(job('j1'));
        expect(await repo.claim('j1', { from: 'pending', to: 'running', where: { status: 'done', id: 'other' } })).not.toBeNull();
      });

      it('a `from` mismatch still loses even when `where` holds', async () => {
        await repo.create(job('j1', { status: 'done' }));
        expect(await repo.claim('j1', { from: 'pending', to: 'running', where: { count: 0 } })).toBeNull();
      });
    });

    describe('patch shapes', () => {
      it('applies $set + $inc (versioned transition)', async () => {
        await repo.create(job('j1', { version: 3 }));
        expect(await repo.claim('j1', { from: 'pending', to: 'running' }, { $set: { workerId: 'w' }, $inc: { version: 1 } })).toMatchObject({
          status: 'running',
          workerId: 'w',
          version: 4,
        });
      });

      it('the transition wins over the patch on a key collision', async () => {
        await repo.create(job('j1'));
        expect(await repo.claim('j1', { from: 'pending', to: 'running' }, { status: 'wrong' })).toMatchObject({ status: 'running' });
        await repo.create(job('j2'));
        expect(await repo.claim('j2', { from: 'pending', to: 'running' }, { $set: { status: 'wrong' } })).toMatchObject({
          status: 'running',
        });
      });

      it('removes $unset fields and counts $inc from 0 when missing', async () => {
        await repo.create(job('j1', { workerId: 'w' }));
        const claimed = await repo.claim('j1', { from: 'pending', to: 'running' }, { $unset: { workerId: 1 }, $inc: { version: 1 } });
        expect(claimed).not.toHaveProperty('workerId');
        expect(claimed?.version).toBe(1);
      });

      it('throws on mixed operator + flat keys, and on unsupported operators', async () => {
        await repo.create(job('j1'));
        await expect(repo.claim('j1', { from: 'pending', to: 'running' }, { $set: { a: 1 }, workerId: 'w' } as never)).rejects.toThrow(
          /mixes operators/,
        );
        await expect(repo.claim('j1', { from: 'pending', to: 'running' }, { $push: { tags: 'x' } } as never)).rejects.toThrow(
          /not supported/,
        );
        expect((await repo.getById('j1'))?.status).toBe('pending');
      });

      it('refuses a patch that changes the primary key', async () => {
        await repo.create(job('j1'));
        await expect(repo.claim('j1', { from: 'pending', to: 'running' }, { id: 'j2' })).rejects.toThrow(WebDbKeyMutationError);
      });
    });
  });

  describe(`[${kind}] findAll — sort + limit`, () => {
    let repo: WebRepository<Job>;
    beforeEach(async () => {
      repo = (await makeDb(kind)).repository(jobs);
      for (const [name, category, count] of [
        ['s20', 'a', 20],
        ['s5', 'b', 5],
        ['s30', 'a', 30],
        ['s10', 'b', 10],
      ] as const) {
        await repo.create(job(name, { category, count }));
      }
    });
    const counts = (rows: Job[]) => rows.map((r) => r.count);

    it('sorts ascending and descending', async () => {
      expect(counts(await repo.findAll({}, { sort: { count: 1 } }))).toEqual([5, 10, 20, 30]);
      expect(counts(await repo.findAll({}, { sort: { count: -1 } }))).toEqual([30, 20, 10, 5]);
    });

    it('applies sort before limit', async () => {
      expect(counts(await repo.findAll({}, { sort: { count: -1 }, limit: 1 }))).toEqual([30]);
      expect(counts(await repo.findAll({}, { sort: { count: 1 }, limit: 2 }))).toEqual([5, 10]);
    });

    it('filters, then sorts and limits', async () => {
      expect((await repo.findAll(eq('category', 'b'), { sort: { count: -1 }, limit: 1 })).map((r) => r.name)).toEqual(['s10']);
    });

    it('sorts by several keys, object and string forms', async () => {
      expect((await repo.findAll({}, { sort: { category: 1, count: -1 } })).map((r) => r.name)).toEqual(['s30', 's20', 's10', 's5']);
      expect(counts(await repo.findAll({}, { sort: '-count', limit: 1 }))).toEqual([30]);
      expect((await repo.findAll({}, { sort: 'category,-count' })).map((r) => r.name)).toEqual(['s30', 's20', 's10', 's5']);
    });

    it('returns every match with no options', async () => {
      expect(await repo.findAll()).toHaveLength(4);
      expect(await repo.findAll({ status: 'pending' })).toHaveLength(4);
    });
  });
}
