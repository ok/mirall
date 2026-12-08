// What one owner may do about one member, read off the fold's result. The fold decides what a
// statement is worth once written; this answers the same question beforehand, so a command that
// would count for nothing is refused, and the screen can say why before it is tried.
//
// `seniority` is the order the fold heard authors in, the creator first. A statement about someone's
// role stands when nobody heard earlier has spoken about them; a removal counts unless its target is
// a standing owner heard earlier.

export const BLOCK = Object.freeze({
  NOT_OWNER: /** @type {const} */ ('not-owner'),     // the actor holds no owner role
  SENIOR: /** @type {const} */ ('senior'),           // a more senior owner stands in the way; `by` names them
  LAST_OWNER: /** @type {const} */ ('last-owner'),   // the space would be left without an owner
  SELF: /** @type {const} */ ('self'),               // an owner leaves, and is not removed by themselves
})

/**
 * @typedef {{ owners: Set<string>, members: Set<string>, seniority: string[], roleBy: Map<string, string>, steppedDown?: Map<string, number>, creatorKey: string | null }} Standing
 * @typedef {import('../../contract/responses.js').MemberActionBlock | null} Verdict null when the action would count
 */

// The creator's role and membership are nobody else's to change, until they step down themselves.
/** @param {Standing} standing @param {string} target */
function isProtectedCreator(standing, target) {
  return target === standing.creatorKey && !standing.steppedDown?.has(target)
}

function rankOf(standing) {
  const rank = new Map()
  standing.seniority.forEach((key, i) => rank.set(key, i))
  return (key) => (rank.has(key) ? rank.get(key) : Infinity)
}

/** @param {Standing} standing @param {string} actor @param {string} target @returns {Verdict} */
export function roleChangeBlock(standing, actor, target) {
  if (!standing.owners.has(actor)) return { block: BLOCK.NOT_OWNER }
  if (target === actor) return standing.owners.size > 1 ? null : { block: BLOCK.LAST_OWNER }
  if (isProtectedCreator(standing, target)) return { block: BLOCK.SENIOR, by: target }
  const rank = rankOf(standing)
  const said = standing.roleBy.get(target)
  if (said && said !== actor && rank(said) < rank(actor)) return { block: BLOCK.SENIOR, by: said }
  // An owner heard before the actor is not theirs to demote, whoever named them: a stand-in is
  // settled before anyone junior speaks, and an owner made an owner again ranks after whoever let
  // them back, although their own earlier grant may be the word that stands.
  if (standing.owners.has(target) && rank(target) < rank(actor)) return { block: BLOCK.SENIOR, by: target }
  return null
}

/** @param {Standing} standing @param {string} actor @param {string} target @returns {Verdict} */
export function removalBlock(standing, actor, target) {
  if (!standing.owners.has(actor)) return { block: BLOCK.NOT_OWNER }
  if (target === actor) return { block: BLOCK.SELF }
  if (isProtectedCreator(standing, target)) return { block: BLOCK.SENIOR, by: target }
  const rank = rankOf(standing)
  if (standing.owners.has(target) && rank(target) < rank(actor)) return { block: BLOCK.SENIOR, by: target }
  return null
}

// The last owner hands the space on before leaving it; alone in it, there is nobody to hand it to.
/** @param {Standing} standing @param {string} actor @returns {Verdict} */
export function leaveBlock(standing, actor) {
  if (!standing.owners.has(actor) || standing.owners.size > 1) return null
  for (const key of standing.members) if (key !== actor) return { block: BLOCK.LAST_OWNER }
  return null
}
