/**
 * The webdb-kit {@link IdempotencyClaimStore} — repo-core's idempotency contract on
 * IndexedDB, as mongokit's is on Mongo. Use it with `runIdempotent` from
 * `@classytic/repo-core/idempotency` (or arc-ai's `writeTool({ idempotency })`); never
 * keep a per-module claims table.
 *
 * ```ts
 * const db = await openDatabase({ name, version, stores: [idempotencyClaims, ...] });
 * const store = createIdempotencyStore(db);
 * ```
 *
 * One record per identity, keyed by `identityKey(identity)`. Every operation runs in ONE
 * readwrite transaction, so "insert iff absent" and each compare-and-set on the lease
 * token are atomic — IndexedDB serialises overlapping readwrite transactions on a store.
 * Proven by `runIdempotencyStoreConformance` (`@classytic/repo-core/testing`) on both
 * drivers in this package's tests.
 *
 * Claims older than `retentionMs` after their last write are dropped lazily (on read and
 * on a sweep), the way mongokit's TTL index drops them: a retry after that runs again.
 */

import {
  type IdempotencyClaim,
  type IdempotencyClaimStore,
  type IdempotencyIdentity,
  identityKey,
} from '@classytic/repo-core/idempotency';
import type { WebDatabase } from '../database.js';
import type { WebDbTransaction } from '../driver/index.js';
import { defineStore } from '../schema/index.js';

/** A stored claim: the claim itself, its key, and when it may be dropped. */
export interface IdempotencyClaimRecord extends IdempotencyClaim<unknown> {
  id: string;
  /** `identity.operation`, top-level so the sweep can index it. */
  operation: string;
  /** Epoch ms after which the record may be removed. */
  purgeAt: number;
}

/** The claims store. Add it to your database's `stores` (and bump the version). */
export const idempotencyClaims = defineStore<IdempotencyClaimRecord>({
  name: 'idempotencyClaims',
  keyPath: 'id',
  indexes: { operation: { keyPath: 'operation' } },
});

export interface IdempotencyStoreOptions {
  /**
   * How long a claim is kept after its last write. Default 7 days (mongokit's default).
   * Size it to the longest a caller may retry — a retry after the claim is gone runs again.
   */
  retentionMs?: number;
  /** Store schema, when you renamed it. Default {@link idempotencyClaims}. */
  store?: typeof idempotencyClaims;
  /** @default `() => Date.now()` */
  now?: () => number;
}

const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function createIdempotencyStore(db: WebDatabase, options: IdempotencyStoreOptions = {}): IdempotencyClaimStore {
  const store = options.store ?? idempotencyClaims;
  const retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
  const now = options.now ?? (() => Date.now());
  const name = store.name;

  const toRecord = (claim: IdempotencyClaim<unknown>): IdempotencyClaimRecord => ({
    ...claim,
    id: identityKey(claim.identity),
    operation: claim.identity.operation,
    purgeAt: now() + retentionMs,
  });
  const toClaim = <TValue>(record: IdempotencyClaimRecord): IdempotencyClaim<TValue> => {
    const { id: _id, operation: _operation, purgeAt: _purgeAt, ...claim } = record;
    return claim as IdempotencyClaim<TValue>;
  };
  /** The live record for a key (an expired one counts as absent). */
  const live = async (tx: WebDbTransaction, key: string): Promise<IdempotencyClaimRecord | undefined> => {
    const record = await tx.get<IdempotencyClaimRecord>(name, key);
    return record && record.purgeAt > now() ? record : undefined;
  };
  const rw = <T>(operation: (tx: WebDbTransaction) => Promise<T>) => db.transaction([store], 'readwrite', operation);
  const ownedInFlight = (record: IdempotencyClaimRecord | undefined, leaseToken: string) =>
    record !== undefined && record.state === 'in_flight' && record.leaseToken === leaseToken;

  return {
    async get<TValue>(identity: IdempotencyIdentity) {
      const record = await rw((tx) => live(tx, identityKey(identity)));
      return record ? toClaim<TValue>(record) : null;
    },

    async insert(claim) {
      const record = toRecord(claim as IdempotencyClaim<unknown>);
      return rw(async (tx) => {
        if (await live(tx, record.id)) return false;
        await tx.put(name, record); // replaces an expired record, if any
        return true;
      });
    },

    async swap(identity, expectedLeaseToken, next) {
      const key = identityKey(identity);
      return rw(async (tx) => {
        if (!ownedInFlight(await live(tx, key), expectedLeaseToken)) return false;
        await tx.put(name, toRecord(next as IdempotencyClaim<unknown>));
        return true;
      });
    },

    async release(identity, expectedLeaseToken) {
      const key = identityKey(identity);
      return rw(async (tx) => {
        if (!ownedInFlight(await live(tx, key), expectedLeaseToken)) return false;
        await tx.delete(name, key);
        return true;
      });
    },

    async listLapsed(operation, at, limit) {
      const rows = await db.repository(store).findAll({ operation });
      const t = now();
      return rows
        .filter((r) => r.purgeAt > t && r.state === 'in_flight' && new Date(r.leaseExpiresAt) <= at)
        .sort((a, b) => new Date(a.leaseExpiresAt).getTime() - new Date(b.leaseExpiresAt).getTime())
        .slice(0, limit)
        .map((r) => toClaim(r));
    },
  };
}
