/**
 * In-memory filter matcher — compiles repo-core's portable Filter IR (and the
 * flat-record shorthand) into a `(doc) => boolean` predicate the Repository runs
 * over driver reads.
 *
 * repo-core's contract accepts EITHER form on every method:
 *   • Filter IR:      `and(eq('status','active'), gt('amount', 0))`
 *   • Flat record:    `{ status: 'active', amount: { $gt: 0 } }`
 * We handle both, so webdb-kit code reads identically to mongokit/sqlitekit code.
 *
 * `raw` nodes match `false` (arbitrary SQL can't run in JS) — same choice arc's
 * in-memory `matchFilter` makes.
 */

import type { Filter } from '@classytic/repo-core/filter';

export type FilterInput = Filter | Record<string, unknown>;

export type Matcher<TDoc> = (doc: TDoc) => boolean;

function readPath(obj: unknown, path: string): unknown {
  if (!path.includes('.')) return obj == null ? undefined : (obj as Record<string, unknown>)[path];
  return path.split('.').reduce<unknown>((acc, k) => (acc == null ? undefined : (acc as Record<string, unknown>)[k]), obj);
}

function cmp(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a) < String(b) ? -1 : 1;
}

function likeToRegExp(pattern: string, insensitive: boolean): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.');
  return new RegExp(`^${escaped}$`, insensitive ? 'i' : '');
}

function isFilterNode(v: unknown): v is Filter {
  return !!v && typeof v === 'object' && typeof (v as { op?: unknown }).op === 'string';
}

/** Evaluate one Filter IR node against a document. */
function matchNode(node: Filter, doc: unknown): boolean {
  switch (node.op) {
    case 'true':
      return true;
    case 'false':
      return false;
    case 'and':
      return node.children.every((c) => matchNode(c, doc));
    case 'or':
      return node.children.some((c) => matchNode(c, doc));
    case 'not':
      return !matchNode(node.child, doc);
    case 'eq':
      return readPath(doc, node.field) === node.value;
    case 'ne':
      return readPath(doc, node.field) !== node.value;
    case 'gt':
      return cmp(readPath(doc, node.field), node.value) > 0;
    case 'gte':
      return cmp(readPath(doc, node.field), node.value) >= 0;
    case 'lt':
      return cmp(readPath(doc, node.field), node.value) < 0;
    case 'lte':
      return cmp(readPath(doc, node.field), node.value) <= 0;
    case 'in':
      return node.values.includes(readPath(doc, node.field));
    case 'nin':
      return !node.values.includes(readPath(doc, node.field));
    case 'exists':
      return (readPath(doc, node.field) !== undefined) === node.exists;
    case 'like':
      return likeToRegExp(node.pattern, node.caseSensitivity !== 'sensitive').test(String(readPath(doc, node.field) ?? ''));
    case 'regex':
      return new RegExp(node.pattern, node.flags).test(String(readPath(doc, node.field) ?? ''));
    case 'raw':
      return false; // arbitrary SQL fragment — not evaluable in JS (matches arc)
    default:
      return false;
  }
}

/** One field predicate from the flat-record form: `{ $gt: 5 }` or a bare value. */
function matchRecordField(actual: unknown, expected: unknown): boolean {
  if (expected != null && typeof expected === 'object' && !Array.isArray(expected)) {
    for (const [op, v] of Object.entries(expected as Record<string, unknown>)) {
      switch (op) {
        case '$eq':
          if (actual !== v) return false;
          break;
        case '$ne':
          if (actual === v) return false;
          break;
        case '$gt':
          if (!(cmp(actual, v) > 0)) return false;
          break;
        case '$gte':
          if (!(cmp(actual, v) >= 0)) return false;
          break;
        case '$lt':
          if (!(cmp(actual, v) < 0)) return false;
          break;
        case '$lte':
          if (!(cmp(actual, v) <= 0)) return false;
          break;
        case '$in':
          if (!(Array.isArray(v) && v.includes(actual))) return false;
          break;
        case '$nin':
          if (Array.isArray(v) && v.includes(actual)) return false;
          break;
        case '$exists':
          if ((actual !== undefined) !== v) return false;
          break;
        default:
          return false; // unknown operator — no match rather than silently ignore
      }
    }
    return true;
  }
  return actual === expected;
}

/** Compile any accepted filter form into a predicate. `undefined` → match-all. */
export function compileMatcher<TDoc>(input?: FilterInput): Matcher<TDoc> {
  if (!input) return () => true;
  if (isFilterNode(input)) return (doc) => matchNode(input, doc);
  const entries = Object.entries(input);
  return (doc) => entries.every(([field, expected]) => matchRecordField(readPath(doc, field), expected));
}
