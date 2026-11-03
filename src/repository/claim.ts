/**
 * The pure half of `WebRepository.claim`: what a claim's patch does to a
 * document. Same patch rules as sqlitekit's `claim` (repo-core's
 * `ClaimTransition` contract):
 *
 *  - flat (`{ field: value }`) OR operators (`{ $set, $inc, $unset }`) — mixing
 *    them throws (mongo would silently drop the flat keys);
 *  - the state transition is applied LAST, so a stray `status` in the patch
 *    can never override the CAS;
 *  - array operators (`$push`, `$pull`, …) are not supported here and throw
 *    rather than being ignored.
 */

const SUPPORTED_OPERATORS = new Set(['$set', '$inc', '$unset']);

export type ApplyPatch<TDoc> = (doc: TDoc) => TDoc;

/** Compile a claim patch + state transition into a pure `(doc) => nextDoc`. */
export function compileClaimUpdate<TDoc>(
  patch: Record<string, unknown>,
  stateField: string,
  to: unknown,
): ApplyPatch<TDoc> {
  const keys = Object.keys(patch);
  const operators = keys.filter((k) => k.startsWith('$'));
  if (operators.length > 0 && operators.length !== keys.length) {
    const flat = keys.filter((k) => !k.startsWith('$'));
    throw new Error(
      `[claim] patch mixes operators (${operators.join(', ')}) with raw field keys (${flat.join(', ')}). ` +
        'Wrap them in $set explicitly, or remove the operator keys.',
    );
  }
  const unsupported = operators.filter((op) => !SUPPORTED_OPERATORS.has(op));
  if (unsupported.length > 0) {
    throw new Error(`webdb-kit: claim patch operator(s) ${unsupported.join(', ')} not supported — use $set, $inc or $unset.`);
  }

  if (operators.length === 0) {
    return (doc) => ({ ...doc, ...patch, [stateField]: to }) as TDoc;
  }
  const $set = (patch.$set as Record<string, unknown> | undefined) ?? {};
  const $inc = (patch.$inc as Record<string, number> | undefined) ?? {};
  const $unset = (patch.$unset as Record<string, unknown> | undefined) ?? {};
  for (const [field, delta] of Object.entries($inc)) {
    if (typeof delta !== 'number' || !Number.isFinite(delta)) {
      throw new Error(`webdb-kit: claim $inc on "${field}" needs a finite number.`);
    }
  }
  return (doc) => {
    const next: Record<string, unknown> = { ...(doc as Record<string, unknown>), ...$set };
    for (const field of Object.keys($unset)) delete next[field];
    for (const [field, delta] of Object.entries($inc)) {
      const current = next[field];
      next[field] = (typeof current === 'number' ? current : 0) + delta;
    }
    next[stateField] = to;
    return next as TDoc;
  };
}

/** Equality for a state value: `===`, or same instant for Dates. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return a === b;
}
