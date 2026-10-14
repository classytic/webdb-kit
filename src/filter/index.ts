/**
 * In-memory filter matcher — the predicate the Repository runs over driver reads.
 *
 * Delegates to repo-core's `matchFilter`, the ONE portable evaluator: webdb-kit filters mean
 * exactly what they mean on mongokit/sqlitekit, including MongoDB array semantics (equality
 * on an array field matches any element — what a `multiEntry` index answers). Accepts the
 * Filter IR or the flat-record form; an unknown `$` operator THROWS rather than matching
 * nothing. `raw` nodes never match (a driver-native fragment cannot run in JS).
 */

import { type Filter, isFilter, matchFilter, policyRecordToFilter } from '@classytic/repo-core/filter';

export type FilterInput = Filter | Record<string, unknown>;

export type Matcher<TDoc> = (doc: TDoc) => boolean;

/** Compile a filter once into a `(doc) => boolean`. No filter matches everything. */
export function compileMatcher<TDoc>(input?: FilterInput): Matcher<TDoc> {
  if (!input) return () => true;
  const filter = isFilter(input) ? input : policyRecordToFilter(input);
  return (doc) => matchFilter(doc, filter);
}
