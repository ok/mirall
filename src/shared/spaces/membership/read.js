// The one place that knows where a space keeps its members. Every caller that asks who is in a
// space asks here, with the space record, so a space whose membership is kept another way is a
// second model in this file and no change to a caller. Writers stay with their model: the fold's
// reconcile and the space store write the roster this reads.
//
// Two questions, as member-standing.js separates them: authority (admission, approval, grant,
// serve and listing decisions) reads the verified members; keeping and cleaning up reads the whole
// roster, so the absence of verification never tears anything down.
import { verifiedMembers, isVerifiedMember, isUnverifiedMember } from '../member-standing.js'

/**
 * @template {{ publicKey: string, unverified?: boolean }} M
 * @typedef {{ members?: M[] | null } | null | undefined} Rostered
 */

// Membership folded from each member's own profile records and stored on the space record as the
// OTHER members; self is never listed. The one model today: a second one is chosen here, by space.
/**
 * @template {{ publicKey: string, unverified?: boolean }} M
 * @param {Rostered<M>} space
 * @returns {M[] | null}
 */
function storedRoster(space) {
  return Array.isArray(space?.members) ? space.members : null
}

/**
 * Whether the space holds a roster at all. A record without one says nothing about who left.
 * @param {Rostered<{ publicKey: string }>} space
 */
export function hasRoster(space) {
  return storedRoster(space) !== null
}

/**
 * Every held entry, unverified invite seeds included.
 * @template {{ publicKey: string, unverified?: boolean }} M
 * @param {Rostered<M>} space
 * @returns {M[]}
 */
export function rosterOf(space) {
  return storedRoster(space) || []
}

/**
 * @template {{ publicKey: string, unverified?: boolean }} M
 * @param {Rostered<M>} space
 * @param {string} key
 * @returns {M | null}
 */
export function rosterEntryOf(space, key) {
  return rosterOf(space).find((m) => m.publicKey === key) ?? null
}

/** @param {Rostered<{ publicKey: string }>} space @param {string} key */
export function inRoster(space, key) {
  return rosterEntryOf(space, key) !== null
}

/**
 * @template {{ publicKey: string, unverified?: boolean }} M
 * @param {Rostered<M>} space
 * @returns {M[]}
 */
export function verifiedMembersOf(space) {
  return verifiedMembers(rosterOf(space))
}

/** @param {Rostered<{ publicKey: string, unverified?: boolean }>} space @param {string} key */
export function isVerifiedMemberOf(space, key) {
  return isVerifiedMember(rosterOf(space), key)
}

/** @param {Rostered<{ publicKey: string, unverified?: boolean }>} space @param {string} key */
export function isUnverifiedMemberOf(space, key) {
  return isUnverifiedMember(rosterOf(space), key)
}
