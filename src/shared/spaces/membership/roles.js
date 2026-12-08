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
//
// COMING BACK is an owner's statement too: a readmission names the removals it lifts, each by its
// author and its position in that author's log, and the position in the member's own log from which
// their word counts again. A removal nobody lifted keeps the member out whoever vouches for them, and
// a removal written afterwards is another removal. What the member wrote between a lifted removal's
// cut and the readmission's resume position never counts: an owner who lets someone back in does not
// thereby approve what they wrote while they were out.

/** @typedef {{ length: number, fork: number | null }} Cut */
/** @typedef {{ role: 'owner' | 'member', seq: number | null, cut: Cut | null, joining: string | null }} RoleStatement */
/** @typedef {{ seq: number | null, cut: Cut }} RemovalStatement */
/** @typedef {{ seq: number | null, lifts: { by: string, seq: number }[], resume: Cut }} ReadmissionStatement */
/** @typedef {{ cut: Cut, resume: Cut }} Gap a stretch of a readmitted member's log that never counts */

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

const STAND_IN = Object.freeze({ role: 'owner', seq: null, cut: null, joining: null, by: null })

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
function ownerWindow(author, rec, word, removal, gaps) {
  const cuts = [removal?.cut, word?.role === 'member' ? word.cut : null]
  if (!cuts.every((cut) => forkMatches(rec, cut))) return () => false
  if (gaps && !gaps.every((gap) => forkMatches(rec, gap.resume))) return () => false
  let end = Infinity
  for (const cut of cuts) if (cut) end = Math.min(end, cut.length)
  if (!rec.active && rec.memberSeq !== null) end = Math.min(end, rec.memberSeq)
  const own = rec.roles.get(author)
  if (own?.role === 'member' && own.seq !== null) end = Math.min(end, own.seq)
  return (seq) => seq === null || (seq < end && !inGap(gaps, seq))
}

/** @param {Gap[] | null | undefined} gaps @param {number} seq */
export function inGap(gaps, seq) {
  return !!gaps && gaps.some((gap) => seq >= gap.cut.length && seq < gap.resume.length)
}

const liftKey = (target, by, seq) => target + '/' + by + '/' + seq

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
    said.set(target, { ...stmt, by: author })
    if (stmt.role === 'owner' || stmt.cut) next.push(target)
  }
  return next
}

// Every owner in `owners` was worked through before the author, so is more senior. The most senior
// removal that stands gives the cut; the others are kept, since each has to be lifted for the member
// to come back.
function sayRemovals(rec, author, counts, { removed, owners, creatorKey, lifts, gaps }) {
  for (const [target, removal] of rec.removals) {
    if (target === author || target === creatorKey || !counts(removal.seq) || owners.has(target)) continue
    const lift = lifts.get(liftKey(target, author, removal.seq))
    if (lift) { addGap(gaps, target, removal.cut, lift); continue }
    const standing = { by: author, seq: removal.seq, cut: removal.cut }
    const held = removed.get(target)
    if (held) held.standing.push(standing)
    else removed.set(target, { cut: removal.cut, by: author, standing: [standing] })
  }
}

// A readmission lifts the removals it names, whether its author is heard before or after theirs.
function sayReadmissions(rec, counts, { removed, lifts, gaps }) {
  for (const [target, readmission] of rec.readmissions) {
    if (!counts(readmission.seq)) continue
    const held = removed.get(target)
    for (const { by, seq } of readmission.lifts) {
      lifts.set(liftKey(target, by, seq), readmission.resume)
      const at = held ? held.standing.findIndex((s) => s.by === by && s.seq === seq) : -1
      if (at < 0) continue
      addGap(gaps, target, held.standing[at].cut, readmission.resume)
      held.standing.splice(at, 1)
    }
    if (!held) continue
    if (!held.standing.length) removed.delete(target)
    else { held.cut = held.standing[0].cut; held.by = held.standing[0].by }
  }
}

function addGap(gaps, target, cut, resume) {
  if (!gaps.has(target)) gaps.set(target, [])
  gaps.get(target).push({ cut, resume })
}

/**
 * @param {Map<string, { active: boolean, memberSeq: number | null, joining: string | null, fork: number | null, roles: Map<string, RoleStatement>, removals: Map<string, RemovalStatement>, readmissions: Map<string, ReadmissionStatement> }>} records
 *   normalized records, keyed by peer key hex
 * @param {string} creatorKey
 * @param {Map<string, number> | null} [standIns] the members of a space without an owner, each with
 *   its distance from the creator along approvals
 * @returns {{ owners: Set<string>, removed: Map<string, { cut: Cut, by: string, standing: { by: string, seq: number | null, cut: Cut }[] }>, cuts: Map<string, { all?: Cut, owner?: Cut }>, gaps: Map<string, Gap[]>, authors: Set<string>, roleBy: Map<string, string> }}
 *   `owners` hold the role now; `authors` is everyone whose owner statements were read, so a caller
 *   that fetches records knows whose it needs; `cuts` is where each cut member's log stops counting;
 *   `gaps` the stretches of a readmitted member's log that never count. A removed member's
 *   `standing` lists every removal a readmission has to name. `authors` is in seniority order, and
 *   `roleBy` names whose word on each member's role stands: what decides whether an owner's next
 *   statement about someone would count.
 */
export function foldRoles(records, creatorKey, standIns = null) {
  const said = new Map()
  const removed = new Map()
  const owners = new Set()
  const authors = new Set()
  const pending = new Map()
  const lifts = new Map()
  const gaps = new Map()
  if (creatorKey) pending.set(creatorKey, 0)

  // Reads one author's statements, everyone more senior being settled, and returns whom they named.
  const hear = (author) => {
    authors.add(author)
    const rec = records.get(author)
    if (!rec) return []
    const word = said.get(author)
    const counts = ownerWindow(author, rec, word, removed.get(author), gaps.get(author))
    if (standsAsOwner(author, rec, word, removed.get(author), creatorKey)) owners.add(author)
    const named = sayRoles(rec, author, counts, said, creatorKey)
    sayReadmissions(rec, counts, { removed, lifts, gaps })
    sayRemovals(rec, author, counts, { removed, owners, creatorKey, lifts, gaps })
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
  const roleBy = new Map()
  for (const [key, word] of said) if (word.by) roleBy.set(key, word.by)
  return { owners, removed, cuts, gaps, authors, roleBy, lifts }
}
