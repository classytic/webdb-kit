# Changelog

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
adhering to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
