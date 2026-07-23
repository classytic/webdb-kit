# webdb-kit architecture and delivery roadmap

Status: proposal for `0.x` development  
Last reviewed: 2026-07-23

## 1. Product decision

`@classytic/webdb-kit` should be a small, framework-independent repository and
offline-data toolkit for browsers, workers, PWAs, and browser extensions. It
should preserve the `@classytic/repo-core` contract used by Classytic's server
kits while letting applications opt into larger capabilities through explicit
subpath imports.

It should not become:

- another monolithic IndexedDB ORM;
- a home-grown CRDT or Operational Transformation implementation;
- a UI state library;
- a service-worker framework;
- a claim that local persistence alone is "offline-first".

The differentiator is the portable repository contract plus small composable
browser capabilities: indexed persistence, safe migrations, cursor queries,
change notifications, an optional durable outbox, and adapters to mature sync
and collaborative-data engines.

## 2. Design principles

1. **Subpaths are the product boundary.** There is no root barrel. Consumers
   pay only for the capability they import.
2. **Contracts are smaller than runtimes.** Pure types and tiny helpers live in
   their own entries. Relays, schedulers, service-worker helpers, search
   engines, and collaboration providers are opt-in.
3. **Repository writes are correct before they are convenient.** Atomicity,
   migration safety, deterministic errors, cancellation, and idempotency are
   part of the contract.
4. **IndexedDB primitives are pushed down.** Range filtering, ordering, limits,
   counts, and cursors must not require loading an entire store.
5. **Sync is protocol-neutral.** The core defines records, checkpoints,
   mutations, acknowledgements, and conflicts. HTTP/WebSocket/SSE transports
   and vendor sync engines are adapters.
6. **Collaboration is a separate data model.** CRUD record synchronization and
   Google-Sheets-style concurrent cell/text editing are not the same problem.
7. **Progressive enhancement is mandatory.** Optional modern APIs are feature
   detected. Correctness cannot depend on Background Sync, Web Locks,
   `scheduler.yield()`, or a permanently alive service worker.
8. **Browser and extension shutdown is normal.** Every durable operation must
   recover after a tab, worker, or browser terminates between steps.

## 3. Package surface

Follow the flat, explicit export style used by `@classytic/primitives`. Source
folders may be nested by capability, while public subpaths remain short.

### Foundation: dependency-free or existing `repo-core` peer only

| Subpath | Purpose | Runtime dependency |
|---|---|---|
| `/database` | Open/close database, repository factory, durability status | none |
| `/schema` | Typed stores, indexes, database schema, migrations | none |
| `/repository` | `MinimalRepo` implementation and browser-safe extensions | `repo-core` peer |
| `/query` | Typed scan/range/order/cursor query contract | none |
| `/filter` | Portable Filter IR matcher and query-plan extraction | `repo-core` peer |
| `/errors` | Stable normalized error classes and error-code guards | none |
| `/driver` | Driver and transaction contracts only | none |
| `/driver/indexeddb` | Native IndexedDB implementation | none initially |
| `/driver/memory` | Deterministic test/SSR implementation | none |

### Optional capabilities

| Subpath | Purpose | Loading rule |
|---|---|---|
| `/changes` | Change event contract and local subscription coordinator | explicit import |
| `/changes/broadcast-channel` | Cross-tab/worker invalidation | explicit import |
| `/outbox` | Outbox types, mutation envelope, conflict contracts | explicit import |
| `/outbox/store` | IndexedDB outbox store | explicit import |
| `/outbox/relay` | Push/pull loop, leases, retries, DLQ | explicit import |
| `/sync` | Transport-neutral sync contracts and coordinator | explicit import |
| `/sync/http` | Fetch-based batch transport | explicit import |
| `/sync/service-worker` | PWA Background Sync integration | explicit import |
| `/sync/extension` | MV3 alarm/startup/online integration | explicit import |
| `/search` | Search adapter contract and indexed prefix helpers | explicit import |
| `/search/minisearch` | Optional MiniSearch adapter | optional peer dependency |
| `/validation` | Standard Schema integration | explicit import |
| `/adapters/dexie` | Repository driver backed by Dexie | optional peer dependency |
| `/adapters/tanstack-db` | Collection bridge | optional peer dependency |
| `/collab` | CRDT-provider-neutral document contract | explicit import |
| `/collab/yjs` | Yjs + y-indexeddb bridge | optional peer dependencies |
| `/collab/automerge` | Automerge Repo bridge | optional peer dependencies |

Do not expose wildcard export maps. Each public entry must have an explicit
`types` and `default` target and a smoke test that imports only that subpath.
Optional peers must use `peerDependenciesMeta.optional: true` and must never be
referenced by a foundation entry.

## 4. Source organization

```text
src/
  database/
    database.ts
    durability.ts
    lifecycle.ts
  schema/
    types.ts
    define-store.ts
    migrations.ts
  repository/
    repository.ts
    contract.ts
    writes.ts
  query/
    types.ts
    planner.ts
    cursor.ts
    token.ts
  filter/
    matcher.ts
    extract.ts
  driver/
    contract.ts
    indexeddb/
      driver.ts
      transaction.ts
      migration.ts
      cursor.ts
    memory/
      driver.ts
  changes/
    contract.ts
    local.ts
    broadcast-channel.ts
  outbox/
    contract.ts
    envelope.ts
    store.ts
    relay.ts
    retry.ts
  sync/
    contract.ts
    coordinator.ts
    http.ts
    service-worker.ts
    extension.ts
  search/
    contract.ts
    prefix.ts
    minisearch.ts
  validation/
    standard-schema.ts
  collab/
    contract.ts
    yjs.ts
    automerge.ts
  errors/
    errors.ts
```

The build entry map flattens these into the public subpaths. Internal modules
are not importable through `package.json#exports`.

## 5. Core contracts

### 5.1 Keys and schemas

- Infer the repository key type from `keyPath`; do not hard-code `string`.
- Restrict simple key paths to valid keys of `TDoc` and provide an explicit
  escape hatch for nested paths.
- Type index key paths separately from index names.
- Support compound key paths and `IDBValidKey` values.
- Allow `autoIncrement` only when the repository create type reflects an
  optional key and the returned document reflects a present key.
- Reject duplicate store/index names and invalid schema combinations before
  opening IndexedDB.

### 5.2 Migrations

Schema version upgrades require ordered migration steps:

```ts
defineDatabase({
  name: 'app',
  version: 3,
  stores: [notes],
  migrations: {
    2: ({ schema }) => schema.createIndex('notes', 'byUpdatedAt', 'updatedAt'),
    3: async ({ store }) => store('notes').mutateEach(upgradeNote),
  },
})
```

Requirements:

- detect missing migration versions;
- support store/index create, delete, and recreate operations;
- expose old/new version and the native upgrade transaction;
- keep migration work inside the upgrade transaction;
- forbid network or timer waits during migrations;
- make data-transform helpers cursor based;
- emit actionable `MigrationError` details;
- test upgrades from every supported historical version, not only fresh opens;
- document that changing an object-store key path requires store recreation and
  data copying.

### 5.3 Transactions and writes

Add an explicit transaction contract shared by IndexedDB and memory drivers:

```ts
await db.transaction([notes, outbox], 'readwrite', async (tx) => {
  await tx.repository(notes).update(id, patch)
  await tx.repository(outbox).create(mutation)
})
```

Repository `update` must perform get/merge/put in one transaction and reject a
primary-key change. Document and mutation/outbox writes must be atomic when the
outbox is enabled.

Offer bulk modes explicitly:

- `atomic: true`: one bounded transaction;
- `atomic: false`: configurable chunks with progress and partial-result data;
- `AbortSignal` support;
- `AsyncIterable<T>` input for imports;
- time-budgeted yielding between non-atomic chunks. Use `scheduler.yield()`
  only after feature detection, with a zero-delay timer fallback.

### 5.4 Query and pagination

Replace repository-level `getAll()` scans with a driver cursor contract that
can push down:

- primary/index equality;
- open and closed ranges;
- compound key ranges;
- ascending/descending direction;
- unique cursors;
- limit;
- indexed count;
- projection to keys where possible.

Provide two pagination modes:

```ts
repo.list({ page: 2, limit: 25 })
repo.page({ orderBy: 'updatedAt', first: 25, after: token })
```

Offset pagination remains compatible with `repo-core`; keyset pagination is
the recommended large-data API. Cursor tokens must be versioned, opaque,
URL-safe, validated, and include a deterministic primary-key tiebreaker.

The planner should choose one useful index, then run residual predicates. It
does not need to emulate SQL. Development mode may expose `explain()` so users
can see `index`, `range`, `residual`, `sortInMemory`, and estimated risks.

### 5.5 Search

Core search supports indexed exact, range, and normalized prefix queries only.
IndexedDB has no native full-text search.

The optional search contract should support:

- `index`, `remove`, `search`, `rebuild`, and `status`;
- document-version markers so stale search entries are detectable;
- resumable rebuilds;
- locale-aware normalization supplied by the application;
- result IDs that are resolved through the repository;
- a MiniSearch adapter as the first implementation.

Do not couple full-text search-index mutation to repository internals until an
atomic/recoverable consistency strategy is specified.

## 6. Offline outbox and synchronization

### 6.1 Reuse, do not duplicate, canonical event contracts

`@classytic/primitives/outbox` already owns the Classytic server event-outbox
contract. `webdb-kit` should import its types when interoperating with domain
events, not redefine those class identities.

Browser data synchronization needs an additional mutation contract because a
CRUD mutation is not necessarily a domain event:

```ts
interface SyncMutation<TPayload = unknown> {
  id: string                 // globally unique idempotency key
  clientId: string
  sequence: number           // monotonic per client
  collection: string
  entityId: IDBValidKey
  operation: 'insert' | 'update' | 'delete'
  baseRevision?: string
  payload?: TPayload
  createdAt: string
  attempts: number
  visibleAt: string
  lease?: { owner: string; expiresAt: string }
  status: 'pending' | 'sending' | 'failed' | 'dead-letter'
}
```

An adapter may translate acknowledged mutations into domain events, but the
two concepts stay distinct.

### 6.2 Delivery model

Promise **at-least-once attempts**, not exactly-once networking. End-to-end
effects become effectively-once through server-side idempotency on mutation
`id`.

The flow is:

```text
local transaction
  ├─ write optimistic document/tombstone
  └─ append mutation
          ↓
lease pending batch
          ↓
transport.push(mutations, checkpoint)
          ↓
atomic local reconciliation
  ├─ acknowledge accepted mutations
  ├─ apply canonical server records/revisions
  ├─ record conflicts/rejections
  └─ advance checkpoint
```

Required behavior:

- FIFO per entity or partition, parallelism across independent partitions;
- atomic lease claim with expiry and ownership checks;
- exponential backoff with jitter and server `Retry-After` support;
- permanent/transient error classification;
- configurable maximum attempts and DLQ inspection/replay;
- push and pull batch size limits;
- tombstones so offline deletes synchronize;
- durable pull checkpoints;
- schema/protocol version in every request;
- authentication supplied lazily by the host, never persisted by default;
- `AbortSignal`, time budget, and resumable relay runs;
- structured sync-state events without logging sensitive payloads.

### 6.3 Conflict policies

Ship policy contracts and safe building blocks, not one hidden global policy:

- `serverWins`;
- `clientWins` only when explicitly enabled;
- revision compare-and-swap with conflict callback;
- field merge for application-approved fields;
- custom resolver returning `acceptLocal`, `acceptRemote`, `merge`, or
  `manualConflict`.

Last-write-wins must not be the undocumented default. Client wall clocks are
not authoritative. Prefer server revisions or hybrid/logical version data
provided by the transport.

### 6.4 Scheduling across environments

The sync coordinator exposes `flush()` and is driven by optional triggers:

- immediately after a local mutation while a page is active;
- `online` as a hint, never as proof a server is reachable;
- visibility/focus regain;
- explicit user retry;
- PWA Background Sync when available;
- extension `runtime.onStartup`, `runtime.onInstalled`, messages, connectivity
  events, and `chrome.alarms`;
- host-provided scheduling.

Background Sync is not Baseline and cannot be the sole trigger. Manifest V3
workers can terminate after inactivity; all relay state therefore lives in
IndexedDB and every run is bounded and restartable.

## 7. Google-Sheets-style collaboration

CRUD outbox sync is sufficient when users edit independent records or when the
application can surface record conflicts. It is insufficient when multiple
users concurrently edit the same text, ordered list, canvas, or spreadsheet
range.

Google's published Docs protocol tracks the last server revision, unsent local
operations, sent-but-unacknowledged operations, and current client state, with
Operational Transformation resolving concurrent edits. Implementing a correct
generic OT/CRDT engine is outside this package's scope.

For collaborative documents:

- define `/collab` lifecycle and storage adapter contracts;
- use Yjs or Automerge as optional peers;
- persist engine-native updates through their supported IndexedDB adapters;
- let their network providers own merge/convergence semantics;
- store ordinary metadata, permissions, listings, and outbox records through
  `webdb-kit` repositories;
- expose presence/awareness separately because it is ephemeral and must not be
  confused with durable document state;
- support compaction/snapshot hooks supplied by the chosen engine;
- never translate every CRDT operation into a generic repository update.

Recommended first adapter: Yjs, because its documented IndexedDB provider is
small in concept and network providers are composable. Automerge is a strong
second adapter for applications that prefer its document/history model.

## 8. Change notifications and reactive integrations

IndexedDB does not emit a portable cross-context change feed. Implement a
best-effort invalidation protocol:

- local subscribers receive committed changes;
- `BroadcastChannel` distributes invalidations between same-origin tabs and
  workers where available;
- messages contain database, store, operation, key, transaction ID, origin ID,
  and sequence—not whole sensitive records by default;
- consumers re-read authoritative data after invalidation;
- gaps or restarts cause broad invalidation rather than pretending no changes
  were missed;
- an extension adapter may use runtime messaging where BroadcastChannel does
  not cover the desired context boundary.

Framework adapters consume this contract. Core stays framework-independent.

## 9. Browser support and security policy

Document an explicit initial policy:

> Support current evergreen Chrome, Edge, Firefox, and Safari versions where
> IndexedDB and ES2022 modules are available. Baseline Widely Available APIs
> may be used directly. Newer APIs must be feature-detected and must degrade to
> a correctness-preserving fallback without requiring a global polyfill.

Security and privacy requirements:

- never persist bearer/access tokens by default;
- redact payloads and headers from default logs;
- allow applications to encrypt selected fields through a codec hook, while
  documenting that indexable plaintext metadata may still leak information;
- validate remote payloads before committing them;
- set maximum record, batch, and response sizes;
- defend regex/filter inputs against invalid or pathological expressions;
- normalize `DOMException`s into stable errors while preserving `cause`;
- document same-origin/storage-partition behavior and private-mode eviction;
- provide export/import with schema and integrity validation, not arbitrary
  executable migrations from imported data.

## 10. Testing and release gates

### Correctness suites

- one conformance suite runs against memory and IndexedDB drivers;
- historical-version migration fixtures;
- transaction rollback and injected abrupt-close tests;
- concurrent update and lease-claim tests;
- duplicate delivery/idempotency tests;
- offline/online/restart relay simulations;
- conflict-policy property tests;
- cursor pagination tests with duplicate sort values;
- malformed/corrupt outbox quarantine tests;
- browser-extension worker termination/restart tests;
- Yjs/Automerge adapters use their own convergence test fixtures.

`fake-indexeddb` is useful for fast tests but does not replace browser tests.
Run Playwright coverage in Chromium, Firefox, and WebKit for transactions,
blocked upgrades, quota/error behavior where testable, workers, and
BroadcastChannel.

### Packaging gates

- `npm pack` contents snapshot;
- every documented subpath imported by a Node ESM smoke test and a browser
  bundler fixture;
- optional entries verified absent from the foundation bundle graph;
- API Extractor or equivalent public type snapshot;
- no accidental root export;
- no undeclared deep import;
- `sideEffects: false` retained unless an individual future entry needs a
  narrowly declared side effect;
- compressed size budgets checked in CI.

Initial size budgets, adjusted only by an architecture decision record:

| Entry or fixture | Brotli budget |
|---|---:|
| `/schema` | 1 KB |
| `/driver` contract | 1 KB |
| `/database` + `/repository` + native driver | 8 KB |
| `/outbox` contract | 2 KB |
| outbox store + relay + HTTP sync | 10 KB |
| optional vendor adapter | reported separately; never included in core budget |

### Performance gates

- query benchmarks at 1k, 10k, and 100k records;
- first page and deep keyset page latency;
- batch import throughput and longest main-thread task;
- outbox claim/ack throughput;
- memory usage during scans and rebuilds;
- no required main-thread task over 50 ms during non-atomic chunk processing
  in the benchmark fixture.

## 11. Delivery phases

### Phase 0 — stabilize `0.1` (release blocker)

- fix test typechecking;
- fix key and index typing;
- normalize errors;
- make update atomic and forbid key mutation;
- fix custom index-name planning;
- add close/blocked/version-change lifecycle callbacks;
- split source files without changing public subpaths;
- add `prepublishOnly`, package smoke tests, linting, and size reporting.

Exit: all typechecks/tests/build/smoke checks pass and current behavior has a
documented compatibility suite.

### Phase 1 — database-quality foundation (`0.2`)

- transaction API;
- ordered migrations and historical upgrade tests;
- cursor/range driver contract;
- keyset pagination and opaque tokens;
- index-aware sorting/counting;
- `AsyncIterable` scans;
- atomic and chunked bulk APIs with cancellation and yielding.

Exit: common indexed pagination performs without `getAll()`, migrations are
safe across supported historical versions, and no known lost-update path
remains.

### Phase 2 — reactive local and extension DX (`0.3`)

- `/changes` contract;
- local and BroadcastChannel coordinators;
- extension lifecycle adapter;
- quota/persistence diagnostics;
- export/import and recovery helpers;
- browser and MV3 integration examples.

Exit: popup/page/worker changes become observable through invalidation and an
MV3 worker restart loses no committed state.

### Phase 3 — offline record sync (`0.4` experimental)

- mutation envelope and IndexedDB outbox store;
- document+tombstone+mutation atomic writes;
- lease-based relay, retry, jitter, DLQ;
- HTTP batch push/pull transport contract;
- durable checkpoints and reconciliation;
- conflict policies and manual-conflict store;
- PWA and extension scheduling adapters;
- reference server protocol and end-to-end fixture.

Exit: deterministic simulations cover offline edits, duplicate delivery,
server rejection, conflict, worker termination, retry, and recovery.

### Phase 4 — ecosystem adapters (`0.5` experimental)

- Standard Schema validation;
- MiniSearch;
- Dexie driver evaluation/adapter;
- TanStack DB bridge;
- Yjs collaboration adapter;
- Automerge adapter if demanded by a real consumer.

Exit: each adapter is isolated by subpath and optional peer, has a working
example, and adds zero bytes to a foundation-only bundle.

### Phase 5 — stable `1.0`

- stabilize only contracts exercised by at least two real applications;
- publish protocol/versioning and compatibility policy;
- complete security, recovery, migration, and extension documentation;
- define semver guarantees for serialized cursor tokens, mutation envelopes,
  checkpoints, errors, and database metadata;
- independent browser compatibility and bundle-size audit.

## 12. Deferred decisions

These require prototypes or real consumer evidence before becoming API:

- raw IndexedDB wrapper versus using `idb` internally;
- Dexie as an adapter versus an alternative default driver;
- exact `repo-core` changes required for typed keys and keyset pagination;
- whether outbox types extend `@classytic/primitives/outbox` or remain a
  parallel mutation-specific contract;
- wire format for revision/checkpoint values;
- whether encryption belongs here or in an external codec package;
- whether TanStack DB is stable enough for a supported, rather than
  experimental, adapter.

## 13. Research basis

- IndexedDB is transactional and supports workers, but does not provide server
  synchronization or native full-text search:
  <https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API/Basic_Terminology>
- IndexedDB shutdown can abort transactions, requiring each transaction to
  leave storage consistent:
  <https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API/Using_IndexedDB>
- Background Sync has limited availability and must remain optional:
  <https://developer.mozilla.org/en-US/docs/Web/API/Background_Synchronization_API>
- BroadcastChannel is broadly available for same-partition context and worker
  messaging, but defines no application protocol:
  <https://developer.mozilla.org/en-US/docs/Web/API/Broadcast_Channel_API>
- Chrome extension workers terminate and require persistent rather than global
  state; alarms and events are wake-up mechanisms:
  <https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle>
- Google Docs' published collaboration protocol distinguishes server revision,
  unsent operations, and unacknowledged operations:
  <https://drive.googleblog.com/2010/09/whats-different-about-new-google-docs.html>
- Yjs documents IndexedDB persistence as a provider composable with network
  providers:
  <https://docs.yjs.dev/getting-started/allowing-offline-editing>
- Automerge provides a local-first document and synchronization engine with an
  IndexedDB storage adapter:
  <https://automerge.org/docs/tutorial/local-sync/>
- PowerSync documents that backend policy ultimately owns update-conflict
  handling:
  <https://docs.powersync.com/handling-writes/handling-update-conflicts>
- TanStack DB offers live collections and optional integrations but currently
  presents itself as beta:
  <https://tanstack.com/db/latest/docs/overview>
- `idb` is a small promise/transaction/cursor wrapper worth evaluating instead
  of maintaining equivalent low-level glue:
  <https://github.com/jakearchibald/idb>

## 14. Immediate next implementation slice

Do Phase 0 and the transaction/migration foundation of Phase 1 before building
outbox or collaboration adapters. Offline synchronization built on non-atomic
writes and incomplete migrations cannot be made reliable at the relay layer.

The first implementation PR should remain reviewable:

1. introduce typed keys and normalized errors;
2. add driver transaction primitives;
3. move `update` into one transaction and reject primary-key mutation;
4. add cross-driver rollback/concurrency tests;
5. preserve all current public subpaths and measure the bundle delta.

