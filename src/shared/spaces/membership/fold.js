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
// Third-party removal is NOT modelled: a claim about someone else's membership would need an ordered
// log to decide which of two concurrent claims came first. A peer whose bee hasn't replicated yet is
// simply absent from `records` — it (and anyone only it approved) stays out until it arrives, then
// the next fold self-heals.
//

import { UNKNOWN_DISPLAY_NAME } from '../../contract/limits.js'
import { isPersonKey } from '../../contract/principals.js'

/**
 * Members plus the authorization tree behind them. Callers that only need the roster take
 * `.members`; discovery takes `.authorized`, since it must open the bees of a departed member's
 * approvees too or they are never fetched and can never heal.
 *
 * @param {Map<string, { active: boolean, approvals: Iterable<string>, memberSeq?: number, approvalSeqs?: Map<string, number> }>} records
 *   keyed by peer key hex. `active` is p's own `member/S.active` (false ⇒ departed, absent ⇒ never
 *   joined); `approvals` the joiner keys p authored `approved/S/<joiner>` for; `memberSeq` the log
 *   position of p's own `member/S` record; `approvalSeqs` the position of each approval, when known.
 * @param {string} creatorKey the permanent root of authorization
 * @returns {{ members: Set<string>, authorized: Set<string>, approved: Set<string> }}
 */
export function foldMembership(records, creatorKey) {
  const norm = new Map()
  for (const [k, rec] of records) norm.set(k, normalizeRecord(rec))

  // Reachability from the root through standing approval edges, ignoring `active`. Seeded with
  // creatorKey unconditionally so the root anchors the tree even when its own record has not
  // replicated — it then contributes no edges, leaving the tree at {creator}.
  const authorized = new Set()
  const approved = new Set()
  const pending = []
  if (creatorKey) { authorized.add(creatorKey); pending.push(creatorKey) }
  while (pending.length) {
    const rec = norm.get(pending.pop())
    if (!rec) continue
    for (const j of rec.approvals) {
      if (!vouchStands(rec, j)) continue
      approved.add(j)
      if (authorized.has(j)) continue
      authorized.add(j)
      pending.push(j)
    }
  }

  const members = new Set()
  for (const k of authorized) if (norm.get(k)?.active) members.add(k)

  return { members, authorized, approved }
}

function normalizeRecord(rec) {
  return {
    active: !!rec?.active,
    approvals: toSet(rec?.approvals),
    memberSeq: typeof rec?.memberSeq === 'number' ? rec.memberSeq : null,
    approvalSeqs: rec?.approvalSeqs instanceof Map ? rec.approvalSeqs : null,
  }
}

// The approvals in one peer's record that count as vouches in the fold.
export function standingApprovals(rec) {
  const norm = normalizeRecord(rec)
  return [...norm.approvals].filter((j) => vouchStands(norm, j))
}

// A departed peer's vouch stands only if the log shows it was authored before the departure.
function vouchStands(rec, joiner) {
  if (rec.active || rec.memberSeq === null || !rec.approvalSeqs) return true
  const seq = rec.approvalSeqs.get(joiner)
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
    out.set(j, { displayName: meta.displayName || UNKNOWN_DISPLAY_NAME, avatar: meta.avatar ?? null, ts: meta.ts })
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
