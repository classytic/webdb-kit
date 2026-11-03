/**
 * WebRepository — repo-core's `MinimalRepo<TDoc>` (the five-method floor arc's
 * BaseController needs) plus the high-value StandardRepo slice IndexedDB does
 * cheaply: `find`, `findAll`, `claim`, `upsert`, `putMany`, `count`, `clear`.
 *
 * `claim` is the atomic CAS state transition every classytic state machine
 * builds on (arc-ai approvals, streamline, order, invoice…): read, check, write
 * inside ONE native readwrite transaction — IndexedDB serialises those per
 * store, so of any number of concurrent claims exactly one wins.
 *
 * Query/sort/pagination run in this layer over driver reads; the one thing we
 * push down to the driver is a single index-equality lookup (the common case:
 * `find({ orgId })`) so a large store doesn't full-scan.
 */

import type {
  ClaimTransition,
  DeleteOptions,
  DeleteResult,
  FindAllOptions,
  MinimalRepo,
  PaginationParams,
  QueryOptions,
  WriteOptions,
} from '@classytic/repo-core/repository';
import type { KeyRangeQuery, ScanQuery, WebDbDriver } from '../driver/index.js';
import type { StoreSchema } from '../schema/index.js';
import { compileMatcher, type FilterInput } from '../filter/index.js';
import { WebDbKeyMutationError } from '../errors/index.js';
import { compileClaimUpdate, sameValue } from './claim.js';

function isOperatorObject(v: unknown): boolean {
  return v != null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).some((k) => k.startsWith('$'));
}

interface FilterScanPlan {
  field: string;
  index?: string;
  range: KeyRangeQuery;
}

/**
 * Sort as `[field, 1 | -1]` pairs. Accepts `{ a: 1, b: -1 }` (also `'asc'` /
 * `'desc'`), `'-a'`, and the comma form `'a,-b'` — the shapes repo-core's
 * `findAll` conformance exercises.
 */
export function sortEntriesOf(sort: string | Record<string, unknown> | undefined): Array<[string, 1 | -1]> {
  if (!sort) return [];
  if (typeof sort === 'string') {
    return sort
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part): [string, 1 | -1] => [part.replace(/^-/, ''), part.startsWith('-') ? -1 : 1]);
  }
  return Object.entries(sort).map(([field, dir]): [string, 1 | -1] => [
    field,
    dir === -1 || dir === 'desc' || dir === 'descending' ? -1 : 1,
  ]);
}

function comparator<TDoc>(sort: string | Record<string, unknown>): (a: TDoc, b: TDoc) => number {
  const specs = sortEntriesOf(sort);
  return (a, b) => {
    for (const [field, dir] of specs) {
      const av = (a as Record<string, unknown>)[field];
      const bv = (b as Record<string, unknown>)[field];
      if (av === bv) continue;
      if (av == null) return -dir;
      if (bv == null) return dir;
      return (av < bv ? -1 : 1) * dir;
    }
    return 0;
  };
}

export class WebRepository<TDoc> implements MinimalRepo<TDoc> {
  readonly idField: string;

  constructor(
    private readonly driver: WebDbDriver,
    private readonly schema: StoreSchema<TDoc>,
  ) {
    this.idField = schema.keyPath as string;
  }

  /** Extract one fully indexable equality/range predicate. */
  private filterScanPlan(filter?: FilterInput): FilterScanPlan | undefined {
    if (!filter || typeof filter !== 'object') return undefined;
    if ('op' in filter) {
      const f = filter as { op?: string; field?: string; value?: unknown; children?: readonly FilterInput[] };
      if (f.op === 'and' && f.children?.length) {
        const children = f.children.map((child) => this.filterScanPlan(child));
        const first = children[0];
        if (!first || children.some((child) => !child || child.field !== first.field || child.index !== first.index)) return undefined;
        const range: KeyRangeQuery = {};
        for (const child of children as FilterScanPlan[]) Object.assign(range, child.range);
        return { field: first.field, ...(first.index ? { index: first.index } : {}), range };
      }
      if (!f.field) return undefined;
      const source = this.sourceForField(f.field);
      if (!source) return undefined;
      if (f.op === 'eq') return { field: f.field, ...source, range: { lower: f.value as IDBValidKey, upper: f.value as IDBValidKey } };
      if (f.op === 'gt' || f.op === 'gte') {
        return { field: f.field, ...source, range: { lower: f.value as IDBValidKey, lowerOpen: f.op === 'gt' } };
      }
      if (f.op === 'lt' || f.op === 'lte') {
        return { field: f.field, ...source, range: { upper: f.value as IDBValidKey, upperOpen: f.op === 'lt' } };
      }
      return undefined;
    }
    const keys = Object.keys(filter);
    if (keys.length !== 1) return undefined;
    const field = keys[0]!;
    const value = (filter as Record<string, unknown>)[field];
    const source = this.sourceForField(field);
    if (!source || value == null) return undefined;
    if (!isOperatorObject(value)) {
      return { field, ...source, range: { lower: value as IDBValidKey, upper: value as IDBValidKey } };
    }
    const operators = value as Record<string, unknown>;
    if (Object.keys(operators).some((op) => !['$eq', '$gt', '$gte', '$lt', '$lte'].includes(op))) return undefined;
    if ('$eq' in operators) {
      return { field, ...source, range: { lower: operators.$eq as IDBValidKey, upper: operators.$eq as IDBValidKey } };
    }
    const range: KeyRangeQuery = {};
    if ('$gt' in operators) Object.assign(range, { lower: operators.$gt as IDBValidKey, lowerOpen: true });
    else if ('$gte' in operators) Object.assign(range, { lower: operators.$gte as IDBValidKey });
    if ('$lt' in operators) Object.assign(range, { upper: operators.$lt as IDBValidKey, upperOpen: true });
    else if ('$lte' in operators) Object.assign(range, { upper: operators.$lte as IDBValidKey });
    return Object.keys(range).length > 0 ? { field, ...source, range } : undefined;
  }

  private sourceForField(field: string): { index?: string } | undefined {
    if (field === this.schema.keyPath) return {};
    for (const [name, definition] of Object.entries(this.schema.indexes ?? {})) {
      const keyPath = definition.keyPath ?? name;
      if (keyPath === field) return { index: name };
    }
    return undefined;
  }

  private async scan(filter?: FilterInput, query?: ScanQuery): Promise<TDoc[]> {
    const plan = this.filterScanPlan(filter);
    const plannedQuery: ScanQuery = plan
      ? { ...(plan.index ? { index: plan.index } : {}), range: plan.range }
      : {};
    const rows = await this.driver.scan<TDoc>(this.schema.name, query ?? plannedQuery);
    return rows.filter(compileMatcher<TDoc>(filter));
  }

  // ── MinimalRepo ───────────────────────────────────────────────────────────

  async getById(id: string, _options?: QueryOptions): Promise<TDoc | null> {
    const doc = await this.driver.get<TDoc>(this.schema.name, id);
    return doc ?? null;
  }

  async getAll(params?: PaginationParams<TDoc>, _options?: QueryOptions): Promise<TDoc[]> {
    const filter = params?.filters as FilterInput | undefined;
    const filterPlan = this.filterScanPlan(filter);
    const sort = params?.sort as string | Record<string, unknown> | undefined;
    const sortEntries = sortEntriesOf(sort);
    const singleSort = sortEntries.length === 1 ? sortEntries[0] : undefined;
    const sortSource = singleSort ? this.sourceForField(singleSort[0]) : undefined;
    const sameSource = !filterPlan || !singleSort
      ? true
      : filterPlan.field === singleSort[0];
    const sortCovered = !sort || (!!singleSort && !!sortSource && sameSource);
    const source = filterPlan ?? (singleSort && sortSource ? { field: singleSort[0], ...sortSource, range: {} } : undefined);
    const page = params?.page;
    const limit = params?.limit;
    const start = limit != null && page && page > 1 ? (page - 1) * limit : 0;
    const boundedInDriver = limit != null && sortCovered && (!filter || !!filterPlan);
    let rows = await this.scan(filter, {
      ...(source?.index ? { index: source.index } : {}),
      ...(filterPlan ? { range: filterPlan.range } : {}),
      ...(singleSort && sortCovered && singleSort[1] === -1 ? { direction: 'prev' as const } : {}),
      ...(boundedInDriver ? { offset: start, limit } : {}),
    });
    if (sort && !sortCovered) rows = [...rows].sort(comparator<TDoc>(sort));
    if (limit != null && !boundedInDriver) {
      rows = rows.slice(start, start + limit);
    }
    return rows;
  }

  async create(data: Partial<TDoc>, _options?: WriteOptions): Promise<TDoc> {
    await this.driver.add<Partial<TDoc>>(this.schema.name, data);
    return data as TDoc;
  }

  async update(id: string, data: Partial<TDoc>, _options?: WriteOptions): Promise<TDoc | null> {
    const keyPath = this.schema.keyPath;
    const patchKey = (data as Record<string, unknown>)[keyPath];
    if (patchKey !== undefined && patchKey !== id) throw new WebDbKeyMutationError(keyPath, id, patchKey);
    return this.driver.transaction([this.schema.name], 'readwrite', async (tx) => {
      const existing = await tx.get<TDoc>(this.schema.name, id);
      if (existing === undefined) return null;
      const merged = { ...existing, ...data } as TDoc;
      await tx.put<TDoc>(this.schema.name, merged);
      return merged;
    });
  }

  async delete(id: string, _options?: DeleteOptions): Promise<DeleteResult | null> {
    return this.driver.transaction([this.schema.name], 'readwrite', async (tx) => {
      const existing = await tx.get<TDoc>(this.schema.name, id);
      if (existing === undefined) return null;
      await tx.delete(this.schema.name, id);
      return { message: 'Deleted', id };
    });
  }

  // ── StandardRepo slice (portable, IndexedDB-cheap) ────────────────────────

  /** All docs matching a filter (Filter IR or flat record). No pagination. */
  find(filter?: FilterInput, _options?: QueryOptions): Promise<TDoc[]> {
    return this.scan(filter);
  }

  /**
   * Every matching doc, optionally sorted and capped — repo-core `findAll`. No
   * pagination envelope and no count round-trip; sort runs before limit.
   */
  findAll(filter?: FilterInput, options: FindAllOptions = {}): Promise<TDoc[]> {
    const sort = options.sort as string | Record<string, unknown> | undefined;
    return this.getAll({
      ...(filter ? { filters: filter } : {}),
      ...(sortEntriesOf(sort).length ? { sort: Object.fromEntries(sortEntriesOf(sort)) } : {}),
      ...(options.limit != null ? { limit: options.limit } : {}),
    } as PaginationParams<TDoc>);
  }

  /**
   * Atomic compare-and-set state transition — repo-core `claim`. Moves the doc
   * from `transition.from` (a value or any of an array) to `transition.to` on
   * `transition.field` (default `status`), only when every `transition.where`
   * predicate also holds, writing `patch` alongside. Returns the updated doc, or
   * `null` when the doc is missing, not in a `from` state, or fails `where` —
   * the race-loss signal. Read, check and write share one readwrite transaction.
   */
  async claim(
    id: string,
    transition: ClaimTransition,
    patch: Partial<TDoc> | Record<string, unknown> = {},
    _options?: WriteOptions,
  ): Promise<TDoc | null> {
    const store = this.schema.name;
    const field = transition.field ?? 'status';
    const keyPath = this.schema.keyPath as string;
    const apply = compileClaimUpdate<TDoc>(patch as Record<string, unknown>, field, transition.to);
    const from: readonly unknown[] = Array.isArray(transition.from) ? transition.from : [transition.from];
    // Canonical CAS keys win over duplicates in a flat `where` (as on sqlitekit).
    let where = transition.where as FilterInput | undefined;
    if (where && !('op' in where)) {
      const { [field]: _state, [keyPath]: _key, ...rest } = where as Record<string, unknown>;
      where = Object.keys(rest).length ? rest : undefined;
    }
    const guard = where ? compileMatcher<TDoc>(where) : undefined;

    return this.driver.transaction([store], 'readwrite', async (tx) => {
      const doc = await tx.get<TDoc>(store, id);
      if (doc === undefined) return null;
      const current = (doc as Record<string, unknown>)[field];
      if (!from.some((value) => sameValue(current, value))) return null;
      if (guard && !guard(doc)) return null;
      const next = apply(doc);
      const nextKey = (next as Record<string, unknown>)[keyPath];
      if (nextKey !== id) throw new WebDbKeyMutationError(keyPath, id, nextKey);
      await tx.put<TDoc>(store, next);
      return next;
    });
  }

  /** Insert-or-replace by primary key. */
  async upsert(data: TDoc, _options?: WriteOptions): Promise<TDoc> {
    await this.driver.put<TDoc>(this.schema.name, data);
    return data;
  }

  /** Insert-or-replace many in one transaction. */
  putMany(data: readonly TDoc[]): Promise<void> {
    return this.driver.putMany<TDoc>(this.schema.name, data);
  }

  /** Count, optionally filtered. */
  async count(filter?: FilterInput): Promise<number> {
    if (!filter) return this.driver.count(this.schema.name);
    return (await this.scan(filter)).length;
  }

  /** Remove every document in the store. */
  clear(): Promise<void> {
    return this.driver.clear(this.schema.name);
  }
}
