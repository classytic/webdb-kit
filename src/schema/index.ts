/**
 * Schema — declares stores + their indexes, the way mongokit declares Models.
 *
 * `defineStore` carries the document type as a phantom so `db.repository(store)`
 * infers `Repository<TDoc>` with no manual generic. `defineDatabase` bundles the
 * stores under one IndexedDB database name+version.
 */

/** One secondary index on a store. `keyPath` defaults to the index name. */
export type StoreKeyPath<TDoc> = Extract<keyof TDoc, string>;

export interface IndexSchema<TDoc = unknown> {
  /** Field(s) the index is built on. Defaults to the index name (a top-level field). */
  keyPath?: StoreKeyPath<TDoc> | readonly StoreKeyPath<TDoc>[];
  unique?: boolean;
  /** Index each element of an array-valued field separately (tags, etc.). */
  multiEntry?: boolean;
}

export interface StoreSchema<TDoc = unknown, TKeyPath extends StoreKeyPath<TDoc> = StoreKeyPath<TDoc>> {
  /** Object-store name (the "collection"). */
  name: string;
  /** Primary key field on the document. */
  keyPath: TKeyPath;
  /** Secondary indexes, keyed by index name. Enables `find({ field })` fast paths. */
  indexes?: Record<string, IndexSchema<TDoc>>;
  /** Phantom — never set at runtime; lets TS recover `TDoc` from a store value. */
  readonly __doc?: TDoc;
}

/** Type-erased schema shape used by drivers after document inference is complete. */
export interface DatabaseStoreSchema {
  name: string;
  keyPath: string;
  indexes?: Record<string, {
    keyPath?: string | readonly string[];
    unique?: boolean;
    multiEntry?: boolean;
  }>;
}

export interface MigrationSchemaEditor {
  createStore(store: DatabaseStoreSchema): void;
  deleteStore(name: string): void;
  createIndex(store: string, name: string, definition?: {
    keyPath?: string | readonly string[];
    unique?: boolean;
    multiEntry?: boolean;
  }): void;
  deleteIndex(store: string, name: string): void;
}

export interface MigrationContext {
  /** Database version before this upgrade transaction started. */
  readonly oldVersion: number;
  /** Final version requested by the caller. */
  readonly newVersion: number;
  /** Version represented by this individual migration step. */
  readonly version: number;
  readonly schema: MigrationSchemaEditor;
}

/** Migration steps are synchronous because IndexedDB upgrades cannot await external work. */
export type MigrationStep = (context: MigrationContext) => void;

export interface DatabaseSchema {
  name: string;
  version: number;
  stores: readonly DatabaseStoreSchema[];
  /** One explicit step for every upgraded version. Fresh database creation skips these. */
  migrations?: Readonly<Record<number, MigrationStep>>;
}

/** Declare a store. Pass the document type: `defineStore<Rule>({ name, keyPath })`. */
export function defineStore<TDoc>(schema: Omit<StoreSchema<TDoc>, '__doc'>): StoreSchema<TDoc> {
  return schema as StoreSchema<TDoc>;
}
