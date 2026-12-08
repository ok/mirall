// @ts-check
// What changed in who owns a space between the owners this device last saw and the ones the
// records name now, and whether this device's person is told. Told are the member concerned and
// the owners, before or after; never the one who made the change, whose own dialog answered it.

/**
 * @typedef {{ key: string, owner: boolean, by: string }} RoleChange `by` is whose statement
 *   stands: the member themselves when they stepped down.
 */

/**
 * The owners this device last saw, and where each step-down it saw stands in its author's log.
 * @typedef {{ owners: readonly string[], stepped: Readonly<Record<string, number>> }} SeenRoles
 */

/**
 * @param {{ before: SeenRoles | null, owners: ReadonlySet<string>, roleBy: ReadonlyMap<string, string>,
 *   steppedDown: ReadonlyMap<string, number>, members: ReadonlySet<string>, selfKey: string }} seen
 *   `before` is null on a device that never saw this space's owners: nothing is news then.
 * @returns {RoleChange[]}
 */
export function roleChangesFor({ before, owners, roleBy, steppedDown, members, selfKey }) {
  if (!before) return []
  const had = new Set(before.owners)
  const concerned = had.has(selfKey) || owners.has(selfKey)
  // A step-down leaves the word of whoever granted the role standing, so it is known by the
  // member's own statement being a new one.
  const resigned = (/** @type {string} */ key) => steppedDown.has(key) && steppedDown.get(key) !== before.stepped[key]
  /** @type {RoleChange[]} */
  const out = []
  const note = (/** @type {string} */ key, /** @type {boolean} */ owner) => {
    // A role nobody stated (a space without an owner makes its members owners) is no one's act.
    const by = !owner && resigned(key) ? key : roleBy.get(key)
    if (!by || by === selfKey) return
    if (key === selfKey || concerned) out.push({ key, owner, by })
  }
  for (const key of owners) if (!had.has(key)) note(key, true)
  // Someone who left or was removed is no longer an owner either, and that is told as what it is.
  for (const key of had) if (!owners.has(key) && members.has(key)) note(key, false)
  return out
}

/** @param {ReadonlySet<string>} owners @param {ReadonlyMap<string, number>} steppedDown @returns {SeenRoles} */
export function seenRolesOf(owners, steppedDown) {
  return { owners: [...owners], stepped: Object.fromEntries(steppedDown) }
}

/** @param {SeenRoles | null} before @param {SeenRoles} now */
export function sameRoles(before, now) {
  if (!before || before.owners.length !== now.owners.length) return false
  const keys = Object.keys(now.stepped)
  return now.owners.every((key) => before.owners.includes(key))
    && keys.length === Object.keys(before.stepped).length && keys.every((key) => before.stepped[key] === now.stepped[key])
}
