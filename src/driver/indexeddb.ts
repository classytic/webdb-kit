/**
 * The default driver — real IndexedDB, zero runtime dependencies.
 *
 * IndexedDB is the only durable, structured, large-quota store the browser
 * gives us (localStorage is ~5MB and synchronous; the Cache API is for
 * responses). We wrap its event-based API in promises and honour the modern
 * best practices training weights tend to miss:
 *
 *   • Versioned schema upgrades in `onupgradeneeded` — the ONLY place stores
 *     and indexes may be created; never mid-session.
 *   • One-shot transactions: an IndexedDB transaction auto-commits the moment
 *     the microtask queue drains without a pending request, so each primitive
 *     op runs in its own tx and we never `await` non-IDB work inside one.
 *   • `blocked`/`versionchange` handling so a second tab upgrading the schema
 *     doesn't wedge the first.
 */

import type { DatabaseSchema, DatabaseStoreSchema, MigrationSchemaEditor } from '../schema/index.js';
import { WebDbClosedError, WebDbMigrationError, WebDbTransactionError, WebDbUnavailableError, normalizeWebDbError } from '../errors/index.js';
import type { IndexQuery, KeyRangeQuery, ScanQuery, WebDbDriver, WebDbTransaction, WebDbTransactionMode } from './index.js';

function promisify<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(normalizeWebDbError(request.error, 'IndexedDB request failed.'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(normalizeWebDbError(tx.error, 'IndexedDB transaction failed.'));
    tx.onabort = () => reject(normalizeWebDbError(tx.error, 'IndexedDB transaction aborted.'));
  });
}

function toNativeRange(range?: KeyRangeQuery): IDBKeyRange | undefined {
  if (!range) return undefined;
  if (range.lower !== undefined && range.upper !== undefined) {
    return IDBKeyRange.bound(range.lower, range.upper, range.lowerOpen ?? false, range.upperOpen ?? false);
  }
  if (range.lower !== undefined) return IDBKeyRange.lowerBound(range.lower, range.lowerOpen ?? false);
  if (range.upper !== undefined) return IDBKeyRange.upperBound(range.upper, range.upperOpen ?? false);
  return undefined;
}

function createStore(database: IDBDatabase, definition: DatabaseStoreSchema): IDBObjectStore {
  const store = database.createObjectStore(definition.name, { keyPath: definition.keyPath });
  for (const [name, index] of Object.entries(definition.indexes ?? {})) {
    store.createIndex(name, index.keyPath ?? name, {
      unique: index.unique ?? false,
      multiEntry: index.multiEntry ?? false,
    });
  }
  return store;
}

function sameKeyPath(actual: string | string[], expected: string | readonly string[]): boolean {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

export interface IndexedDbDriverOptions {
  /** IDBFactory to use — defaults to the global `indexedDB`. Inject for tests. */
  factory?: IDBFactory;
}

export function createIndexedDbDriver(options: IndexedDbDriverOptions = {}): WebDbDriver {
  let db: IDBDatabase | null = null;

  const factory = options.factory ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  if (!factory) {
    throw new WebDbUnavailableError('IndexedDB is not available in this environment. Use the memory driver instead.');
  }

  function store(name: string, mode: IDBTransactionMode): IDBObjectStore {
    if (!db) throw new WebDbClosedError();
    return db.transaction(name, mode).objectStore(name);
  }

  return {
    open(schema: DatabaseSchema): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        const req = factory.open(schema.name, schema.version);
        let upgradeError: Error | undefined;
        req.onupgradeneeded = (event) => {
          try {
            const database = req.result;
            const transaction = req.transaction!;
            if (event.oldVersion === 0) {
              for (const store of schema.stores) createStore(database, store);
              return;
            }
            const editor: MigrationSchemaEditor = {
              createStore: (store) => { createStore(database, store); },
              deleteStore: (name) => database.deleteObjectStore(name),
              createIndex: (storeName, name, definition = {}) => {
                transaction.objectStore(storeName).createIndex(name, definition.keyPath ?? name, {
                  unique: definition.unique ?? false,
                  multiEntry: definition.multiEntry ?? false,
                });
              },
              deleteIndex: (storeName, name) => transaction.objectStore(storeName).deleteIndex(name),
            };
            for (let version = event.oldVersion + 1; version <= schema.version; version += 1) {
              const migration = schema.migrations?.[version];
              if (!migration) throw new WebDbMigrationError(`Missing migration for database version ${version}.`);
              const result = migration({ oldVersion: event.oldVersion, newVersion: schema.version, version, schema: editor }) as unknown;
              if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
                throw new WebDbMigrationError(`Migration ${version} returned a Promise. IndexedDB migrations must be synchronous.`);
              }
            }
            for (const expected of schema.stores) {
              if (!database.objectStoreNames.contains(expected.name)) {
                throw new WebDbMigrationError(`Migration result is missing declared store "${expected.name}".`);
              }
              const actualStore = transaction.objectStore(expected.name);
              if (!sameKeyPath(actualStore.keyPath as string | string[], expected.keyPath)) {
                throw new WebDbMigrationError(`Store "${expected.name}" has a different keyPath after migration.`);
              }
              for (const [name, index] of Object.entries(expected.indexes ?? {})) {
                if (!actualStore.indexNames.contains(name)) {
                  throw new WebDbMigrationError(`Migration result is missing declared index "${expected.name}.${name}".`);
                }
                const actualIndex = actualStore.index(name);
                if (
                  !sameKeyPath(actualIndex.keyPath as string | string[], index.keyPath ?? name) ||
                  actualIndex.unique !== (index.unique ?? false) ||
                  actualIndex.multiEntry !== (index.multiEntry ?? false)
                ) {
                  throw new WebDbMigrationError(`Index "${expected.name}.${name}" does not match its declaration.`);
                }
              }
              for (const actualName of Array.from(actualStore.indexNames)) {
                if (!expected.indexes?.[actualName]) {
                  throw new WebDbMigrationError(`Migration result contains undeclared index "${expected.name}.${actualName}".`);
                }
              }
            }
            for (const actualName of Array.from(database.objectStoreNames)) {
              if (!schema.stores.some((store) => store.name === actualName)) {
                throw new WebDbMigrationError(`Migration result contains undeclared store "${actualName}".`);
              }
            }
          } catch (error) {
            upgradeError = error instanceof Error ? error : new WebDbMigrationError('Database migration failed.', { cause: error });
            req.transaction?.abort();
          }
        };
        req.onsuccess = () => {
          db = req.result;
          // A newer version opening in another tab must not be blocked by us.
          db.onversionchange = () => db?.close();
          resolve();
        };
        req.onerror = () => reject(upgradeError ?? normalizeWebDbError(req.error, 'Failed to open IndexedDB.'));
        req.onblocked = () => reject(new WebDbTransactionError('IndexedDB open is blocked by another connection.'));
      });
    },

    async transaction<T>(
      names: readonly string[],
      mode: WebDbTransactionMode,
      operation: (tx: WebDbTransaction) => Promise<T>,
    ): Promise<T> {
      if (!db) throw new WebDbClosedError();
      if (names.length === 0) throw new WebDbTransactionError('A transaction requires at least one store.');
      const native = db.transaction([...names], mode);
      const done = txDone(native);
      const bound: WebDbTransaction = {
        async get<V>(name: string, key: IDBValidKey): Promise<V | undefined> {
          return (await promisify(native.objectStore(name).get(key))) as V | undefined;
        },
        async put<V>(name: string, value: V): Promise<void> {
          await promisify(native.objectStore(name).put(value));
        },
        async add<V>(name: string, value: V): Promise<void> {
          await promisify(native.objectStore(name).add(value));
        },
        async delete(name: string, key: IDBValidKey): Promise<void> {
          await promisify(native.objectStore(name).delete(key));
        },
      };
      try {
        const result = await operation(bound);
        await done;
        return result;
      } catch (error) {
        try {
          native.abort();
        } catch {
          // Already committed/aborted; preserve the original operation error.
        }
        void done.catch(() => undefined);
        throw normalizeWebDbError(error);
      }
    },

    async get<T>(name: string, key: IDBValidKey): Promise<T | undefined> {
      return (await promisify(store(name, 'readonly').get(key))) as T | undefined;
    },

    async getAll<T>(name: string, query?: IndexQuery): Promise<T[]> {
      const os = store(name, 'readonly');
      const source: IDBObjectStore | IDBIndex = query ? os.index(query.index) : os;
      return (await promisify(source.getAll(query ? query.value : undefined))) as T[];
    },

    async scan<T>(name: string, query: ScanQuery = {}): Promise<T[]> {
      const os = store(name, 'readonly');
      const source: IDBObjectStore | IDBIndex = query.index ? os.index(query.index) : os;
      const rows: T[] = [];
      const offset = Math.max(0, query.offset ?? 0);
      const limit = query.limit == null ? Number.POSITIVE_INFINITY : Math.max(0, query.limit);
      if (limit === 0) return rows;
      return new Promise<T[]>((resolve, reject) => {
        const request = source.openCursor(toNativeRange(query.range), query.direction ?? 'next');
        let advanced = offset === 0;
        request.onerror = () => reject(normalizeWebDbError(request.error, 'IndexedDB cursor scan failed.'));
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor || rows.length >= limit) {
            resolve(rows);
            return;
          }
          if (!advanced) {
            advanced = true;
            cursor.advance(offset);
            return;
          }
          rows.push(cursor.value as T);
          cursor.continue();
        };
      });
    },

    async put<T>(name: string, value: T): Promise<void> {
      const tx = db!.transaction(name, 'readwrite');
      tx.objectStore(name).put(value);
      await txDone(tx);
    },

    async add<T>(name: string, value: T): Promise<void> {
      const tx = db!.transaction(name, 'readwrite');
      tx.objectStore(name).add(value);
      await txDone(tx);
    },

    async putMany<T>(name: string, values: readonly T[]): Promise<void> {
      if (values.length === 0) return;
      const tx = db!.transaction(name, 'readwrite');
      const os = tx.objectStore(name);
      for (const v of values) os.put(v);
      await txDone(tx);
    },

    async delete(name: string, key: IDBValidKey): Promise<boolean> {
      const existed = (await promisify(store(name, 'readonly').count(key))) > 0;
      if (!existed) return false;
      const tx = db!.transaction(name, 'readwrite');
      tx.objectStore(name).delete(key);
      await txDone(tx);
      return true;
    },

    async count(name: string): Promise<number> {
      return promisify(store(name, 'readonly').count());
    },

    async clear(name: string): Promise<void> {
      const tx = db!.transaction(name, 'readwrite');
      tx.objectStore(name).clear();
      await txDone(tx);
    },

    close(): void {
      db?.close();
      db = null;
    },
  };
}
