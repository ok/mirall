// The one order every list of members and every row of faces uses: who is online first, and among
// those the owners first. Four groups: online owners, everyone else online, offline owners, everyone
// else offline. Inside a group by name, so the order means something and holds still; the viewer
// has no place of their own.

const byName = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })

/**
 * @template {{ publicKey: string, displayName?: string | null }} M
 * @param {readonly M[]} members
 * @param {{ online?: Iterable<string> | null, owners?: Iterable<string> | null }} [standing]
 *   unknown presence counts as offline and unknown roles as members, so a list whose space has not
 *   been read yet is simply by name
 * @returns {M[]}
 */
export function orderMembers(members, { online = null, owners = null } = {}) {
  const here = new Set(online ?? [])
  const owning = new Set(owners ?? [])
  const group = (/** @type {M} */ m) => (here.has(m.publicKey) ? 0 : 2) + (owning.has(m.publicKey) ? 0 : 1)
  return [...members].sort((a, b) => group(a) - group(b) || compareNames(a, b))
}

// A member with no name sorts after the named ones; the key breaks a tie so two people with one
// name never swap places.
/** @param {{ publicKey: string, displayName?: string | null }} a @param {{ publicKey: string, displayName?: string | null }} b */
function compareNames(a, b) {
  const an = a.displayName?.trim() || ''
  const bn = b.displayName?.trim() || ''
  if (!an !== !bn) return an ? -1 : 1
  return byName.compare(an, bn) || (a.publicKey < b.publicKey ? -1 : a.publicKey > b.publicKey ? 1 : 0)
}

// The members in an order held earlier, for a list that must not move under the pointer. Anyone the
// held order does not know keeps their place after it.
/**
 * @template {{ publicKey: string }} M
 * @param {readonly M[]} members
 * @param {readonly string[] | null} heldKeys
 * @returns {M[]}
 */
export function inHeldMemberOrder(members, heldKeys) {
  if (!heldKeys) return [...members]
  const at = new Map(heldKeys.map((key, i) => [key, i]))
  const place = (/** @type {M} */ m) => at.get(m.publicKey) ?? heldKeys.length
  return [...members].sort((a, b) => place(a) - place(b))
}
