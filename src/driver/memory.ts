/**
 * In-memory driver — the same contract, backed by `Map`s.
 *
 * For unit tests without a real IndexedDB, SSR / non-browser fallbacks, and
 * "ephemeral session" modes. Values are structured-cloned on write so callers
 * can't mutate stored records by reference (matching IndexedDB semantics).
 */

import type { DatabaseSchema, DatabaseStoreSchema, MigrationSchemaEditor } from '../schema/index.js';
import { WebDbClosedError, WebDbConstraintError, WebDbInvalidKeyError, WebDbMigrationError, WebDbTransactionError } from '../errors/index.js';
import type { IndexQuery, KeyRangeQuery, ScanQuery, WebDbDriver, WebDbTransaction, WebDbTransactionMode } from './index.js';

function clone<T>(value: T): T {
  const sc = (globalThis as { structuredClone?: <V>(v: V) => V }).structuredClone;
  return sc ? sc(value) : (JSON.parse(JSON.stringify(value)) as T);
}

function readPath(obj: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, k) => (acc == null ? undefined : (acc as Record<string, unknown>)[k]), obj);
}

function compareKeys(a: IDBValidKey, b: IDBValidKey): number {
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
      const compared = compareKeys(a[i]!, b[i]!);
      if (compared !== 0) return compared;
    }
    return a.length - b.length;
  }
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function inRange(key: IDBValidKey, range?: KeyRangeQuery): boolean {
  if (!range) return true;
  if (range.lower !== undefined) {
    const compared = compareKeys(key, range.lower);
    if (compared < 0 || (compared === 0 && range.lowerOpen)) return false;
  }
  if (range.upper !== undefined) {
    const compared = compareKeys(key, range.upper);
    if (compared > 0 || (compared === 0 && range.upperOpen)) return false;
  }
  return true;
}

/** The primary-key value of a record, per the store's keyPath. */
function keyOf(value: unknown, store: DatabaseStoreSchema): IDBValidKey {
  const key = (value as Record<string, unknown>)[store.keyPath];
  if (key === undefined || key === null) throw new WebDbInvalidKeyError(store.name, store.keyPath);
  return key as IDBValidKey;
}

export function createMemoryDriver(): WebDbDriver {
  const data = new Map<string, Map<IDBValidKey, unknown>>();
  const schemas = new Map<string, DatabaseStoreSchema>();
  let transactionTail: Promise<void> = Promise.resolve();
  let databaseName: string | undefined;
  let databaseVersion = 0;
  let opened = false;

  function bucket(name: string): Map<IDBValidKey, unknown> {
    if (!opened) throw new WebDbClosedError();
    const b = data.get(name);
    if (!b) throw new Error(`webdb-kit(memory): unknown store "${name}" — was it declared in the schema?`);
    return b;
  }

  function schema(name: string): DatabaseStoreSchema {
    const value = schemas.get(name);
    if (!value) throw new WebDbTransactionError(`Unknown store "${name}".`);
    return value;
  }

  return {
    async open(database: DatabaseSchema): Promise<void> {
      if (databaseName && databaseName !== database.name) {
        throw new WebDbMigrationError(`Memory driver is already bound to database "${databaseName}".`);
      }
      if (database.version < databaseVersion) {
        throw new WebDbMigrationError(`Cannot open database version ${database.version}; current version is ${databaseVersion}.`);
      }
      if (databaseVersion === 0) {
        databaseName = database.name;
        for (const store of database.stores) {
          data.set(store.name, new Map());
          schemas.set(store.name, clone(store));
        }
        databaseVersion = database.version;
        opened = true;
        return;
      }
      if (database.version === databaseVersion) {
        opened = true;
        return;
      }
      const dataSnapshot = clone([...data.entries()]);
      const schemaSnapshot = clone([...schemas.entries()]);
      const oldVersion = databaseVersion;
      const editor: MigrationSchemaEditor = {
        createStore: (store) => {
          if (data.has(store.name)) throw new WebDbMigrationError(`Store "${store.name}" already exists.`);
          data.set(store.name, new Map());
          schemas.set(store.name, clone(store));
        },
        deleteStore: (name) => {
          if (!data.delete(name)) throw new WebDbMigrationError(`Store "${name}" does not exist.`);
          schemas.delete(name);
        },
        createIndex: (storeName, name, definition = {}) => {
          const current = schema(storeName);
          if (current.indexes?.[name]) throw new WebDbMigrationError(`Index "${storeName}.${name}" already exists.`);
          schemas.set(storeName, { ...current, indexes: { ...current.indexes, [name]: clone(definition) } });
        },
        deleteIndex: (storeName, name) => {
          const current = schema(storeName);
          if (!current.indexes?.[name]) throw new WebDbMigrationError(`Index "${storeName}.${name}" does not exist.`);
          const indexes = { ...current.indexes };
          delete indexes[name];
          schemas.set(storeName, { ...current, indexes });
        },
      };
      try {
        for (let version = oldVersion + 1; version <= database.version; version += 1) {
          const migration = database.migrations?.[version];
          if (!migration) throw new WebDbMigrationError(`Missing migration for database version ${version}.`);
          const result = migration({ oldVersion, newVersion: database.version, version, schema: editor }) as unknown;
          if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
            throw new WebDbMigrationError(`Migration ${version} returned a Promise. Migrations must be synchronous.`);
          }
        }
        for (const expected of database.stores) {
          const actual = schemas.get(expected.name);
          if (!actual) throw new WebDbMigrationError(`Migration result is missing declared store "${expected.name}".`);
          if (actual.keyPath !== expected.keyPath) throw new WebDbMigrationError(`Store "${expected.name}" has a different keyPath after migration.`);
          for (const [name, index] of Object.entries(expected.indexes ?? {})) {
            const actualIndex = actual.indexes?.[name];
            if (!actualIndex || JSON.stringify(actualIndex) !== JSON.stringify(index)) {
              throw new WebDbMigrationError(`Index "${expected.name}.${name}" does not match its declaration.`);
            }
          }
          for (const name of Object.keys(actual.indexes ?? {})) {
            if (!expected.indexes?.[name]) throw new WebDbMigrationError(`Migration result contains undeclared index "${expected.name}.${name}".`);
          }
        }
        for (const name of schemas.keys()) {
          if (!database.stores.some((store) => store.name === name)) {
            throw new WebDbMigrationError(`Migration result contains undeclared store "${name}".`);
          }
        }
        databaseVersion = database.version;
        opened = true;
      } catch (error) {
        data.clear();
        schemas.clear();
        for (const [name, values] of dataSnapshot) data.set(name, new Map(values));
        for (const [name, value] of schemaSnapshot) schemas.set(name, value);
        throw error;
      }
    },
    transaction<T>(
      names: readonly string[],
      _mode: WebDbTransactionMode,
      operation: (tx: WebDbTransaction) => Promise<T>,
    ): Promise<T> {
      const execute = async (): Promise<T> => {
        if (names.length === 0) throw new WebDbTransactionError('A transaction requires at least one store.');
        const staged = new Map<string, Map<IDBValidKey, unknown>>();
        for (const name of names) staged.set(name, new Map([...bucket(name)].map(([k, v]) => [k, clone(v)])));
        const inScope = (name: string): Map<IDBValidKey, unknown> => {
          const value = staged.get(name);
          if (!value) throw new WebDbTransactionError(`Store "${name}" is outside this transaction.`);
          return value;
        };
        const tx: WebDbTransaction = {
          get<V>(name: string, key: IDBValidKey): Promise<V | undefined> {
            const value = inScope(name).get(key);
            return Promise.resolve(value === undefined ? undefined : clone(value as V));
          },
          put<V>(name: string, value: V): Promise<void> {
            const definition = schema(name);
            inScope(name).set(keyOf(value, definition), clone(value));
            return Promise.resolve();
          },
          add<V>(name: string, value: V): Promise<void> {
            const definition = schema(name);
            const key = keyOf(value, definition);
            const target = inScope(name);
            if (target.has(key)) return Promise.reject(new WebDbConstraintError(`Key "${String(key)}" already exists.`));
            target.set(key, clone(value));
            return Promise.resolve();
          },
          delete(name: string, key: IDBValidKey): Promise<void> {
            inScope(name).delete(key);
            return Promise.resolve();
          },
        };
        const result = await operation(tx);
        for (const [name, values] of staged) data.set(name, values);
        return result;
      };
      const result = transactionTail.then(execute, execute);
      transactionTail = result.then(() => undefined, () => undefined);
      return result;
    },
    get<T>(name: string, key: IDBValidKey): Promise<T | undefined> {
      const v = bucket(name).get(key);
      return Promise.resolve(v === undefined ? undefined : clone(v as T));
    },
    getAll<T>(name: string, query?: IndexQuery): Promise<T[]> {
      const all = [...bucket(name).values()] as T[];
      const rows = query
        ? all.filter((r) => {
            const index = schemas.get(name)?.indexes?.[query.index];
            const path = typeof index?.keyPath === 'string' ? index.keyPath : query.index;
            const value = readPath(r, path);
            return index?.multiEntry && Array.isArray(value) ? value.includes(query.value) : value === query.value;
          })
        : all;
      return Promise.resolve(rows.map((r) => clone(r)));
    },
    scan<T>(name: string, query: ScanQuery = {}): Promise<T[]> {
      const definition = schema(name);
      const index = query.index ? definition.indexes?.[query.index] : undefined;
      const indexPath = query.index ? index?.keyPath ?? query.index : definition.keyPath;
      const pathValue = (row: unknown): IDBValidKey => {
        if (typeof indexPath !== 'string') return indexPath.map((path) => readPath(row, path)) as IDBValidKey[];
        return readPath(row, indexPath) as IDBValidKey;
      };
      // IndexedDB semantics: a `multiEntry` index holds ONE entry per distinct array element.
      const entriesOf = (row: unknown): IDBValidKey[] => {
        const key = pathValue(row);
        return index?.multiEntry && Array.isArray(key) ? [...new Set(key as IDBValidKey[])] : [key];
      };
      const descending = query.direction === 'prev' || query.direction === 'prevunique';
      const rows = [...bucket(name).values()]
        .flatMap((row) => entriesOf(row).map((key) => ({ key, row })))
        .filter(({ key }) => key != null && inRange(key, query.range))
        .sort((a, b) => compareKeys(a.key, b.key) * (descending ? -1 : 1))
        .map(({ row }) => row);
      const offset = Math.max(0, query.offset ?? 0);
      const end = query.limit == null ? undefined : offset + Math.max(0, query.limit);
      return Promise.resolve(rows.slice(offset, end).map((row) => clone(row as T)));
    },
    put<T>(name: string, value: T): Promise<void> {
      const s = schemas.get(name)!;
      bucket(name).set(keyOf(value, s), clone(value));
      return Promise.resolve();
    },
    add<T>(name: string, value: T): Promise<void> {
      const s = schemas.get(name)!;
      const key = keyOf(value, s);
      if (bucket(name).has(key)) return Promise.reject(new WebDbConstraintError(`Key "${String(key)}" already exists.`));
      bucket(name).set(key, clone(value));
      return Promise.resolve();
    },
    putMany<T>(name: string, values: readonly T[]): Promise<void> {
      const s = schemas.get(name)!;
      const b = bucket(name);
      for (const v of values) b.set(keyOf(v, s), clone(v));
      return Promise.resolve();
    },
    delete(name: string, key: IDBValidKey): Promise<boolean> {
      return Promise.resolve(bucket(name).delete(key));
    },
    count(name: string): Promise<number> {
      return Promise.resolve(bucket(name).size);
    },
    clear(name: string): Promise<void> {
      bucket(name).clear();
      return Promise.resolve();
    },
    close(): void {
      opened = false;
    },
  };
}
