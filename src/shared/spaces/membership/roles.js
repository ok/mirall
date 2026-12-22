// Who owns a space and who was removed from it, folded from the statements owners keep in their own
// profiles. Pure, and the same on every replica whatever order the records arrived in.
//
// SENIORITY decides every conflict, and nothing else does: the creator first, then the distance from
// the creator along owner grants, then the key. Owners are worked through in that order, so by the
// time an owner's statements are read, everything a more senior owner said is settled:
//   - the most senior statement about a person's role stands, and a junior owner's is ignored;
//   - a removal counts unless its target is a standing owner more senior than its author. Two owners
//     who remove each other therefore leave exactly one of them, never neither;
//   - the creator is never removed and never demoted by anyone else, for as long as they have not
//     stepped down. A creator who stepped down is a member like any other.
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
// newcomer is always junior to whoever let them in. One who left is ranked among them too: what they
// decided until then stands, as an owner's does.
//
// STEPPING DOWN is the owner's own statement that they are a member, and it holds until an owner
// makes them an owner again with a grant that names it: its position in their own log, and the
// position from which their owner statements count again. Devices share no clock, so a grant is
// "after" a stepping down only by pointing at it; stepping down once more is a new statement, which
// the old grant does not name. A grant that does not name the stepping down says nothing more about
// that person, so it does not keep a more junior owner from making them an owner again. Whoever is
// made an owner again ranks by that grant, the creator included.
//
// A WORD ON A ROLE STANDS ALONE. An owner keeps one statement per member, and a later one replaces
// the earlier, so each carries the stretches of the member's log in which they held no role: from a
// stepping down or a demotion's cut to the place a later grant resumed from. What the member did as
// an owner outside those stretches stands whatever the word says of them now, and what they wrote
// inside one never counts. A grant that names a stepping down and carries no stretch starting there
// says that one stretch itself.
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
// thereby approve what they wrote while they were out. An owner keeps one removal and one readmission
// per member, and a later one replaces the earlier, so a readmission carries what it needs to stand
// alone: each removal it lifts with that removal's cut and its own resume position, those of the
// owner's earlier readmissions of the member included. The stretch a member was out is then read off
// the readmission, whether or not the removal it answered is still in its author's log.

/** @typedef {{ length: number, fork: number | null }} Cut */
/** @typedef {{ role: 'owner' | 'member', seq: number | null, cut: Cut | null, joining: string | null, over?: number | null, resume?: Cut | null, gaps?: Gap[] }} RoleStatement `over` and `resume` are a grant's: the stepping down it lifts, and where the member's owner statements count again; `gaps` the stretches the member held no role in */
/** @typedef {{ seq: number | null, cut: Cut }} RemovalStatement */
/** @typedef {{ seq: number | null, lifts: { by: string, seq: number, cut?: Cut | null, resume?: Cut | null }[], resume: Cut }} ReadmissionStatement a lift without its own resume resumes where the readmission does */
/** @typedef {{ cut: Cut, resume: Cut }} Gap a stretch of a member's log that never counts: while removed, or while holding no role */
/** @typedef {{ gaps: Gap[], cut: Cut | null }} OutOfRole what the word that stands says: the stretches without the role, and the cut of a demotion */

export const MAX_ROLE_GAPS = 16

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

// Whether the author said of themselves that they are a member.
function steppedDown(rec, author) {
  return rec.roles.get(author)?.role === 'member'
}

// Whether the word that stands about the author is a grant naming the stepping down in their record.
function liftsStepDown(rec, author, word) {
  const own = rec.roles.get(author)
  return word?.role === 'owner' && Number.isInteger(word.over) && own?.seq === word.over && !!word.resume && forkMatches(rec, word.resume)
}

// Where the author said they are a member, as a position in their own log.
function stepDownSeq(rec, author) {
  const own = rec.roles.get(author)
  return own?.role === 'member' && own.seq !== null ? own.seq : Infinity
}

// The stretches of a member's log in which the word about them says they held no role.
function gapsOf(word) {
  const gaps = word?.gaps || []
  const says = word?.role === 'owner' && Number.isInteger(word.over) && !!word.resume && !gaps.some((gap) => gap.cut.length === word.over)
  return says ? [...gaps, { cut: { length: word.over, fork: word.resume.fork }, resume: word.resume }] : gaps
}

// Whether the author's stepping down was answered: by the grant that stands, or, once the role was
// taken away again, by a stretch the demotion carries that starts there.
function stepDownAnswered(rec, author, word) {
  if (word?.role === 'owner') return liftsStepDown(rec, author, word)
  return gapsOf(word).some((gap) => gap.cut.length === stepDownSeq(rec, author))
}

// The positions in an author's log at which an owner statement counts. Absent positions skip the
// comparison, as a vouch without one does. Past a stepping down nothing counts unless it was
// answered, and nothing counts in a stretch without the role or while removed. `passed` are the
// stretches of grants a later stepping down answered. A grant is for one joining: someone who left
// and came back in another holds no role, and only what they wrote before they came back counts.
function ownerWindow(author, rec, word, removal, gaps, passed) {
  const cuts = [removal?.cut, word?.role === 'member' ? word.cut : null]
  if (!cuts.every((cut) => forkMatches(rec, cut))) return () => false
  const measured = [...(word?.gaps || []), ...(gaps || [])]
  if (!measured.every((gap) => forkMatches(rec, gap.resume))) return () => false
  let end = stepDownAnswered(rec, author, word) ? Infinity : stepDownSeq(rec, author)
  for (const cut of cuts) if (cut) end = Math.min(end, cut.length)
  const ended = !rec.active || (word?.role === 'owner' && !sameJoining(word.joining, rec.joining))
  if (ended && rec.memberSeq !== null) end = Math.min(end, rec.memberSeq)
  const out = passed ? [...gapsOf(word), ...passed] : gapsOf(word)
  return (seq) => seq === null || (seq < end && !inGap(out, seq) && !inGap(gaps, seq))
}

/** @param {Gap[] | null | undefined} gaps @param {number} seq */
export function inGap(gaps, seq) {
  return !!gaps && gaps.some((gap) => seq >= gap.cut.length && seq < gap.resume.length)
}

const liftKey = (target, by, seq) => target + '/' + by + '/' + seq

// Whether the author holds the owner role now: by the creator's standing or a grant for the joining
// they are in, while a member and not removed. Having stepped down, only by a grant that names it.
function standsAsOwner(author, rec, word, removal, creatorKey) {
  if (!rec.active || removal) return false
  const granted = word?.role === 'owner' && sameJoining(word.joining, rec.joining)
  if (steppedDown(rec, author)) return granted && liftsStepDown(rec, author, word)
  return author === creatorKey || granted
}

// Records the author's word on each role nobody more senior has spoken about, and returns the
// targets whose own owner statements are read next. A demotion with a cut says the target was an
// owner until then, so what they did before it stands.
function sayRoles(rec, author, counts, said, { protectedKey, records, authors, passed }) {
  const next = []
  for (const [target, stmt] of rec.roles) {
    if (target === author || target === protectedKey || said.has(target) || !counts(stmt.seq)) continue
    // A grant from before the target stepped down has been answered by the stepping down: it says
    // nothing about them now, but what they did as an owner until then is still read, outside the
    // stretches that grant says they held no role in.
    const theirs = records.get(target)
    if (stmt.role === 'owner' && theirs && steppedDown(theirs, target) && !liftsStepDown(theirs, target, stmt)) {
      if (authors.has(target)) continue
      passed.set(target, [...(passed.get(target) || []), ...gapsOf(stmt)])
      next.push(target)
      continue
    }
    said.set(target, { ...stmt, by: author })
    if (stmt.role === 'owner' || stmt.cut) next.push(target)
  }
  return next
}

// Every owner in `owners` was worked through before the author, so is more senior. The most senior
// removal that stands gives the cut; the others are kept, since each has to be lifted for the member
// to come back.
function sayRemovals(rec, author, counts, { removed, owners, protectedKey, lifts, gaps }) {
  for (const [target, removal] of rec.removals) {
    if (target === author || target === protectedKey || !counts(removal.seq) || owners.has(target)) continue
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
    for (const { by, seq, cut, resume: own } of readmission.lifts) {
      const resume = own || readmission.resume
      lifts.set(liftKey(target, by, seq), resume)
      if (cut) addGap(gaps, target, cut, resume)
      const at = held ? held.standing.findIndex((s) => s.by === by && s.seq === seq) : -1
      if (at < 0) continue
      if (!cut) addGap(gaps, target, held.standing[at].cut, resume)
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

// Where each member who stepped down said so in their own log, whether or not they are an owner again.
function stepDownsOf(records) {
  const downs = new Map()
  for (const [key, rec] of records) {
    const own = rec.roles.get(key)
    if (own?.role === 'member' && own.seq !== null) downs.set(key, own.seq)
  }
  return downs
}

/**
 * @param {Map<string, { active: boolean, memberSeq: number | null, joining: string | null, fork: number | null, roles: Map<string, RoleStatement>, removals: Map<string, RemovalStatement>, readmissions: Map<string, ReadmissionStatement> }>} records
 *   normalized records, keyed by peer key hex
 * @param {string} creatorKey
 * @param {Map<string, number> | null} [standIns] the members of a space without an owner and those
 *   who left it, each with its distance from the creator along approvals
 * @returns {{ owners: Set<string>, removed: Map<string, { cut: Cut, by: string, standing: { by: string, seq: number | null, cut: Cut }[] }>, cuts: Map<string, { all?: Cut, owner?: Cut }>, gaps: Map<string, Gap[]>, authors: Set<string>, roleBy: Map<string, string>, outOfRole: Map<string, OutOfRole> }}
 *   `owners` hold the role now; `authors` is everyone whose owner statements were read, so a caller
 *   that fetches records knows whose it needs; `cuts` is where each cut member's log stops counting;
 *   `gaps` the stretches of a readmitted member's log that never count. A removed member's
 *   `standing` lists every removal a readmission has to name. `authors` is in seniority order, and
 *   `roleBy` names whose word on each member's role stands: what decides whether an owner's next
 *   statement about someone would count. `steppedDown` gives, per member who ever stepped down, the
 *   position of that statement: what a grant has to name to lift it. `outOfRole` gives, per member,
 *   what the next statement about their role has to carry (`gapsToCarry`). `lapsedGrants` gives, per
 *   member back in another joining than their grant names, the cut of the demotion that ends it.
 */
export function foldRoles(records, creatorKey, standIns = null) {
  const said = new Map()
  const removed = new Map()
  const owners = new Set()
  const authors = new Set()
  const pending = new Map()
  const lifts = new Map()
  const gaps = new Map()
  const passed = new Map()
  if (creatorKey) pending.set(creatorKey, 0)
  // Nobody speaks about a creator who has not stepped down.
  const creatorRec = records.get(creatorKey)
  const protectedKey = creatorRec && steppedDown(creatorRec, creatorKey) ? null : creatorKey

  // Reads one author's statements, everyone more senior being settled, and returns whom they named.
  // An owner who stepped down can be heard twice: first for what they said until then, and again
  // once an owner made them an owner, for what they said since, at that grant's rank. One who lost
  // the role again since is heard for that stretch too, and keeps the place they were first heard at.
  const hear = (author) => {
    const again = authors.has(author)
    const rec = records.get(author)
    const word = said.get(author)
    const stands = !!rec && standsAsOwner(author, rec, word, removed.get(author), creatorKey)
    if (again && !stands && word?.role !== 'member') return []
    if (!again || stands) {
      authors.delete(author)
      authors.add(author)
    }
    if (!rec) return []
    const inWindow = ownerWindow(author, rec, word, removed.get(author), gaps.get(author), passed.get(author))
    const since = stepDownSeq(rec, author)
    const counts = again ? (seq) => seq !== null && seq >= since && inWindow(seq) : inWindow
    if (stands) owners.add(author)
    const named = sayRoles(rec, author, counts, said, { protectedKey, records, authors, passed })
    sayReadmissions(rec, counts, { removed, lifts, gaps })
    sayRemovals(rec, author, counts, { removed, owners, protectedKey, lifts, gaps })
    return named
  }

  for (let next = mostSenior(pending); next; next = mostSenior(pending)) {
    pending.delete(next.key)
    for (const target of hear(next.key)) pending.set(target, next.depth + 1)
  }

  // A stand-in nobody spoke about is an owner by default. Settling that before its statements are
  // read is what keeps a more junior stand-in from speaking about it afterwards. One who stepped
  // down is no owner by default, so a junior's grant that names the stepping down is still open;
  // whoever a stand-in makes an owner again is heard again, as in the chain above.
  for (const author of bySeniority(standIns)) {
    if (authors.has(author)) continue
    const rec = records.get(author)
    if (!said.has(author) && !(rec && steppedDown(rec, author))) said.set(author, STAND_IN)
    for (const again = hear(author); again.length;) {
      const target = again.shift()
      if (authors.has(target)) again.push(...hear(target))
    }
  }

  const cuts = new Map()
  for (const [key, { cut }] of removed) cuts.set(key, { all: cut })
  for (const [key, word] of said) {
    if (word.role === 'member' && word.cut) cuts.set(key, { ...cuts.get(key), owner: word.cut })
  }
  const roleBy = new Map()
  for (const [key, word] of said) if (word.by) roleBy.set(key, word.by)
  return { owners, removed, cuts, gaps, authors, roleBy, outOfRole: outOfRoleOf(said, passed), lifts, steppedDown: stepDownsOf(records), lapsedGrants: lapsedGrantsOf(records, said) }
}

// The members whose standing grant is for an earlier joining: they left and came back. The grant gives
// them nothing, but only their own record says so, and they can write that again. A demotion with the
// cut given here, the place their new record stands at, ends their word by the owner's own statement.
function lapsedGrantsOf(records, said) {
  const out = new Map()
  for (const [key, word] of said) {
    const rec = records.get(key)
    if (word.role !== 'owner' || !rec?.active || rec.memberSeq === null || sameJoining(word.joining, rec.joining)) continue
    out.set(key, { length: rec.memberSeq, fork: rec.fork })
  }
  return out
}

// What the word about each member says of the stretches they held no role in: the word that
// stands, or, for a member nobody has spoken about since they stepped down, the grants before it.
function outOfRoleOf(said, passed) {
  const out = new Map()
  for (const [key, held] of passed) if (held.length && !said.has(key)) out.set(key, { gaps: held, cut: null })
  for (const [key, word] of said) {
    const held = { gaps: gapsOf(word), cut: word.role === 'member' ? word.cut : null }
    if (held.gaps.length || held.cut) out.set(key, held)
  }
  return out
}

/**
 * The stretches the next statement about a member's role carries, so that it stands alone once it
 * replaces the word that stands. A demotion carries what that word says. A grant adds the stretch
 * it ends: from the cut of the demotion it answers, and from a stepping down nothing answered yet.
 * Past the most a statement holds, the oldest stretch is dropped, never the one that answers the
 * stepping down that stands: only that a statement written inside it does not count is forgotten.
 *
 * @param {OutOfRole | null | undefined} standing the fold's `outOfRole` for the member
 * @param {{ down?: number | null, resume?: Cut | null }} [now] where the member's stepping down
 *   stands, and for a grant where their log stands
 * @returns {Gap[]}
 */
export function gapsToCarry(standing, { down = null, resume = null } = {}) {
  const gaps = [...(standing?.gaps || [])]
  if (resume && standing?.cut) gaps.push({ cut: standing.cut, resume })
  if (resume && down !== null && !gaps.some((gap) => gap.cut.length === down)) gaps.push({ cut: { length: down, fork: resume.fork }, resume })
  while (gaps.length > MAX_ROLE_GAPS) gaps.splice(Math.max(0, gaps.findIndex((gap) => gap.cut.length !== down)), 1)
  return gaps
}
