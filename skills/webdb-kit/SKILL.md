---
name: webdb-kit
description: Build, review, or troubleshoot typed browser data layers using @classytic/webdb-kit. Use for IndexedDB repositories, offline-capable POS or field apps, browser extensions, local editor state, schemas, indexes, migrations, transactions, pagination, caching, and optimistic mutations.
---

# WebDB Kit

Use `@classytic/webdb-kit` as a small local database layer that follows the
`@classytic/repo-core` contract. Keep it independent from Arc and from any
specific UI framework or backend.

## Choose the storage first

- Use `localStorage` for a few string settings.
- Use webdb-kit for structured records, indexes, transactions, migrations, and
  offline application state.
- Use a hosted backend when the requirement is authentication, server storage,
  realtime delivery, or managed synchronization.
- For a media editor, store project metadata, timelines, drafts, and small blobs
  here. Store very large media in OPFS, File System Access, or a file service.
- Add Yjs or Automerge separately when true collaborative editing is required.

Do not describe webdb-kit as a Firebase replacement. It does not currently
provide automatic backend sync, authentication, conflict resolution, or CRDTs.

## Import the minimum surface

Never import from the package root. Select explicit subpaths:

```ts
import { openDatabase } from '@classytic/webdb-kit/database';
import { defineStore } from '@classytic/webdb-kit/schema';
```

Use these only when required:

- `/cache` for memory caching, subscriptions, SWR, and optimistic rollback
- `/driver/memory` for tests and SSR
- `/filter` for filter utilities
- `/errors` for stable error handling
- `/repository` or `/driver` when extending package internals

## Implement a repository

```ts
type Item = { id: string; category: string; updatedAt: number };

const items = defineStore<Item>({
  name: 'items',
  keyPath: 'id',
  indexes: { category: {}, updatedAt: {} },
});

const db = await openDatabase({ name: 'app', version: 1, stores: [items] });
const repo = db.repository(items);
```

Declare indexes for fields used by frequent equality, range, or sort queries.
Use `getAll({ page, limit, sort })` for ordinary pages and portable repo-core
filters when the same query must run against local and server repositories.

## Preserve correctness

- Put related writes in `db.transaction(...)`.
- Keep transaction and migration callbacks synchronous with respect to external
  work: never await fetches, timers, or unrelated application tasks inside them.
- Add an explicit migration for every database version change.
- Never mutate a store's primary key through `update`.
- Treat `/cache` as ephemeral UI acceleration; IndexedDB remains durable storage.
- Let cached optimistic writes roll back on repository failure.
- Model backend synchronization as a separate outbox/sync layer using repo-core
  contracts. Do not introduce an Arc dependency.

## Work on this package

Inspect `package.json` exports and existing source patterns before adding a
public API. Add a focused subpath instead of a root re-export when a feature is
optional. Avoid framework dependencies and preserve the memory-driver parity.

Run before completing changes:

```sh
npm run typecheck
npm run typecheck:tests
npm test
npm run build
```
