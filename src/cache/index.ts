import {
  CacheEngine,
  createMemoryCacheAdapter,
  scheduleBackground,
  type CacheAdapter,
  type CacheOptions,
} from '@classytic/repo-core/cache';
import type { PaginationParams, QueryOptions, WriteOptions, DeleteOptions, DeleteResult } from '@classytic/repo-core/repository';
import type { WebRepository } from '../repository/index.js';

export type QueryKey = string | readonly unknown[];

export interface QuerySnapshot<TData = unknown> {
  readonly status: 'idle' | 'loading' | 'success' | 'error';
  readonly data: TData | undefined;
  readonly error: Error | undefined;
  readonly isFetching: boolean;
  readonly isOptimistic: boolean;
  readonly updatedAt: number | undefined;
}

export interface WebQueryCacheOptions {
  adapter?: CacheAdapter;
  defaults?: CacheOptions;
  prefix?: string;
  jitter?: number;
}

export interface OptimisticMutationOptions<TData, TResult> extends CacheOptions {
  mutation: () => Promise<TResult>;
  update: (current: TData | undefined) => TData;
  reconcile?: (result: TResult, optimistic: TData) => TData;
  rollbackOnError?: boolean;
}

interface ResolvedOptions {
  staleTime: number;
  gcTime: number;
  tags: readonly string[];
  bypass: boolean;
  swr: boolean;
  enabled: boolean;
  key?: string;
}

const IDLE_SNAPSHOT: QuerySnapshot<never> = {
  status: 'idle',
  data: undefined,
  error: undefined,
  isFetching: false,
  isOptimistic: false,
  updatedAt: undefined,
};

function stableSerialize(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (typeof value === 'bigint') return `bigint:${value.toString()}`;
  if (value instanceof Date) return `date:${value.toISOString()}`;
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableSerialize(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function serializeQueryKey(key: QueryKey): string {
  return typeof key === 'string' ? key : `webdb:${stableSerialize(key)}`;
}

/**
 * Framework-independent reactive cache. `subscribe` + `getSnapshot` are
 * directly compatible with React's `useSyncExternalStore` and equally usable
 * from Vue/Svelte/vanilla adapters.
 */
export class WebQueryCache {
  private readonly adapter: CacheAdapter;
  private readonly engine: CacheEngine;
  private readonly defaults: CacheOptions;
  private readonly snapshots = new Map<string, QuerySnapshot<unknown>>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly tags = new Map<string, readonly string[]>();
  private readonly pending = new Map<string, Promise<unknown>>();

  constructor(options: WebQueryCacheOptions = {}) {
    this.adapter = options.adapter ?? createMemoryCacheAdapter();
    this.engine = new CacheEngine(this.adapter, {
      prefix: options.prefix ?? 'webdb',
      ...(options.jitter === undefined ? {} : { jitter: options.jitter }),
    });
    this.defaults = { staleTime: 0, gcTime: 300, swr: true, ...options.defaults };
  }

  getSnapshot<TData>(queryKey: QueryKey): QuerySnapshot<TData> {
    return (this.snapshots.get(serializeQueryKey(queryKey)) ?? IDLE_SNAPSHOT) as QuerySnapshot<TData>;
  }

  subscribe(queryKey: QueryKey, listener: () => void): () => void {
    const key = serializeQueryKey(queryKey);
    const listeners = this.listeners.get(key) ?? new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(key);
    };
  }

  async fetchQuery<TData>(
    queryKey: QueryKey,
    fetcher: () => Promise<TData>,
    options?: CacheOptions,
  ): Promise<TData> {
    const key = serializeQueryKey(queryKey);
    const resolved = this.resolve(options);
    this.tags.set(key, resolved.tags);
    const cached = await this.engine.get<TData>(key, resolved);
    if (cached.status === 'fresh') {
      this.publish(key, { status: 'success', data: cached.data, error: undefined, isFetching: false, isOptimistic: false, updatedAt: Date.now() });
      return cached.data as TData;
    }
    if (cached.status === 'stale') {
      this.publish(key, { status: 'success', data: cached.data, error: undefined, isFetching: true, isOptimistic: false, updatedAt: Date.now() });
      scheduleBackground(() => {
        void this.refresh(key, fetcher, resolved).catch(() => undefined);
      });
      return cached.data as TData;
    }
    return this.refresh(key, fetcher, resolved);
  }

  prefetchQuery<TData>(queryKey: QueryKey, fetcher: () => Promise<TData>, options?: CacheOptions): Promise<TData> {
    return this.fetchQuery(queryKey, fetcher, options);
  }

  async setQueryData<TData>(queryKey: QueryKey, data: TData, options?: CacheOptions): Promise<void> {
    const key = serializeQueryKey(queryKey);
    const resolved = this.resolve(options);
    this.tags.set(key, resolved.tags);
    await this.engine.set(key, data, resolved);
    this.publish(key, { status: 'success', data, error: undefined, isFetching: false, isOptimistic: false, updatedAt: Date.now() });
  }

  async mutate<TData, TResult>(
    queryKey: QueryKey,
    options: OptimisticMutationOptions<TData, TResult>,
  ): Promise<TResult> {
    const key = serializeQueryKey(queryKey);
    const before = this.getSnapshot<TData>(key);
    const resolved = this.resolve(options);
    const optimistic = options.update(before.data);
    this.tags.set(key, resolved.tags);
    this.publish(key, { status: 'success', data: optimistic, error: undefined, isFetching: false, isOptimistic: true, updatedAt: Date.now() });
    try {
      await this.engine.set(key, optimistic, resolved);
      const result = await options.mutation();
      const finalData = options.reconcile?.(result, optimistic) ?? optimistic;
      await this.engine.set(key, finalData, resolved);
      this.publish(key, { status: 'success', data: finalData, error: undefined, isFetching: false, isOptimistic: false, updatedAt: Date.now() });
      return result;
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      if (options.rollbackOnError !== false) {
        if (before.status === 'success') await this.engine.set(key, before.data, resolved);
        else await this.adapter.delete(key);
        this.publish(key, { ...before, status: 'error', error, isFetching: false, isOptimistic: false });
      } else {
        this.publish(key, { status: 'error', data: optimistic, error, isFetching: false, isOptimistic: false, updatedAt: Date.now() });
      }
      throw error;
    }
  }

  async invalidateTags(tags: readonly string[]): Promise<number> {
    const removed = await this.engine.invalidateByTags(tags);
    for (const [key, entryTags] of this.tags) {
      if (!entryTags.some((tag) => tags.includes(tag))) continue;
      this.snapshots.delete(key);
      this.notify(key);
    }
    return removed;
  }

  async removeQuery(queryKey: QueryKey): Promise<void> {
    const key = serializeQueryKey(queryKey);
    await this.adapter.delete(key);
    this.snapshots.delete(key);
    this.tags.delete(key);
    this.notify(key);
  }

  async clear(): Promise<void> {
    await this.engine.clear();
    const keys = [...this.snapshots.keys()];
    this.snapshots.clear();
    this.tags.clear();
    for (const key of keys) this.notify(key);
  }

  private resolve(options?: CacheOptions): ResolvedOptions {
    const merged = { ...this.defaults, ...options };
    return {
      staleTime: Math.max(0, merged.staleTime ?? 0),
      gcTime: Math.max(0, merged.gcTime ?? 300),
      tags: [...new Set(merged.tags ?? [])],
      bypass: merged.bypass ?? false,
      swr: merged.swr ?? true,
      enabled: merged.enabled ?? true,
      ...(merged.key === undefined ? {} : { key: merged.key }),
    };
  }

  private refresh<TData>(key: string, fetcher: () => Promise<TData>, options: ResolvedOptions): Promise<TData> {
    const existing = this.pending.get(key) as Promise<TData> | undefined;
    if (existing && !options.bypass) return existing;
    const previous = this.getSnapshot<TData>(key);
    this.publish(key, { ...previous, status: previous.data === undefined ? 'loading' : previous.status, error: undefined, isFetching: true });
    let request!: Promise<TData>;
    request = (async () => {
      try {
        const data = await fetcher();
        if (options.enabled) await this.engine.set(key, data, options);
        this.publish(key, { status: 'success', data, error: undefined, isFetching: false, isOptimistic: false, updatedAt: Date.now() });
        return data;
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        this.publish(key, { ...previous, status: 'error', error, isFetching: false, isOptimistic: false });
        throw error;
      } finally {
        if (this.pending.get(key) === request) this.pending.delete(key);
      }
    })();
    this.pending.set(key, request);
    return request;
  }

  private publish<TData>(key: string, snapshot: QuerySnapshot<TData>): void {
    this.snapshots.set(key, snapshot as QuerySnapshot<unknown>);
    this.notify(key);
  }

  private notify(key: string): void {
    for (const listener of this.listeners.get(key) ?? []) listener();
  }
}

export interface CachedRepositoryOptions {
  name: string;
  defaults?: CacheOptions;
}

/** Repository facade that keeps entity reads reactive and writes optimistic. */
export class CachedWebRepository<TDoc> {
  constructor(
    readonly repository: WebRepository<TDoc>,
    readonly cache: WebQueryCache,
    private readonly options: CachedRepositoryOptions,
  ) {}

  keyById(id: string): readonly unknown[] {
    return ['repository', this.options.name, 'by-id', id];
  }

  keyList(params?: PaginationParams<TDoc>): readonly unknown[] {
    return ['repository', this.options.name, 'list', params ?? null];
  }

  subscribeById(id: string, listener: () => void): () => void {
    return this.cache.subscribe(this.keyById(id), listener);
  }

  getById(id: string, options?: QueryOptions & { cache?: CacheOptions }): Promise<TDoc | null> {
    return this.cache.fetchQuery(this.keyById(id), () => this.repository.getById(id, options), this.cacheOptions(options?.cache, [`entity:${this.options.name}:${id}`]));
  }

  getAll(params?: PaginationParams<TDoc>, options?: QueryOptions & { cache?: CacheOptions }): Promise<TDoc[]> {
    return this.cache.fetchQuery(this.keyList(params), () => this.repository.getAll(params, options), this.cacheOptions(options?.cache, [`list:${this.options.name}`]));
  }

  async create(data: Partial<TDoc>, options?: WriteOptions): Promise<TDoc> {
    const created = await this.repository.create(data, options);
    const id = this.idOf(created);
    await this.cache.setQueryData(this.keyById(id), created, this.cacheOptions(undefined, [`entity:${this.options.name}:${id}`]));
    await this.cache.invalidateTags([`list:${this.options.name}`]);
    return created;
  }

  async update(id: string, patch: Partial<TDoc>, options?: WriteOptions): Promise<TDoc | null> {
    if (this.cache.getSnapshot<TDoc | null>(this.keyById(id)).status === 'idle') await this.getById(id);
    const result = await this.cache.mutate<TDoc | null, TDoc | null>(this.keyById(id), {
      ...this.cacheOptions(undefined, [`entity:${this.options.name}:${id}`]),
      update: (current) => current == null ? null : { ...current, ...patch },
      mutation: () => this.repository.update(id, patch, options),
      reconcile: (result) => result,
    });
    await this.cache.invalidateTags([`list:${this.options.name}`]);
    return result;
  }

  async delete(id: string, options?: DeleteOptions): Promise<DeleteResult | null> {
    if (this.cache.getSnapshot<TDoc | null>(this.keyById(id)).status === 'idle') await this.getById(id);
    const result = await this.cache.mutate<TDoc | null, DeleteResult | null>(this.keyById(id), {
      ...this.cacheOptions(undefined, [`entity:${this.options.name}:${id}`]),
      update: () => null,
      mutation: () => this.repository.delete(id, options),
      reconcile: () => null,
    });
    await this.cache.invalidateTags([`list:${this.options.name}`]);
    return result;
  }

  private cacheOptions(overrides: CacheOptions | undefined, tags: readonly string[]): CacheOptions {
    return { ...this.options.defaults, ...overrides, tags: [...new Set([...(this.options.defaults?.tags ?? []), ...(overrides?.tags ?? []), ...tags])] };
  }

  private idOf(doc: TDoc): string {
    const id = (doc as Record<string, unknown>)[this.repository.idField];
    if (typeof id !== 'string') throw new Error(`Cached repository requires a string key at "${this.repository.idField}".`);
    return id;
  }
}

export function createWebQueryCache(options?: WebQueryCacheOptions): WebQueryCache {
  return new WebQueryCache(options);
}

export function createCachedRepository<TDoc>(
  repository: WebRepository<TDoc>,
  cache: WebQueryCache,
  options: CachedRepositoryOptions,
): CachedWebRepository<TDoc> {
  return new CachedWebRepository(repository, cache, options);
}
