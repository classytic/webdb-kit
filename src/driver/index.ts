/**
 * Pluggable storage driver — the seam that lets webdb-kit target IndexedDB in
 * the browser AND an in-memory store under test/SSR without the repository
 * layer knowing the difference (mirrors sqlitekit's driver interface).
 *
 * A driver is a dumb key-value-plus-indexes store. ALL query/sort/pagination
 * logic lives one level up in the Repository — drivers only do primitive reads
 * and writes, plus the ONE optimization worth pushing down: index lookups.
 */

import type { DatabaseSchema } from '../schema/index.js';

/** A single index-equality lookup the Repository can push down to the driver. */
export interface IndexQuery {
  index: string;
  value: IDBValidKey;
}

export interface KeyRangeQuery {
  lower?: IDBValidKey;
  upper?: IDBValidKey;
  lowerOpen?: boolean;
  upperOpen?: boolean;
}

/** Cursor scan pushed into a driver so pages do not materialize whole stores. */
export interface ScanQuery {
  index?: string;
  range?: KeyRangeQuery;
  direction?: IDBCursorDirection;
  offset?: number;
  limit?: number;
}

export type WebDbTransactionMode = 'readonly' | 'readwrite';

/** Operations bound to one native transaction. Do not retain after the callback resolves. */
export interface WebDbTransaction {
  get<T>(store: string, key: IDBValidKey): Promise<T | undefined>;
  put<T>(store: string, value: T): Promise<void>;
  add<T>(store: string, value: T): Promise<void>;
  delete(store: string, key: IDBValidKey): Promise<void>;
}

export interface WebDbDriver {
  /** Open/upgrade the backing store to match `schema`. Idempotent per instance. */
  open(schema: DatabaseSchema): Promise<void>;
  /** Run operations atomically across the declared stores. */
  transaction<T>(
    stores: readonly string[],
    mode: WebDbTransactionMode,
    operation: (tx: WebDbTransaction) => Promise<T>,
  ): Promise<T>;
  /** Fetch one record by primary key, or `undefined` on miss. */
  get<T>(store: string, key: IDBValidKey): Promise<T | undefined>;
  /**
   * Read records. With `query`, uses the named index (fast path); without, a
   * full store scan. Both return plain (structured-cloned) records.
   */
  getAll<T>(store: string, query?: IndexQuery): Promise<T[]>;
  /** Ordered cursor scan with optional index/range and bounded output. */
  scan<T>(store: string, query?: ScanQuery): Promise<T[]>;
  /** Insert-or-replace by primary key (upsert). */
  put<T>(store: string, value: T): Promise<void>;
  /** Insert only — REJECTS if the primary key already exists (`create`). */
  add<T>(store: string, value: T): Promise<void>;
  /** Insert-or-replace many in ONE transaction (batch). */
  putMany<T>(store: string, values: readonly T[]): Promise<void>;
  /** Remove by primary key. Resolves `true` if a record was removed. */
  delete(store: string, key: IDBValidKey): Promise<boolean>;
  /** Number of records in the store. */
  count(store: string): Promise<number>;
  /** Remove every record in the store. */
  clear(store: string): Promise<void>;
  /** Release the underlying connection. */
  close(): void;
}
