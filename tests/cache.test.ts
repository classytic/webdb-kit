import { describe, expect, it, vi } from 'vitest';
import { createCachedRepository, createWebQueryCache } from '../src/cache/index.js';
import { openDatabase } from '../src/database.js';
import { createMemoryDriver } from '../src/driver/memory.js';
import { defineStore } from '../src/schema/index.js';

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('WebQueryCache', () => {
  it('serves a fresh cached value without calling the fetcher twice', async () => {
    const cache = createWebQueryCache({ defaults: { staleTime: 60, gcTime: 60 } });
    let calls = 0;
    const fetcher = async () => ++calls;
    expect(await cache.fetchQuery(['count'], fetcher)).toBe(1);
    expect(await cache.fetchQuery(['count'], fetcher)).toBe(1);
    expect(calls).toBe(1);
  });

  it('deduplicates concurrent cache misses with one in-flight request', async () => {
    const cache = createWebQueryCache({ defaults: { staleTime: 60 } });
    const work = deferred<number>();
    let calls = 0;
    const fetcher = () => {
      calls += 1;
      return work.promise;
    };
    const first = cache.fetchQuery(['shared'], fetcher);
    const second = cache.fetchQuery(['shared'], fetcher);
    await vi.waitFor(() => expect(calls).toBe(1));
    work.resolve(42);
    expect(await Promise.all([first, second])).toEqual([42, 42]);
  });

  it('publishes optimistic data and rolls back after a failed mutation', async () => {
    const cache = createWebQueryCache({ defaults: { staleTime: 60 } });
    const key = ['product', 'p1'] as const;
    await cache.setQueryData(key, { id: 'p1', stock: 5 });
    const work = deferred<void>();
    let notifications = 0;
    cache.subscribe(key, () => { notifications += 1; });
    const mutation = cache.mutate<{ id: string; stock: number }, void>(key, {
      update: (current) => ({ ...current!, stock: current!.stock - 1 }),
      mutation: () => work.promise,
    });
    expect(cache.getSnapshot<{ id: string; stock: number }>(key)).toMatchObject({
      data: { id: 'p1', stock: 4 },
      isOptimistic: true,
    });
    work.reject(new Error('server rejected'));
    await expect(mutation).rejects.toThrow('server rejected');
    expect(cache.getSnapshot<{ id: string; stock: number }>(key)).toMatchObject({
      data: { id: 'p1', stock: 5 },
      status: 'error',
      isOptimistic: false,
    });
    expect(notifications).toBeGreaterThanOrEqual(2);
  });

  it('invalidates tagged entries and fetches them again', async () => {
    const cache = createWebQueryCache({ defaults: { staleTime: 60 } });
    let calls = 0;
    const fetcher = async () => ++calls;
    await cache.fetchQuery(['catalog'], fetcher, { tags: ['catalog'] });
    await cache.invalidateTags(['catalog']);
    expect(cache.getSnapshot(['catalog']).status).toBe('idle');
    expect(await cache.fetchQuery(['catalog'], fetcher, { tags: ['catalog'] })).toBe(2);
  });

  it('serves stale data immediately and revalidates it in the background', async () => {
    const cache = createWebQueryCache({ defaults: { staleTime: 0, gcTime: 60, swr: true } });
    const key = ['dashboard'] as const;
    await cache.setQueryData(key, 'old');
    const served = await cache.fetchQuery(key, async () => 'fresh');
    expect(served).toBe('old');
    expect(cache.getSnapshot<string>(key)).toMatchObject({ data: 'old', isFetching: true });
    await vi.waitFor(() => expect(cache.getSnapshot<string>(key)).toMatchObject({ data: 'fresh', isFetching: false }));
  });
});

interface Product {
  id: string;
  name: string;
  stock: number;
}

const products = defineStore<Product>({ name: 'products', keyPath: 'id' });

describe('CachedWebRepository', () => {
  it('keeps entity snapshots coherent across repository updates and deletes', async () => {
    const db = await openDatabase({ name: 'cached-repository', version: 1, stores: [products], driver: createMemoryDriver() });
    const repository = db.repository(products);
    await repository.create({ id: 'p1', name: 'Tea', stock: 5 });
    const cache = createWebQueryCache({ defaults: { staleTime: 60 } });
    const cached = createCachedRepository(repository, cache, { name: 'products' });

    expect(await cached.getById('p1')).toMatchObject({ stock: 5 });
    expect(await cached.update('p1', { stock: 4 })).toMatchObject({ stock: 4 });
    expect(cache.getSnapshot<Product | null>(cached.keyById('p1'))).toMatchObject({ data: { stock: 4 }, isOptimistic: false });
    await cached.delete('p1');
    expect(cache.getSnapshot<Product | null>(cached.keyById('p1')).data).toBeNull();
    db.close();
  });
});
