// repo-core's IdempotencyClaimStore contract on IndexedDB — the same conformance suite
// mongokit runs (its concurrency cases are the ones that matter), on BOTH drivers.

import { runIdempotencyStoreConformance } from '@classytic/repo-core/testing';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/database.js';
import { createMemoryDriver } from '../src/driver/memory.js';
import { createIdempotencyStore, idempotencyClaims } from '../src/idempotency/index.js';

let seq = 0;
const open = (kind: 'indexeddb' | 'memory') =>
  openDatabase({
    name: `idem-${kind}-${seq++}`,
    version: 1,
    stores: [idempotencyClaims],
    ...(kind === 'memory' ? { driver: createMemoryDriver() } : {}),
  });

for (const kind of ['indexeddb', 'memory'] as const) {
  describe(`[${kind}] webdb-kit/idempotency conformance`, () => {
    runIdempotencyStoreConformance({ createStore: async () => createIdempotencyStore(await open(kind)) });
  });
}

describe('retention', () => {
  it('a claim past its retention reads as absent, and its key can be claimed again', async () => {
    let t = 1_000;
    const store = createIdempotencyStore(await open('indexeddb'), { retentionMs: 100, now: () => t });
    const claim = {
      identity: { operation: 'op', key: 'k' },
      requestFingerprint: 'f',
      state: 'succeeded' as const,
      leaseToken: 'L',
      leaseExpiresAt: new Date(2_000),
      createdAt: new Date(1_000),
      attempts: 1,
    };
    expect(await store.insert(claim)).toBe(true);
    expect(await store.insert(claim)).toBe(false);
    t = 1_200;
    expect(await store.get(claim.identity)).toBeNull();
    expect(await store.insert(claim)).toBe(true);
  });
});
