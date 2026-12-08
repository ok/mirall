// What a removed member's own app believes about its removal. It learns of one from its own fold or
// from a member that refuses it, and either can be behind: a member that has not yet read the
// owner's readmission still says "removed", and so does a fold that has the removal but not yet the
// readmission. Pure: the caller supplies what its fold and its space record hold.

import { isPersonKey } from '../../contract/principals.js'

// The most removals one notice or one grant names; a readmission lifts no more (fold.js).
export const MAX_NAMED_REMOVALS = 16

/** @typedef {{ by: string, seq: number }} NamedRemoval */

// Removals as a peer's frame names them: untrusted, so anything but a short list of
// (owner key, log position) pairs reads as none.
/** @param {unknown} list @returns {NamedRemoval[]} */
export function namedRemovals(list) {
  if (!Array.isArray(list) || list.length > MAX_NAMED_REMOVALS) return []
  const out = []
  for (const item of list) {
    if (!item || typeof item !== 'object') return []
    const { by, seq } = /** @type {{ by?: unknown, seq?: unknown }} */ (item)
    if (typeof by !== 'string' || !isPersonKey(by) || typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) return []
    out.push({ by, seq })
  }
  return out
}

/** @param {readonly NamedRemoval[]} named @param {readonly NamedRemoval[]} lifted */
export function allLifted(named, lifted) {
  return named.length > 0 && named.every((r) => lifted.some((l) => l.by === r.by && l.seq === r.seq))
}

// Does a removal this device was told of stand? Not when every removal named was lifted by the
// readmission that let us back in, and not when our own records contradict it: the owner named is
// one we know to be removed, or one we outrank as an owner ourselves. A remover our records do not
// know as an owner is believed, since we may have been offline when they became one.
/**
 * @param {{ named: readonly NamedRemoval[], liftedOver: readonly NamedRemoval[], by: string | null, selfKey: string,
 *   owners?: Set<string> | null, removed?: Set<string> | null, seniority?: readonly string[] | null }} facts
 */
export function removalStands({ named, liftedOver, by, selfKey, owners = null, removed = null, seniority = null }) {
  if (allLifted(named, liftedOver)) return false
  if (!by || by === selfKey) return false
  if (removed?.has(by)) return false
  if (owners?.has(selfKey) && seniority) {
    const mine = seniority.indexOf(selfKey)
    const theirs = seniority.indexOf(by)
    if (mine >= 0 && theirs >= 0 && mine < theirs) return false
  }
  return true
}
