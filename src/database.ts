/**
 * WebDatabase — the top-level handle: opens the driver against a schema and
 * hands out typed repositories, one per store (mongokit's connection → models).
 *
 * Also surfaces the modern durability APIs training weights tend to skip:
 *   • `persist()` → `navigator.storage.persist()` so the browser won't evict
 *     the DB under storage pressure (opt-in; best-effort — returns whether it
 *     was granted).
 *   • `estimate()` → `navigator.storage.estimate()` for quota/usage.
 */

import { createIndexedDbDriver } from './driver/indexeddb.js';
import type { WebDbDriver, WebDbTransaction, WebDbTransactionMode } from './driver/index.js';
import { WebRepository } from './repository/index.js';
import type { DatabaseSchema, DatabaseStoreSchema, StoreSchema } from './schema/index.js';

export interface OpenDatabaseOptions extends DatabaseSchema {
  /** Storage driver. Defaults to the real IndexedDB driver. */
  driver?: WebDbDriver;
}

export class WebDatabase {
  private readonly repos = new Map<string, WebRepository<unknown>>();

  private constructor(
    private readonly driver: WebDbDriver,
    private readonly schema: DatabaseSchema,
  ) {}

  static async open(options: OpenDatabaseOptions): Promise<WebDatabase> {
    const { driver: injected, ...schema } = options;
    const driver = injected ?? createIndexedDbDriver();
    await driver.open(schema);
    return new WebDatabase(driver, schema);
  }

  /** The typed repository for a store. `db.repository(rulesStore)` → `Repository<Rule>`. */
  repository<TDoc>(store: StoreSchema<TDoc>): WebRepository<TDoc> {
    let repo = this.repos.get(store.name);
    if (!repo) {
      repo = new WebRepository<TDoc>(this.driver, store) as WebRepository<unknown>;
      this.repos.set(store.name, repo);
    }
    return repo as WebRepository<TDoc>;
  }

  /**
   * Run low-level operations atomically across the supplied stores. The
   * transaction handle is valid only for the duration of `operation`.
   */
  transaction<T>(
    stores: readonly DatabaseStoreSchema[],
    mode: WebDbTransactionMode,
    operation: (tx: WebDbTransaction) => Promise<T>,
  ): Promise<T> {
    return this.driver.transaction(stores.map((store) => store.name), mode, operation);
  }

  /**
   * Ask the browser to make this origin's storage persistent (survives eviction
   * under disk pressure). Best-effort: returns `true` if granted, `false`
   * otherwise (or when the API is unavailable, e.g. under Node/tests).
   */
  async persist(): Promise<boolean> {
    const storage = (globalThis.navigator as Navigator | undefined)?.storage;
    if (!storage?.persist) return false;
    if (await storage.persisted?.()) return true;
    return storage.persist();
  }

  /** Current storage usage/quota (bytes), when the browser exposes it. */
  async estimate(): Promise<StorageEstimate | null> {
    const storage = (globalThis.navigator as Navigator | undefined)?.storage;
    return storage?.estimate ? storage.estimate() : null;
  }

  /** The database name (matches the schema). */
  get name(): string {
    return this.schema.name;
  }

  /** Close the underlying connection. */
  close(): void {
    this.driver.close();
    this.repos.clear();
  }
}

/** Open a database from a schema. `const db = await openDatabase({ name, version, stores })`. */
export function openDatabase(options: OpenDatabaseOptions): Promise<WebDatabase> {
  return WebDatabase.open(options);
}
