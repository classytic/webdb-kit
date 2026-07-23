/**
 * Contract conformance — compile-time only, zero runtime cost.
 *
 * Statically verifies `WebRepository<TDoc>` is assignable to repo-core's
 * `MinimalRepo<TDoc>` — the floor arc's `RepositoryLike` / `BaseController`
 * require. Symmetric to mongokit's and sqlitekit's `contract.ts`: rename a
 * method on either side and the build breaks before CI does.
 *
 * We assert `MinimalRepo` (guaranteed) rather than the full `StandardRepo`;
 * the extra methods webdb-kit ships (`find`, `upsert`, `putMany`, ...) are
 * additive and driver-cheap, not the whole StandardRepo surface.
 */

import type { MinimalRepo } from '@classytic/repo-core/repository';
import type { WebRepository } from './index.js';

// biome-ignore lint/correctness/noUnusedVariables: compile-time contract check.
type _ConformanceCheck<TDoc> = WebRepository<TDoc> extends MinimalRepo<TDoc> ? true : never;
