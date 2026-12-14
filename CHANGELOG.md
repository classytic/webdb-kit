# Changelog

## Unreleased

- 0.3.1: ranges from the fleet catalog, always >=floor (peers @classytic/repo-core >=0.41.0). Built with tsdown 0.23 and TypeScript 7 (declarations keep their docblocks), tested on vitest 5; installs with pnpm; release notes come from changesets. Consumers: meet the raised peer floors.

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
adhering to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.3.0 — 2026-11-03

### Added
- `findAll(filter?, { sort, limit })` — repo-core `findAll`: every match, sorted then capped, no pagination
  envelope or count. Sort accepts `{ a: 1, b: -1 }`, `'-a'` and the comma form `'a,-b'`.
- `claim(id, { field?, from, to, where? }, patch?)` — repo-core's atomic CAS state transition. Read, check and
  write run in ONE readwrite transaction (IndexedDB serialises them per store), so of any number of concurrent
  claims exactly one wins; `null` on a missing doc, a state outside `from` (a value or array), or a failed
  `where` (flat record or Filter IR). Patch is flat or `$set` / `$inc` / `$unset` (mixing throws; other
  operators throw); the transition is applied last; a primary-key change throws `WebDbKeyMutationError`.
- With both, a `WebRepository` satisfies arc-ai's `ApprovalRepository` (`repositoryAsApprovalStore`).
- `./idempotency` — `createIdempotencyStore(db)` + the `idempotencyClaims` store: repo-core's
  `IdempotencyClaimStore` on IndexedDB (as mongokit's on Mongo), for `runIdempotent` and arc-ai's
  `writeTool({ idempotency })`. Insert-iff-absent and every lease compare-and-set run in one readwrite
  transaction; claims expire `retentionMs` (default 7 days) after their last write. Passes repo-core's
  `runIdempotencyStoreConformance` on both drivers.

### Changed
- Peer floor `@classytic/repo-core` `>=0.31.0` → `>=0.37.0`. Dev toolchain refreshed (tsdown 0.23, vitest 5).

## 0.2.0 — 2026-10-14

### Changed
- Peer floor `@classytic/repo-core` `>=0.14.0` → `>=0.31.0`.
- The in-memory filter matcher delegates to repo-core's `matchFilter` (one portable evaluator) instead of a private copy: an
  unknown `$` operator now throws rather than matching nothing, and `raw` nodes never match.

### Fixed — `multiEntry` indexes behave like IndexedDB
- Equality on an array field matches when any element equals the value (MongoDB semantics), and the memory driver's index
  scan holds one entry per distinct array element. A lookup by one of several codes (barcode, SKU, case code) no longer finds
  nothing on the memory driver. Pinned by `tests/multi-entry.test.ts`.

### Added
- `LICENSE` and `TRADEMARK.md`.

## 0.1.0

Initial release.
