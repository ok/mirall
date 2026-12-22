// What a removed member's own app believes about its removal. It learns of one from its own fold
// alone. A member that refuses it lends the records that show the removal and says which they are;
// what that member says is never acted on. The fold can be behind: it may hold the removal and not
// yet the readmission. Pure: the caller supplies what its fold and its space record hold.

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

// The most profiles one notice lends. A space without an owner has every member as one, so the
// bound is above the largest space removal is tested with.
export const MAX_LENT_RECORDS = 64

// The profiles a removed peer has to read to find its removal in the owners' own records: the
// owners who removed it, then everyone whose owner statements the fold read, most senior first.
/** @param {readonly { by: string }[]} standing @param {readonly string[] | null | undefined} seniority @returns {string[]} */
export function recordsToLend(standing, seniority) {
  if (!standing.length) return []
  return [...new Set([...standing.map((s) => s.by), ...(seniority ?? [])])].slice(0, MAX_LENT_RECORDS)
}

// The profiles a notice says it lends: untrusted, so anything but a short list of person keys
// reads as none.
/** @param {unknown} list @returns {string[]} */
export function lentRecords(list) {
  if (!Array.isArray(list) || list.length > MAX_LENT_RECORDS) return []
  return list.every((key) => typeof key === 'string' && isPersonKey(key)) ? [...new Set(list)] : []
}

/** @param {readonly NamedRemoval[]} named @param {readonly NamedRemoval[]} lifted */
export function allLifted(named, lifted) {
  return named.length > 0 && named.every((r) => lifted.some((l) => l.by === r.by && l.seq === r.seq))
}

// Whether the fold has read enough to act on our own removal. Only an owner's record can lift it or
// take its author's role away, so the others are not waited for: a removed member is sent the
// owners' records alone, never that of someone let in since. Without an owner any member may have
// spoken as one.
/** @param {{ roles: { seniority?: readonly string[], standIns?: boolean }, unread: Set<string> }} facts */
export function ownRemovalSettled({ roles, unread }) {
  return roles.standIns ? unread.size === 0 : !(roles.seniority ?? []).some((key) => unread.has(key))
}

// Does a removal this device's fold found stand? Not when every removal named was lifted by the
// readmission that let us back in, and not when the rest of our records contradict it: the owner
// named is one we outrank as an owner ourselves. That they were removed since says nothing: the fold
// counts what an owner decided until then. The creator is
// removed by nobody until they stepped down, which is their own statement and so one they know of.
/**
 * @param {{ named: readonly NamedRemoval[], liftedOver: readonly NamedRemoval[], by: string | null, selfKey: string,
 *   owners?: Set<string> | null, seniority?: readonly string[] | null,
 *   creatorKey?: string | null, steppedDown?: { has: (key: string) => boolean } | null }} facts
 */
export function removalStands({ named, liftedOver, by, selfKey, owners = null, seniority = null, creatorKey = null, steppedDown = null }) {
  if (allLifted(named, liftedOver)) return false
  if (!by || by === selfKey) return false
  if (selfKey === creatorKey && !steppedDown?.has(selfKey)) return false
  if (owners?.has(selfKey) && seniority) {
    const mine = seniority.indexOf(selfKey)
    const theirs = seniority.indexOf(by)
    if (mine >= 0 && theirs >= 0 && mine < theirs) return false
  }
  return true
}

/** @typedef {{ length: number, fork: number | null }} Cut */
/** @typedef {{ by: string, seq: number, cut?: Cut | null, resume?: Cut | null }} Lift */

// The lifts an owner's next readmission of a member holds. The owner keeps one readmission per
// member, so the new one carries those of the one it replaces, each with the cut and the resume
// position it had: a removal lifted before stays lifted, and the stretch the member was out then
// stays uncounted. Past the most a readmission names, the oldest goes whose author removed the
// member again since: that removal's own record is replaced, so only its stretch is forgotten.
/**
 * @param {{ lifts?: unknown, resume?: Cut | null } | null | undefined} earlier the readmission being replaced
 * @param {readonly Lift[]} fresh the removals standing now, each with its cut
 * @param {Cut} resume where the member's word counts again
 * @returns {Lift[]}
 */
export function carriedLifts(earlier, fresh, resume) {
  const lifts = []
  for (const lift of Array.isArray(earlier?.lifts) ? earlier.lifts : []) {
    if (!lift || !isPersonKey(lift.by) || !Number.isInteger(lift.seq)) continue
    if (fresh.some((f) => f.by === lift.by && f.seq === lift.seq)) continue
    lifts.push({ by: lift.by, seq: lift.seq, cut: lift.cut ?? null, resume: lift.resume ?? earlier?.resume ?? null })
  }
  for (const { by, seq, cut } of fresh) lifts.push({ by, seq, cut: cut ?? null, resume })
  while (lifts.length > MAX_NAMED_REMOVALS) {
    const superseded = lifts.findIndex((lift, i) => lifts.some((later, j) => j > i && later.by === lift.by))
    lifts.splice(superseded < 0 ? 0 : superseded, 1)
  }
  return lifts
}

// Whether a request by a removed member, as a member's receipt carries it, asks to come back. One
// that names a joining nobody vouched them for does: each join is another joining, so it was made
// after the removal, and no clock is compared. A receipt that names no joining, or a member some
// vouch admits for any joining, is told apart by time alone: heard after this device applied the
// removal.
/**
 * @param {{ joining?: string | null, ts: number }} request
 * @param {Set<string | null> | null | undefined} vouched the joinings the member was vouched for
 * @param {number | null | undefined} appliedAt when this device first applied the removal
 */
export function asksToComeBack(request, vouched, appliedAt) {
  if (request.joining && vouched?.size && !vouched.has(null)) return !vouched.has(request.joining)
  return request.ts > (appliedAt ?? Infinity)
}

// A fold that could not read every record says nothing about what the unread ones hold, a removal
// included. One this device applied therefore stands through such a fold while an owner's record is
// among the unread, that of one who made it or of one its author's role comes from, or, before a
// fold of this session named the owners, while anything is: otherwise one failed read would let the removed peer back in on an old vouch.
/**
 * @template {{ removed?: Set<string>, removals?: Map<string, { by: string, standing: { by: string }[] }> }} R
 * @param {{ roles: R, unread: { size: number, has: (key: string) => boolean }, applied: { size: number, keys: () => Iterable<string> },
 *   before?: { removals?: Map<string, { by: string, standing: { by: string }[] }>, seniority?: readonly string[] } | null }} facts
 *   `applied` holds the removals this device applied, `before` who made each, and who the owners
 *   were, as the fold before this one named them
 * @returns {R}
 */
export function keptThroughUnread({ roles, unread, applied, before = null }) {
  if (!unread.size || !applied.size) return roles
  const owners = before?.seniority ?? []
  let kept = null
  for (const key of applied.keys()) {
    if (roles.removed?.has(key)) continue
    const held = before?.removals?.get(key)
    if (held && ![...held.standing.map((s) => s.by), ...owners].some((by) => unread.has(by))) continue
    kept ??= { removed: new Set(roles.removed), removals: new Map(roles.removals) }
    kept.removed.add(key)
    if (held) kept.removals.set(key, held)
  }
  return kept ? { ...roles, ...kept } : roles
}
