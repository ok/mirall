// Pure OR-Set (conflict-free add/remove set) fold: given the replicated membership
// records of a roster, compute the current member set. The fold is order-independent
// and idempotent — a pure function of the records, no linearization step — so every
// replica converges on the same set regardless of the order records arrive in.
//
// Two INDEPENDENT questions, never conflated:
//   AUTHORIZATION — is p in the approval tree rooted at the creator? Historical and grow-only;
//     the only retraction is deleting the vouch (revokeApproval), an edit to the author's own log.
//   LIVENESS — does p assert `member/S = { active: true }`? Only p writes it, only p retracts it.
// p is a member iff both hold.
//
// Deriving authorization from the MEMBER set rather than from the tree alone would let a departure
// retroactively invalidate every vouch its author ever wrote — the creator leaving would unroot the
// tree and empty the space, and any inviter leaving would orphan everyone it alone vouched for. So
// the creator's key is the permanent root of authorization: it marks where the chain starts and
// confers no powers, while the creator stays subject to liveness like every other member.
//
// A vouch authored AFTER its author recorded its own departure confers nothing. `approvalSeqs` and
// `memberSeq` are positions in the same append-only log, so that comparison needs no clock and no
// local state, and every replica derives the same answer. Absent seqs skip the check.
//
// An approval names the JOINING it approves, and a member's own record the joining it belongs to. A
// vouch admits only the joining it names, so a record of an earlier participation neither admits a
// later one nor ends it. A record that names none stands for any.
//
// REMOVAL is an owner's statement about someone else, settled by seniority in roles.js. A removed
// peer is not a member whoever vouches for them, and their own records count only up to the removal's
// cut. Only an owner's readmission that names the removal brings them back (roles.js), and an
// approval of a removed peer counts for nothing until then. A peer whose bee hasn't replicated yet is simply absent from `records` — it (and anyone only
// it approved) stays out until it arrives, then the next fold self-heals.
//

import { UNKNOWN_DISPLAY_NAME } from '../../contract/limits.js'
import { isPersonKey } from '../../contract/principals.js'
import { MAX_ROLE_GAPS, foldRoles, forkMatches, inGap, sameJoining, validCut } from './roles.js'

/**
 * Members plus the authorization tree behind them. Callers that only need the roster take
 * `.members`; discovery takes `.authorized` and `.authors`, since it must open the bees of a
 * departed member's approvees and of every owner too, or they are never fetched and can never heal.
 *
 * @param {Map<string, { active: boolean, approvals: Iterable<string>, memberSeq?: number, approvalSeqs?: Map<string, number>, joining?: string | null, approvalJoinings?: Map<string, string | null>, fork?: number, roles?: Map<string, object>, removals?: Map<string, object> }>} records
 *   keyed by peer key hex. `active` is p's own `member/S.active` (false ⇒ departed, absent ⇒ never
 *   joined); `approvals` the joiner keys p authored `approved/S/<joiner>` for; `memberSeq` the log
 *   position of p's own `member/S` record; `approvalSeqs` the position of each approval, when known.
 *   `joining` and `approvalJoinings` name the joinings; `roles` and `removals` are p's owner
 *   statements by target, each with its `seq` and `cut`; `fork` is the fork p's log was read at.
 * @param {string} creatorKey the permanent root of authorization
 *   `vouchedJoinings` holds, per vouched peer, the joinings its standing vouches name (null for a
 *   vouch that names none), so a caller can tell a peer vouched for another joining from one
 *   vouched for this one before that peer's own record is readable.
 *   `removals` names, per removed peer, who removed them and every removal a readmission must lift;
 *   `lifted` the removals a readmission did lift, per peer. `standIns` says the space has no owner,
 *   so its members stand in as owners.
 * @returns {{ members: Set<string>, authorized: Set<string>, approved: Set<string>, vouchedJoinings: Map<string, Set<string | null>>, owners: Set<string>, standIns: boolean, removed: Set<string>, removals: Map<string, { by: string, standing: { by: string, seq: number | null, cut: import('./roles.js').Cut }[] }>, roleBy: Map<string, string>, cuts: Map<string, { all?: import('./roles.js').Cut, owner?: import('./roles.js').Cut }>, authors: Set<string> }}
 */
export function foldMembership(records, creatorKey) {
  const norm = new Map()
  for (const [k, rec] of records) norm.set(k, normalizeRecord(rec))

  let { roles, tree, members, owners } = settle(norm, creatorKey, null)
  // A space without an owner: every member stands in, and what they say as owners is folded, as is
  // what those who left said until they did. One who was made an owner and whose record is not read
  // may still be one, so nobody stands in for them yet.
  const standIns = !owners.size && [creatorKey, ...roles.authors].every((key) => norm.has(key))
  if (standIns) {
    ({ roles, tree, members, owners } = settle(norm, creatorKey, distances(norm, creatorKey, roles)))
  }
  const { authorized, approved, vouchedJoinings, outJoinings } = tree

  const removals = new Map()
  for (const [key, { by, standing }] of roles.removed) removals.set(key, { by, standing: standing.map((s) => ({ by: s.by, seq: s.seq, cut: s.cut })) })
  // The removals a standing readmission lifted, per member: what a member who came back is no
  // longer bound by, whoever tells them of it.
  const lifted = new Map()
  for (const key of roles.lifts.keys()) {
    const [target, by, seq] = key.split('/')
    lifted.set(target, [...(lifted.get(target) || []), { by, seq: Number(seq) }])
  }
  return { members, authorized, approved, vouchedJoinings, outJoinings, owners, standIns, removed: new Set(roles.removed.keys()), removals, lifted, roleBy: roles.roleBy, steppedDown: roles.steppedDown, outOfRole: roles.outOfRole, cuts: roles.cuts, authors: roles.authors, lapsedGrants: new Map([...roles.lapsedGrants].filter(([key]) => members.has(key))) }
}

function settle(norm, creatorKey, standIns) {
  const roles = foldRoles(norm, creatorKey, standIns)
  const tree = reach(norm, creatorKey, roles)
  const members = new Set()
  for (const k of tree.admitted) if (norm.get(k)?.active && !roles.removed.has(k)) members.add(k)
  const owners = new Set()
  for (const k of roles.owners) if (members.has(k)) owners.add(k)
  return { roles, tree, members, owners }
}

// Whether the peer is or was in the space: an approval alone gives nobody a say.
function everJoined(rec) {
  return !!rec && (rec.active || rec.memberSeq !== null)
}

// The distance from the creator, along the vouches that admit it, of each member and of each who left
// by themselves: the shortest, so the order the records arrived in does not matter.
function distances(norm, creatorKey, { removed, gaps }) {
  const dist = new Map()
  const seen = new Set([creatorKey])
  for (let depth = 1, frontier = [creatorKey]; frontier.length; depth++) {
    const next = []
    for (const key of frontier) {
      const rec = norm.get(key)
      if (!rec) continue
      const standing = { admitted: true, cut: removed.get(key)?.cut ?? null, gaps: gaps.get(key) }
      for (const j of rec.approvals) {
        if (seen.has(j) || !vouchStands(rec, j, standing)) continue
        if (!sameJoining(rec.approvalJoinings?.get(j), norm.get(j)?.joining)) continue
        seen.add(j)
        if (everJoined(norm.get(j)) && !removed.has(j)) dist.set(j, depth)
        next.push(j)
      }
    }
    frontier = next
  }
  return dist
}

// Reachability from the root through standing approval edges, ignoring `active`. Seeded with
// creatorKey unconditionally so the root anchors the tree even when its own record has not
// replicated — it then contributes no edges, leaving the tree at {creator}. `admitted` is the part
// reached by a vouch for the joining the peer is in; a peer first reached otherwise is walked again
// once admitted, since only then do the vouches it wrote after its member record count. A removed
// peer is still walked, for what it vouched for before its cut, but is not `approved`: no vouch
// lets it back in.
function reach(norm, creatorKey, { removed, gaps }) {
  const authorized = new Set()
  const admitted = new Set()
  const approved = new Set()
  const vouchedJoinings = new Map()
  // The joinings a removed peer was vouched for: a request of theirs that names another is one to
  // come back, whatever the clocks of the devices that carried it say.
  const outJoinings = new Map()
  const pending = []
  if (creatorKey) { authorized.add(creatorKey); admitted.add(creatorKey); pending.push(creatorKey) }
  while (pending.length) {
    const key = pending.pop()
    const rec = norm.get(key)
    if (!rec) continue
    const standing = { admitted: admitted.has(key), cut: removed.get(key)?.cut ?? null, gaps: gaps.get(key) }
    for (const j of rec.approvals) {
      if (!vouchStands(rec, j, standing)) continue
      const named = rec.approvalJoinings?.get(j) ?? null
      const joinings = removed.has(j) ? outJoinings : vouchedJoinings
      if (!removed.has(j)) approved.add(j)
      if (!joinings.has(j)) joinings.set(j, new Set())
      joinings.get(j).add(named)
      const admits = !admitted.has(j) && sameJoining(named, norm.get(j)?.joining)
      if (authorized.has(j) && !admits) continue
      authorized.add(j)
      if (admits) admitted.add(j)
      pending.push(j)
    }
  }
  return { authorized, admitted, approved, vouchedJoinings, outJoinings }
}

function normalizeRecord(rec) {
  return {
    active: !!rec?.active,
    approvals: toSet(rec?.approvals),
    memberSeq: typeof rec?.memberSeq === 'number' ? rec.memberSeq : null,
    approvalSeqs: rec?.approvalSeqs instanceof Map ? rec.approvalSeqs : null,
    joining: typeof rec?.joining === 'string' ? rec.joining : null,
    approvalJoinings: rec?.approvalJoinings instanceof Map ? rec.approvalJoinings : null,
    fork: typeof rec?.fork === 'number' ? rec.fork : null,
    roles: statements(rec?.roles, roleStatement),
    removals: statements(rec?.removals, removalStatement),
    readmissions: statements(rec?.readmissions, readmissionStatement),
  }
}

// A malformed statement is dropped, as a malformed joiner key is: one bad row never fails the fold.
function statements(map, normalize) {
  const out = new Map()
  if (!(map instanceof Map)) return out
  for (const [target, raw] of map) {
    const stmt = normalize(raw)
    if (stmt) out.set(target, stmt)
  }
  return out
}

const seqOf = (raw) => (typeof raw?.seq === 'number' ? raw.seq : null)

function roleStatement(raw) {
  if (raw?.role !== 'owner' && raw?.role !== 'member') return null
  return {
    role: raw.role, seq: seqOf(raw), cut: validCut(raw.cut), joining: typeof raw.joining === 'string' ? raw.joining : null,
    over: Number.isInteger(raw.over) ? raw.over : null, resume: validCut(raw.resume), gaps: roleGaps(raw.gaps),
  }
}

// A stretch that lacks either end says nothing, and a statement that carries none says none.
function roleGaps(raw) {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, MAX_ROLE_GAPS).map((gap) => ({ cut: validCut(gap?.cut), resume: validCut(gap?.resume) })).filter((gap) => gap.cut && gap.resume)
}

function removalStatement(raw) {
  const cut = validCut(raw?.cut)
  return cut ? { seq: seqOf(raw), cut } : null
}

// A readmission that names no removal, or no place to resume from, lifts nothing.
const MAX_LIFTS = 16

function readmissionStatement(raw) {
  const resume = validCut(raw?.resume)
  if (!resume || !Array.isArray(raw.lifts)) return null
  const lifts = raw.lifts.slice(0, MAX_LIFTS).filter((l) => isPersonKey(l?.by) && Number.isInteger(l.seq))
    .map((l) => ({ by: l.by, seq: l.seq, cut: validCut(l.cut), resume: validCut(l.resume) }))
  return lifts.length ? { seq: seqOf(raw), lifts, resume } : null
}

// The approvals in one peer's record that count as vouches in the fold, for a peer that is admitted
// and not removed.
export function standingApprovals(rec) {
  const norm = normalizeRecord(rec)
  return [...norm.approvals].filter((j) => vouchStands(norm, j, { admitted: true, cut: null, gaps: null }))
}

// A vouch stands when the log shows it was authored while its author stood: before the cut of the
// author's removal, and, for an author who departed or is in a joining nobody vouched for, before
// their member record. A readmitted author's vouch from while they were out never stands.
function vouchStands(rec, joiner, { admitted, cut, gaps }) {
  const seq = rec.approvalSeqs?.get(joiner)
  if (cut && (!forkMatches(rec, cut) || (seq !== undefined && seq >= cut.length))) return false
  if (gaps && (!gaps.every((gap) => forkMatches(rec, gap.resume)) || (seq !== undefined && inGap(gaps, seq)))) return false
  if ((rec.active && admitted) || rec.memberSeq === null || !rec.approvalSeqs) return true
  return seq === undefined || seq < rec.memberSeq
}

/** @internal */
export function foldMemberSet(records, creatorKey) {
  return foldMembership(records, creatorKey).members
}

// Which of a departing peer's vouchees the observer takes over before revoking its own vouch for
// that peer. Revoking alone unroots the leaver, and with it everyone the leaver alone vouched for,
// so the observer re-parents that subtree onto itself. Only a leaver the observer's fold authorizes
// has such a subtree: its approvals already count in that fold, so taking them over confers no new
// trust, including one authored since the fold last ran. Never the leaver itself (that would
// re-vouch the very peer being revoked), never us (the fold roots authorization elsewhere), and
// never a key that is not a person key.
export function voucheesToAdopt(approvals, { selfKey, leaverKey, authorized }) {
  if (!authorized.has(leaverKey)) return []
  const out = []
  for (const k of approvals || []) {
    if (k === selfKey || k === leaverKey || !isPersonKey(k)) continue
    out.push(k)
  }
  return out
}

function toSet(it) {
  return it instanceof Set ? it : new Set(it || [])
}

// Whether a reconnecting member's join request may take the idempotent re-grant shortcut
// (re-sending the space content key, SCK, without a fresh approval).
// Only a peer we still hold AND have NOT observed leaving: a just-left peer (leave-tombstone set)
// can still linger in the member set while handleLeaveFrame's removeMember has not yet committed,
// so re-granting it there would silently re-admit it — it must go through fresh approval instead.
export function reconnectGrantAllowed(isMember, hasLeft) {
  return isMember && !hasLeft
}

// Whether a durable leave-tombstone still suppresses a member. Honored while the leaver has not
// re-asserted a NEWER membership than the one we saw it leave (memberTs from the leaver's own
// clock is monotonic, so a genuine rejoin writes a strictly-later member/<S> ts and self-clears
// the tombstone). leaveTs == null means "not tombstoned".
export function tombstoneActive(leaveTs, memberTs) {
  return leaveTs != null && (memberTs || 0) <= leaveTs
}

// Which fold-observed inactive peers are genuine leavers the observer must act on (revoke +
// tombstone, mirroring handleLeaveFrame): they were in OUR member set last fold AND their read
// record now says not-a-member. Both gates are positive evidence — a stranger, an unreplicated
// peer, or a cascade victim never qualifies.
export function observedLeavers(prevMembers, inactive) {
  if (!inactive || !inactive.size || !prevMembers || !prevMembers.size) return []
  const out = []
  for (const k of inactive) if (prevMembers.has(k)) out.push(k)
  return out
}

// Whether a departure the fold reads is one this peer already acted on. A departure is identified
// by its own stamp, on the leaver's clock like the stamp kept for the leave last applied, so the
// same record is never applied twice — not after the tombstone that guarded it is lifted by a
// rejoin request, and not after a restart. A departure without a stamp (the key was deleted)
// cannot be told from a new one and is never taken as applied.
export function departureAlreadyApplied(appliedTs, departedTs) {
  return departedTs > 0 && appliedTs != null && departedTs <= appliedTs
}

// Pure fold (mirrors member-set.js): from the request RECEIPTS and dismissal TOMBSTONES
// authored by the current members of a space, compute who is waiting for approval. A pending
// joiner's own bee is never replicated to members (read gate), so a request rides a member's
// `request/<S>/<j>` receipt; a member's `denied/<S>/<j>` tombstone withdraws it.
//
// Joiner j is pending iff some member vouched a receipt for j, j is not already a member /
// approved-by-any-member / a known leaver, and j's freshest receipt is newer than j's freshest
// dismissal (LWW, last-writer-wins — a deny clears the ask, a later fresh knock re-surfaces
// it; revocation is not modelled, the same stance as member-set.js).
//
//   requests : Map<joinerKey, { displayName, avatar, ts }>   (union across members, max ts)
//   denied   : Map<joinerKey, ts>                            (union across members, max ts)
//   members, approved, lefts : Set<keyHex>
// Returns Map<joinerKey, { displayName, avatar, ts }> of current pending requests.

const EMPTY_SET = new Set()
const EMPTY_MAP = new Map()

export function foldPendingSet({ requests, denied, members, approved, lefts }) {
  const isMember = members || EMPTY_SET
  const isApproved = approved || EMPTY_SET
  const leftAt = lefts || EMPTY_MAP          // Map<joinerKey, leaveTs>
  const tombstones = denied || EMPTY_MAP

  const out = new Map()
  for (const [j, meta] of (requests || EMPTY_MAP)) {
    if (isMember.has(j) || isApproved.has(j)) continue
    // A leaver stays suppressed only while their leave is at least as recent as this receipt; a
    // strictly-newer receipt is a genuine re-request and must surface (mirrors the denial rule
    // below). Without this a durable tombstone would hide a rejoin request forever on any co-member
    // that learned of the request via replication rather than a direct frame.
    const leaveTs = leftAt.get?.(j)
    if (leaveTs != null && meta.ts <= leaveTs) continue
    const deniedTs = tombstones.get(j)
    if (deniedTs != null && deniedTs >= meta.ts) continue
    out.set(j, { displayName: meta.displayName || UNKNOWN_DISPLAY_NAME, avatar: meta.avatar ?? null, ts: meta.ts, joining: meta.joining ?? null })
  }
  return out
}

// Best-known identity for a member, merged from (highest priority first): live swarm meta (the
// handshake — freshest), the replicated profile bee, then whatever we already hold; the
// UNKNOWN_DISPLAY_NAME/null placeholders rank last so we never regress a name we once knew.
// Returns { entry, changed }; changed is false when held already equals the merge (skip the write+emit).
// The inverse of the UNKNOWN_DISPLAY_NAME default below: a caller that must not persist a placeholder asks
// for the name it can actually stand behind. Audit rows snapshot names at write time and never
// join at render, so a placeholder written into one is a fake name pinned forever — null lets the
// viewer degrade to the short key, which is at least correlatable.
export function displayNameOrNull(name) {
  return name && name !== UNKNOWN_DISPLAY_NAME ? name : null
}

// The identity fields a member entry carries beside displayName, each taken from the first tier
// that knows it: live meta, then the replicated profile, then the entry already held. The
// encrypted loose-catalog key and its epoch travel as a pair from the SAME tier — an epoch from
// one tier never decrypts a key from another.
const IDENTITY_FIELDS = ['avatar', 'looseCatalogKey']
const COMPARED_FIELDS = ['displayName', ...IDENTITY_FIELDS, 'looseCatalogKeyEnc', 'looseCatalogEpoch']

function firstKnown(field, tiers) {
  for (const tier of tiers) if (tier?.[field] != null) return tier[field]
  return null
}

function firstEncryptedKey(tiers) {
  const tier = tiers.find((t) => t?.looseCatalogKeyEnc != null)
  return { looseCatalogKeyEnc: tier?.looseCatalogKeyEnc ?? null, looseCatalogEpoch: tier?.looseCatalogEpoch ?? null }
}

export function mergeMemberIdentity({ publicKey, meta, profile, held }) {
  const tiers = [meta, profile, held]
  const entry = { publicKey, displayName: tiers.map((t) => t?.displayName).find(Boolean) || UNKNOWN_DISPLAY_NAME }
  for (const field of IDENTITY_FIELDS) entry[field] = firstKnown(field, tiers)
  Object.assign(entry, firstEncryptedKey(tiers))
  if (!held) return { entry, changed: true }
  const changed = COMPARED_FIELDS.some((k) => entry[k] !== (held[k] ?? null))
  return { entry, changed }
}
