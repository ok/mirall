// Who owns a space and who was removed from it, folded from the statements owners keep in their own
// profiles. Pure, and the same on every replica whatever order the records arrived in.
//
// SENIORITY decides every conflict, and nothing else does: the creator first, then the distance from
// the creator along owner grants, then the key. Owners are worked through in that order, so by the
// time an owner's statements are read, everything a more senior owner said is settled:
//   - the most senior statement about a person's role stands, and a junior owner's is ignored;
//   - a removal counts unless its target is a standing owner more senior than its author. Two owners
//     who remove each other therefore leave exactly one of them, never neither;
//   - the creator is never removed and never demoted by anyone else.
//
// A statement counts only while its author held the role: an owner's statements are positions in the
// author's own log, so "before the author left, stepped down, was demoted or was removed" is a
// comparison of positions, and no clock is involved. What an owner did before that point stands for
// good; a removal outlives its author's departure.
//
// A SPACE WITHOUT AN OWNER has every member as one. When the creator's record is read and nobody
// stands as an owner (the creator left, and so did everyone they named), each member is a stand-in
// owner unless a more senior owner said otherwise or they stepped down. Stand-ins rank after the
// real chain, by their distance from the creator along approvals and then by key: by key alone, a
// member could approve an account with a low key that would outrank everyone, while by distance a
// newcomer is always junior to whoever let them in.
//
// A CUT is the target's log length and fork as the author saw them. A removal's cut ends everything
// the removed member writes; a demotion's cut ends their owner statements only. A record read at a
// different fork than the cut names rewrote the log the cut was measured on and counts for nothing.

/** @typedef {{ length: number, fork: number | null }} Cut */
/** @typedef {{ role: 'owner' | 'member', seq: number | null, cut: Cut | null, joining: string | null }} RoleStatement */
/** @typedef {{ seq: number | null, cut: Cut }} RemovalStatement */

/**
 * @param {unknown} cut
 * @returns {Cut | null}
 */
export function validCut(cut) {
  const c = /** @type {{ length?: unknown, fork?: unknown } | null} */ (cut)
  if (!c || !Number.isInteger(c.length) || /** @type {number} */ (c.length) < 0) return null
  return { length: /** @type {number} */ (c.length), fork: Number.isInteger(c.fork) ? /** @type {number} */ (c.fork) : null }
}

// A record that names no joining was written by a build that keeps none, and stands for any.
/** @param {string | null | undefined} a @param {string | null | undefined} b */
export function sameJoining(a, b) {
  return a == null || b == null || a === b
}

/** @param {{ fork: number | null }} rec @param {Cut | null | undefined} cut */
export function forkMatches(rec, cut) {
  return !cut || rec.fork === null || cut.fork === null || rec.fork === cut.fork
}

const STAND_IN = Object.freeze({ role: 'owner', seq: null, cut: null, joining: null })

function bySeniority(standIns) {
  if (!standIns) return []
  return [...standIns].sort(([a, da], [b, db]) => da - db || (a < b ? -1 : 1)).map(([key]) => key)
}

function mostSenior(pending) {
  let best = null
  for (const [key, depth] of pending) {
    if (best === null || depth < best.depth || (depth === best.depth && key < best.key)) best = { key, depth }
  }
  return best
}

// The positions in an author's log at which an owner statement counts. Absent positions skip the
// comparison, as a vouch without one does.
function ownerWindow(author, rec, word, removal) {
  const cuts = [removal?.cut, word?.role === 'member' ? word.cut : null]
  if (!cuts.every((cut) => forkMatches(rec, cut))) return () => false
  let end = Infinity
  for (const cut of cuts) if (cut) end = Math.min(end, cut.length)
  if (!rec.active && rec.memberSeq !== null) end = Math.min(end, rec.memberSeq)
  const own = rec.roles.get(author)
  if (own?.role === 'member' && own.seq !== null) end = Math.min(end, own.seq)
  return (seq) => seq === null || seq < end
}

// Whether the author holds the owner role now: by the creator's standing or a grant for the joining
// they are in, while a member, not stepped down and not removed.
function standsAsOwner(author, rec, word, removal, creatorKey) {
  if (!rec.active || removal || rec.roles.get(author)?.role === 'member') return false
  if (author === creatorKey) return true
  return word?.role === 'owner' && sameJoining(word.joining, rec.joining)
}

// Records the author's word on each role nobody more senior has spoken about, and returns the
// targets whose own owner statements are read next. A demotion with a cut says the target was an
// owner until then, so what they did before it stands.
function sayRoles(rec, author, counts, said, creatorKey) {
  const next = []
  for (const [target, stmt] of rec.roles) {
    if (target === author || target === creatorKey || said.has(target) || !counts(stmt.seq)) continue
    said.set(target, stmt)
    if (stmt.role === 'owner' || stmt.cut) next.push(target)
  }
  return next
}

// Every owner in `owners` was worked through before the author, so is more senior.
function sayRemovals(rec, author, counts, { removed, owners, creatorKey }) {
  for (const [target, removal] of rec.removals) {
    if (target === author || target === creatorKey || removed.has(target) || !counts(removal.seq)) continue
    if (owners.has(target)) continue
    removed.set(target, { cut: removal.cut, by: author })
  }
}

/**
 * @param {Map<string, { active: boolean, memberSeq: number | null, joining: string | null, fork: number | null, roles: Map<string, RoleStatement>, removals: Map<string, RemovalStatement> }>} records
 *   normalized records, keyed by peer key hex
 * @param {string} creatorKey
 * @param {Map<string, number> | null} [standIns] the members of a space without an owner, each with
 *   its distance from the creator along approvals
 * @returns {{ owners: Set<string>, removed: Map<string, { cut: Cut, by: string }>, cuts: Map<string, { all?: Cut, owner?: Cut }>, authors: Set<string> }}
 *   `owners` hold the role now; `authors` is everyone whose owner statements were read, so a caller
 *   that fetches records knows whose it needs; `cuts` is where each cut member's log stops counting.
 */
export function foldRoles(records, creatorKey, standIns = null) {
  const said = new Map()
  const removed = new Map()
  const owners = new Set()
  const authors = new Set()
  const pending = new Map()
  if (creatorKey) pending.set(creatorKey, 0)

  // Reads one author's statements, everyone more senior being settled, and returns whom they named.
  const hear = (author) => {
    authors.add(author)
    const rec = records.get(author)
    if (!rec) return []
    const word = said.get(author)
    const counts = ownerWindow(author, rec, word, removed.get(author))
    if (standsAsOwner(author, rec, word, removed.get(author), creatorKey)) owners.add(author)
    const named = sayRoles(rec, author, counts, said, creatorKey)
    sayRemovals(rec, author, counts, { removed, owners, creatorKey })
    return named
  }

  for (let next = mostSenior(pending); next; next = mostSenior(pending)) {
    pending.delete(next.key)
    for (const target of hear(next.key)) pending.set(target, next.depth + 1)
  }

  // A stand-in nobody spoke about is an owner by default. Settling that before its statements are
  // read is what keeps a more junior stand-in from speaking about it afterwards.
  for (const author of bySeniority(standIns)) {
    if (authors.has(author)) continue
    if (!said.has(author)) said.set(author, STAND_IN)
    hear(author)
  }

  const cuts = new Map()
  for (const [key, { cut }] of removed) cuts.set(key, { all: cut })
  for (const [key, word] of said) {
    if (word.role === 'member' && word.cut) cuts.set(key, { ...cuts.get(key), owner: word.cut })
  }
  return { owners, removed, cuts, authors }
}
