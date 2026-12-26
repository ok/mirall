// The user's replicated profile bee: public identity (displayName/avatar), the membership
// manifest (member/, approved/, invite/, request/, denied/ — the records peers fold
// membership from), and per-space key announcements (drive/, loosecat/, loosecatEnc/, loosecatEpoch/).
// Also the bounded readers of PEERS' profile bees: every remote read is deadline-capped
// so an offline or not-yet-replicated peer degrades to null/empty instead of hanging.
import { createBee, storeEpoch } from '../core/store.js'
import { PROFILE_BEE } from '../core/restore-hold.js'
import { withReadTimeout, peerReadTimeoutMs, interactiveReadTimeoutMs } from '../core/with-timeout.js'

import { getMembershipCaps, getCaptureMemberRecordMs } from '../core/runtime-config.js'
import { clampDisplayName, sanitizeAvatar } from '../contract/identity-limits.js'
import { CODES } from '../contract/errors.js'
import { AppError } from '../core/errors.js'
import { principalRef, isPersonKey } from '../contract/principals.js'
import { carriedLifts } from './membership/removal-notice.js'
import { UNKNOWN_DISPLAY_NAME } from '../contract/limits.js'
import { isEpoch } from '../shares/catalog-keys.js'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { createLogger } from '../core/logger.js'
import { Subsystem } from '../core/subsystem.js'
import { prefixRange } from '../core/bee-keys.js'
/** @import { Profile } from '../contract/responses.js' */

import { openProfileBee, withPeerBee, capturePeerBee } from './peer-bee.js'

// The peer-bee reads keep their address here: three other modules already reach a peer's profile
// through this one, and openProfileBee is the handle they open it with.
export { openProfileBee, withPeerBee, capturePeerBee, peerBeeLength, peerBeeCut, heldLength } from './peer-bee.js'

const log = createLogger('membership')

export const CAP_MEMBERSHIP_MANIFEST = 'caps/membership-manifest'
// Published by a build that applies removals and roles, so an owner can tell which members do not.
export const CAP_ROLES = 'caps/roles-v1'

let profileBee
let profileStore = -1

/** @internal production opens the profile bee through this file's own _open() */
export async function initProfile() {
  if (profileBee && profileStore === storeEpoch() && !profileBee.core.closed) return
  profileStore = storeEpoch()
  profileBee = createBee(PROFILE_BEE)
  await profileBee.ready()
}

/** @returns {Promise<Profile | null>} */
export async function getProfile() {
  const displayName = await profileBee.get('displayName')
  if (!displayName) return null
  const avatar = await profileBee.get('avatar')
  return {
    displayName: displayName.value,
    avatar: avatar?.value || null,
    ...principalRef(b4a.toString(profileBee.core.key, 'hex')),
  }
}

// A NEW avatar of our own is refused, not dropped: sanitizeAvatar's null means "no avatar", and
// storing it would answer the save as if the chosen picture had been kept. The avatar already stored
// comes back unchanged with every name edit, so it keeps the ingest rule (dropped to null once it no
// longer passes) and never blocks the rename. Checked before anything is written.
async function avatarToStore(avatar) {
  const maxBytes = getMembershipCaps().maxAvatarBytes
  if (!avatar) return null
  if (avatar === (await profileBee.get('avatar'))?.value) return sanitizeAvatar(avatar, maxBytes)
  if (sanitizeAvatar(avatar, 0) === null) throw new AppError(CODES.INVALID_ARGUMENT, 'avatar is not an image data URI')
  if (maxBytes && avatar.length > maxBytes) throw new AppError(CODES.AVATAR_TOO_LARGE, 'avatar exceeds maxAvatarBytes')
  return avatar
}

export async function setProfile({ displayName, avatar }) {
  const stored = avatar === undefined ? undefined : await avatarToStore(avatar)
  await profileBee.put('displayName', clampDisplayName(displayName))
  if (stored !== undefined) await profileBee.put('avatar', stored)
  await profileBee.put('publicKey', b4a.toString(profileBee.core.key, 'hex'))
}

export class ProfileBee extends Subsystem {
  async _open() { await initProfile() }

  get bee() { return profileBee }

  async _close() {
    const bee = profileBee
    profileBee = undefined
    await bee?.close()
  }
}

export function getProfileKey() {
  return profileBee.core.key
}

/** @returns {string | null} */
export function getLocalPublicKeyHex() {
  if (!profileBee) return null
  return b4a.toString(profileBee.core.key, 'hex')
}

// For the paths that stamp our key onto something: a closed profile has no key to stamp.
/** @returns {string} */
export function requireLocalPublicKeyHex() {
  const key = getLocalPublicKeyHex()
  if (!key) throw new AppError(CODES.UNKNOWN, 'the profile is not open')
  return key
}

export function getProfileBee() {
  return profileBee
}

// The profile core's signer (secret/public keypair + manifest namespace). profileKey is
// the manifest hash, so a verifier needs the signer key + namespace to bind a handshake
// signature back to profileKey (the handshake identity binding).
export function getIdentitySigner() {
  const core = profileBee?.core
  const kp = core?.keyPair
  const namespace = core?.manifest?.signers?.[0]?.namespace
  if (!kp?.secretKey || !kp?.publicKey || !namespace) return null
  return { secretKey: kp.secretKey, publicKey: kp.publicKey, namespace }
}

export async function ensureMembershipManifestCap() {
  const entry = await profileBee.get(CAP_MEMBERSHIP_MANIFEST)
  if (!entry?.value) {
    await profileBee.put(CAP_MEMBERSHIP_MANIFEST, true)
  }
}

export async function ensureRolesCap() {
  const entry = await profileBee.get(CAP_ROLES)
  if (!entry?.value) await profileBee.put(CAP_ROLES, true)
}

// An owner's statements. Each is one record in this profile, so its place in the log is what says
// whether its author was an owner when it was written. A grant names the joining it is for; taking
// the role away carries the cut that ends the member's owner statements. A grant to someone who
// stepped down names that statement (`over`) and where their owner statements count again (`resume`).
// The record replaces this owner's earlier word on the member, so it carries the stretches of the
// member's log in which they held no role (`gaps`, from `gapsToCarry`).
/** @param {string} spaceId @param {string} memberKeyHex @param {'owner' | 'member'} role @param {{ joining?: string | null, cut?: { length: number, fork: number | null } | null, over?: number | null, resume?: { length: number, fork: number | null } | null, gaps?: import('./membership/roles.js').Gap[] }} [opts] */
export async function markOwnerRole(spaceId, memberKeyHex, role, { joining = null, cut = null, over = null, resume = null, gaps = [] } = {}) {
  await ensureMembershipManifestCap()
  await ensureRolesCap()
  const lift = over !== null && resume ? { over, resume } : {}
  await profileBee.put('owner/' + spaceId + '/' + memberKeyHex, { role, ts: Date.now(), ...joiningField(joining), ...(cut ? { cut } : {}), ...lift, ...(gaps.length ? { gaps } : {}) })
}

// The cut is the member's log as this owner saw it: nothing they write past it counts.
/** @param {string} spaceId @param {string} memberKeyHex @param {{ length: number, fork: number | null }} cut */
export async function markRemoval(spaceId, memberKeyHex, cut) {
  await ensureMembershipManifestCap()
  await ensureRolesCap()
  await profileBee.put('removed/' + spaceId + '/' + memberKeyHex, { cut, ts: Date.now() })
}

// Lifts the removals named, each by its author and its place in that author's log; the member's word
// counts again from `resume`. The record replaces this owner's earlier readmission of the member and
// carries what that one lifted (removal-notice.js). Returns every lift the record now holds.
/** @param {string} spaceId @param {string} memberKeyHex @param {{ lifts: { by: string, seq: number, cut?: { length: number, fork: number | null } | null }[], resume: { length: number, fork: number | null } }} readmission */
export async function markReadmission(spaceId, memberKeyHex, { lifts, resume }) {
  await ensureMembershipManifestCap()
  await ensureRolesCap()
  const key = 'readmitted/' + spaceId + '/' + memberKeyHex
  const all = carriedLifts((await profileBee.get(key))?.value, lifts, resume)
  await profileBee.put(key, { lifts: all, resume, ts: Date.now() })
  return all
}

// `joining` is the participation id of the joining this record opens; an approval that names a
// joining counts for that one only.
/** @param {string} spaceId @param {{ refresh?: boolean, joining?: string | null }} [opts] */
export async function markOwnMembership(spaceId, { refresh = false, joining = null } = {}) {
  await ensureMembershipManifestCap()
  // Boot backfill (refresh=false): if we're already an active member, keep the existing record (and
  // its ts) rather than re-stamping a fresh Date.now() — a bump would flip every co-member's
  // viewSignature and fan a redundant reconcile out to them on every restart.
  // (Re)join (refresh=true): force a strictly-later ts even over a lingering record, so a co-member
  // that tombstoned us self-clears (tombstoneActive) on our return — covers the case where the prior
  // leave's clearOwnMembership was swallowed and left a stale-active record behind.
  if (!refresh) {
    const existing = await profileBee.get('member/' + spaceId)
    if (existing?.value?.active) return
  }
  await profileBee.put('member/' + spaceId, { active: true, ts: Date.now(), ...joiningField(joining) })
}

function receiptCovers(receipt, joining, newerThan) {
  const sameRequest = (receipt?.joining ?? null) === (typeof joining === 'string' ? joining : null)
  return sameRequest && (newerThan == null || (receipt?.ts || 0) > newerThan)
}

const joiningField = (joining) => (typeof joining === 'string' ? { joining } : {})

// Record the departure as a value rather than deleting the key: the record's own seq is the log
// position of the departure, which is what lets a reader tell a vouch authored while a member from
// one authored after leaving. A delete erases that position. Readers fold a present-but-inactive
// record and an absent one to the same `active: false`, so this stays compatible both ways. The
// participation id goes with it, in the same batch, so no co-member hydrates it for an ex-member.
// The departure keeps the joining it ends.
export async function clearOwnMembership(spaceId) {
  await ensureMembershipManifestCap()
  const ended = (await profileBee.get('member/' + spaceId))?.value?.joining
  const batch = profileBee.batch()
  try {
    await batch.put('member/' + spaceId, { active: false, ts: Date.now(), ...joiningField(ended) })
    await batch.del('drive/' + spaceId)
    await batch.flush()
  } catch (err) {
    try { await batch.close() } catch {}
    throw err
  }
}

// Authored approval record in our own profile bee: the approver vouches that
// joinerKeyHex was let into spaceId. Authorship of the append-only bee is the
// attribution (there is no detached signature primitive); readable by any peer.
// `joining` names the joining approved, when the approver knows it.
/** @param {string} spaceId @param {string} joinerKeyHex @param {string | null} [joining] */
export async function markApproval(spaceId, joinerKeyHex, joining = null) {
  await ensureMembershipManifestCap()
  await profileBee.put('approved/' + spaceId + '/' + joinerKeyHex, { ts: Date.now(), ...joiningField(joining) })
}

// Revoke our approval of joinerKeyHex (del flips hasOwnApproval/readPeerApproval to false), so the
// OR-Set fold stops counting our vouch and a departed member must be re-approved to rejoin.
export async function revokeApproval(spaceId, joinerKeyHex) {
  if (!profileBee) return
  await profileBee.del('approved/' + spaceId + '/' + joinerKeyHex)
}

// True iff WE authored an approval for joinerKeyHex in this space (our own bee — a local read).
// The admission gate consults this so a peer the owner itself approved is admitted even before
// the fold re-derives them: its peer reads cover the OTHER members' bees, never our own.
export async function hasOwnApproval(spaceId, joinerKeyHex) {
  if (!profileBee) return false
  const entry = await profileBee.get('approved/' + spaceId + '/' + joinerKeyHex)
  return !!entry
}

export async function readPeerApproval(approverProfileKeyHex, spaceId, joinerKeyHex, { timeoutMs = peerReadTimeoutMs() } = {}) {
  try {
    return await withReadTimeout(
      loadPeerApproval(approverProfileKeyHex, spaceId, joinerKeyHex, timeoutMs),
      timeoutMs,
      null,
    )
  } catch {
    return null
  }
}

function loadPeerApproval(approverProfileKeyHex, spaceId, joinerKeyHex, timeoutMs) {
  return withPeerBee(approverProfileKeyHex, async (bee) => {
    const cap = await bee.get(CAP_MEMBERSHIP_MANIFEST)
    if (!cap?.value) return null
    const entry = await bee.get('approved/' + spaceId + '/' + joinerKeyHex)
    return !!entry
  }, { timeoutMs })
}

/** @returns {string} */
export function mintInviteId() {
  return b4a.toString(crypto.randomBytes(16), 'hex')
}

// Per-link invite record authored in our own (replicated) profile bee, so any member can resolve a
// join through this link. Reusable until expiry — not consumed on use.

/**
 * @param {string} spaceId
 * @param {string} inviteId
 * @param {{ autoApprove?: boolean, expiresAt?: number | null }} [opts]
 */
export async function markInvite(spaceId, inviteId, { autoApprove = false, expiresAt = null } = {}) {
  await ensureMembershipManifestCap()
  await profileBee.put('invite/' + spaceId + '/' + inviteId, {
    autoApprove: !!autoApprove,
    expiresAt: Number.isInteger(expiresAt) ? expiresAt : null,
    created: Date.now(),
  })
}

// Revoke a link we minted (we can only del our own bee). The tombstone replicates to co-members.
export async function revokeInvite(spaceId, inviteId) {
  if (!profileBee || !inviteId) return false
  return profileBee.del('invite/' + spaceId + '/' + inviteId)
}

export async function readOwnInvite(spaceId, inviteId) {
  if (!profileBee || !inviteId) return null
  const entry = await profileBee.get('invite/' + spaceId + '/' + inviteId)
  return entry?.value || null
}

// { resolved: true, value } = the LIVE bee answered; value null means the record is
// genuinely absent there (revoked or never minted) — authoritative, so callers must NOT
// fall back to a stale snapshot for it. Bare null = the read FAILED (timeout / head sync not
// finished) and says nothing about the record.
export async function readPeerInvite(profileKeyHex, spaceId, inviteId) {
  try {
    return await withReadTimeout(loadPeerInvite(profileKeyHex, spaceId, inviteId), peerReadTimeoutMs(), null)
  } catch {
    return null
  }
}

function loadPeerInvite(profileKeyHex, spaceId, inviteId) {
  return withPeerBee(profileKeyHex, async (bee, { synced }) => {
    if (!synced) return null
    const cap = await bee.get(CAP_MEMBERSHIP_MANIFEST)
    if (!cap?.value) return { resolved: true, value: null }
    const entry = await bee.get('invite/' + spaceId + '/' + inviteId)
    return { resolved: true, value: entry?.value || null }
  })
}

// Local-only read at the highest CONTIGUOUS snapshot we hold of the peer's bee: a
// checkout at contiguousLength only resolves through blocks we already have, so it
// works with the peer offline. A revocation (del) that replicated into the prefix is
// honored — the snapshot read then finds nothing. The timeout is a backstop only;
// no block fetch should occur.
export async function readPeerInviteSnapshot(profileKeyHex, spaceId, inviteId) {
  let bee
  let snap
  try {
    bee = openProfileBee(b4a.from(profileKeyHex, 'hex'))
    await bee.ready()
    const contig = bee.core.contiguousLength
    if (contig < 1) return null
    snap = bee.checkout(contig)
    const read = (async () => {
      const cap = await snap.get(CAP_MEMBERSHIP_MANIFEST)
      if (!cap?.value) return null
      const entry = await snap.get('invite/' + spaceId + '/' + inviteId)
      return entry?.value || null
    })()
    return await withReadTimeout(read, interactiveReadTimeoutMs(), null)
  } catch {
    return null
  } finally {
    if (snap) await snap.close().catch(() => {})
    if (bee) await bee.close().catch(() => {})
  }
}

/** @internal */
export async function listOwnInvites(spaceId) {
  if (!profileBee) return []
  const prefix = 'invite/' + spaceId + '/'
  const limit = getMembershipCaps().maxInvitesPerMember
  const out = []
  for await (const entry of profileBee.createReadStream(prefixRange(prefix), limit ? { limit } : undefined)) {
    out.push({ inviteId: entry.key.slice(prefix.length), ...entry.value })
  }
  return out
}

// Prune our own expired links for a space; returns the count removed.
export async function sweepExpiredInvites(spaceId, now = Date.now()) {
  let removed = 0
  for (const rec of await listOwnInvites(spaceId)) {
    if (rec.expiresAt && rec.expiresAt < now) {
      await revokeInvite(spaceId, rec.inviteId)
      removed += 1
    }
  }
  return removed
}

// A member's authored RECEIPT that joinerKeyHex asked to join spaceId. Authored in our own
// (replicated) bee — the pending joiner's own bee is never opened (read gate), so the request
// rides a member's receipt. Idempotent: re-author only when our own dismissal currently
// supersedes the receipt (they were denied/withdrew and are knocking again), so a fresh ts
// overrides the tombstone; otherwise no-op to avoid append churn on every reconnect.
/**
 * @param {string} spaceId
 * @param {string} joinerKeyHex
 * @param {{ displayName?: string, avatar?: string | null, refresh?: boolean, joining?: string | null, newerThan?: number | null }} [opts]
 */
export async function markRequest(spaceId, joinerKeyHex, { displayName = UNKNOWN_DISPLAY_NAME, avatar = null, refresh = false, joining = null, newerThan = null } = {}) {
  await ensureMembershipManifestCap()
  const reqKey = 'request/' + spaceId + '/' + joinerKeyHex
  const existing = await profileBee.get(reqKey)
  // `refresh` forces a fresh ts even over a lingering receipt: a peer we observed LEAVE and is now
  // re-requesting must advance its receipt past our leave stamp, or a co-member reading this receipt
  // via replication (that never saw a direct frame) would keep suppressing the rejoin. Without it,
  // markRequest short-circuits on the stale receipt and the ts never moves.
  // A request for another joining is a new request, so it replaces the receipt as well.
  // `newerThan` is when this device applied an owner's removal of the joiner: a receipt from before
  // it belongs to an earlier joining, so it is written afresh once and then kept like any other.
  if (existing && !refresh && receiptCovers(existing.value, joining, newerThan)) {
    const denial = await profileBee.get('denied/' + spaceId + '/' + joinerKeyHex)
    if (!denial || (denial.value?.ts || 0) < (existing.value?.ts || 0)) return
    await profileBee.del('denied/' + spaceId + '/' + joinerKeyHex)
  }
  await profileBee.put(reqKey, { displayName, avatar, ts: Date.now(), ...joiningField(joining) })
}

// The joining our own receipt of this joiner's request names, or null.
export async function ownRequestJoining(spaceId, joinerKeyHex) {
  const joining = (await profileBee.get('request/' + spaceId + '/' + joinerKeyHex))?.value?.joining
  return typeof joining === 'string' ? joining : null
}

// Durable, replicated dismissal of a request (a member's deny, or a joiner withdrawal we saw).
// The fold subtracts it (LWW vs the receipt ts), so the banner clears everywhere and stays
// cleared across restart. Also drops our own receipt for tidiness.
export async function markRequestDenied(spaceId, joinerKeyHex) {
  await ensureMembershipManifestCap()
  const ts = Date.now()
  await profileBee.put('denied/' + spaceId + '/' + joinerKeyHex, { ts })
  await profileBee.del('request/' + spaceId + '/' + joinerKeyHex)
  return ts
}

// Whether our own durable dismissal of this joiner still stands: a tombstone with no newer
// receipt behind it. The durable answer, for a knock that may outrun the fold's cache.
export async function ownDenialStands(spaceId, joinerKeyHex) {
  if (!profileBee) return false
  const denial = await profileBee.get('denied/' + spaceId + '/' + joinerKeyHex)
  if (!denial) return false
  const receipt = await profileBee.get('request/' + spaceId + '/' + joinerKeyHex)
  return !receipt || (denial.value?.ts || 0) >= (receipt.value?.ts || 0)
}

// Drop our own receipt without a tombstone — used once a request is APPROVED (the approval
// record + membership already remove the joiner from the pending fold; this is housekeeping).
export async function clearRequest(spaceId, joinerKeyHex) {
  await profileBee.del('request/' + spaceId + '/' + joinerKeyHex)
}

export async function readPeerRequests(profileKeyHex, spaceId) {
  try { return await withReadTimeout(loadPeerEntries(profileKeyHex, 'request/' + spaceId + '/'), peerReadTimeoutMs(), []) }
  catch { return [] }
}

export async function readPeerDenials(profileKeyHex, spaceId) {
  try { return await withReadTimeout(loadPeerEntries(profileKeyHex, 'denied/' + spaceId + '/'), peerReadTimeoutMs(), []) }
  catch { return [] }
}

// The joiner a membership row names, or null when the name is not a person key: a peer's bee is
// untrusted input. Debug, not warn: the row stays in the peer's log and is re-read on every fold.
function joinerKeyOf(entry, prefix, profileKeyHex) {
  const joiner = entry.key.slice(prefix.length)
  if (isPersonKey(joiner)) return joiner
  log.debug('skipped a malformed joiner key in', profileKeyHex.slice(0, 8), prefix)
  return null
}

// Stream one prefix of a peer's replicated bee. Cap-gated + bounded like the other peer reads.
function loadPeerEntries(profileKeyHex, prefix) {
  return withPeerBee(profileKeyHex, async (bee) => {

    const cap = await bee.get(CAP_MEMBERSHIP_MANIFEST)
    if (!cap?.value) return []
    const limit = getMembershipCaps().maxRequestsPerMember
    const out = []
    for await (const entry of bee.createReadStream(prefixRange(prefix), limit ? { limit } : undefined)) {
      const joiner = joinerKeyOf(entry, prefix, profileKeyHex)
      if (!joiner) continue
      const v = entry.value || {}
      out.push({
        joiner,
        displayName: clampDisplayName(v.displayName || UNKNOWN_DISPLAY_NAME),
        avatar: sanitizeAvatar(v.avatar || null, getMembershipCaps().maxAvatarBytes),
        ts: v.ts || 0,
        joining: typeof v.joining === 'string' ? v.joining : null,
      })
    }
    return out
  }, { fallback: [] })
}

// One peer's full membership record for a space, the unit the OR-Set fold consumes:
// `{ active, approvals }` where active = its own `member/<S>.active` and approvals = the
// joiner keys it authored `approved/<S>/*` for. Returns null when the peer has no
// membership manifest at all (cap unset) — i.e. "unknown / not replicated yet", which the
// fold treats as absent (vs. a present record with active:false, which means "left").
// `memberSeq`/`approvalSeqs` carry the log positions the fold compares to discount a vouch
// authored after its author's own departure; both are null/empty for a peer that recorded its
// departure by deleting the key, and the fold then skips that check.
// Bounded like the other peer reads so an unreachable bee degrades to null, not a hang. `sync: false`
// answers from the blocks we already hold, without first waiting on a peer for the head.
// `cuts` names where this peer's log stops counting, as the fold settled it: the record is then read
// as the log stood there, so nothing the peer wrote, changed or deleted afterwards is in it.
// `held` measures how much of the log is at hand. With it, a record whose newest version cannot be
// read is read as the log stood at that length, on a budget of its own. Such a record may be out of
// date, so only a caller that can live with that passes it.
/**
 * @typedef {{ all?: { length: number }, owner?: { length: number } } | null} RecordCuts
 * @typedef {(core: import('./peer-bee.js').HeldCore) => number} HeldLength
 */
/**
 * @param {string} profileKeyHex @param {string} spaceId
 * @param {{ sync?: boolean, cuts?: RecordCuts, held?: HeldLength | null }} [opts]
 */
export async function readMembershipRecord(profileKeyHex, spaceId, { sync = true, cuts = null, held = null } = {}) {
  /** @param {HeldLength | null} upTo */
  const read = async (upTo) => {
    try {
      return await withReadTimeout(loadMembershipRecord(profileKeyHex, spaceId, { sync, cuts, upTo }), peerReadTimeoutMs(), null)
    } catch {
      return null
    }
  }
  const newest = await read(null)
  return newest || !held ? newest : read(held)
}

/** @param {string} profileKeyHex @param {string} spaceId @param {{ sync: boolean, cuts: RecordCuts, upTo: HeldLength | null }} opts */
function loadMembershipRecord(profileKeyHex, spaceId, { sync, cuts, upTo }) {
  return withPeerBee(profileKeyHex, async (head) => {
    const end = upTo ? upTo(head.core) : null
    if (end === 0) return null
    const views = []
    const at = (length) => {
      const view = viewAt(head, earliest(length, end))
      if (view !== head) views.push(view)
      return view
    }
    try {
      const bee = at(null)
      const cap = await bee.get(CAP_MEMBERSHIP_MANIFEST)
      if (!cap?.value) return null
      const all = cuts?.all?.length
      const own = await readOwnRecords(at(all), spaceId, profileKeyHex)
      const said = await readOwnerStatements(at(earliest(all, cuts?.owner?.length)), spaceId, profileKeyHex)
      // The fork the log is on: a cut measured on another fork says nothing about this one. The
      // capability is read uncut: it says what the peer's build does now.
      return { ...own, ...said, fork: head.core.fork, enforces: !!(await bee.get(CAP_ROLES))?.value }
    } finally {
      for (const view of views) await view.close().catch(() => {})
    }
  }, { sync })
}

function earliest(a, b) {
  if (a == null) return b
  return b == null ? a : Math.min(a, b)
}

// The bee as it stood at `length`. A copy no longer than that already shows nothing later.
function viewAt(bee, length) {
  return length == null || length >= bee.core.length ? bee : bee.checkout(Math.max(1, length))
}

async function readOwnRecords(view, spaceId, profileKeyHex) {
  const memberEntry = await view.get('member/' + spaceId)
  const prefix = 'approved/' + spaceId + '/'
  const approvals = []
  const approvalSeqs = new Map()
  const approvalJoinings = new Map()
  for (const entry of await readCapped(view, prefix)) {
    const joiner = joinerKeyOf(entry, prefix, profileKeyHex)
    if (!joiner) continue
    approvals.push(joiner)
    if (typeof entry.seq === 'number') approvalSeqs.set(joiner, entry.seq)
    if (typeof entry.value?.joining === 'string') approvalJoinings.set(joiner, entry.value.joining)
  }
  return {
    active: memberEntry ? !!memberEntry.value?.active : false,
    memberTs: memberEntry ? (memberEntry.value?.ts || 0) : 0,
    memberSeq: typeof memberEntry?.seq === 'number' ? memberEntry.seq : null,
    joining: typeof memberEntry?.value?.joining === 'string' ? memberEntry.value.joining : null,
    approvals,
    approvalSeqs,
    approvalJoinings,
  }
}

// What this peer said as an owner: `owner/<S>/<member>` gives or takes the role,
// `removed/<S>/<member>` removes, and `readmitted/<S>/<member>` lifts removals. Each keeps the position it was written at; whether its author was
// an owner there is the fold's question, not the reader's.
async function readOwnerStatements(view, spaceId, profileKeyHex) {
  const statements = async (prefix) => {
    const out = new Map()
    for (const entry of await readCapped(view, prefix)) {
      const target = joinerKeyOf(entry, prefix, profileKeyHex)
      if (target) out.set(target, { ...entry.value, seq: entry.seq })
    }
    return out
  }
  return {
    roles: await statements('owner/' + spaceId + '/'),
    removals: await statements('removed/' + spaceId + '/'),
    readmissions: await statements('readmitted/' + spaceId + '/'),
  }
}

async function readCapped(view, prefix) {
  const limit = getMembershipCaps().maxApprovalsPerMember
  const out = []
  for await (const entry of view.createReadStream(prefixRange(prefix), limit ? { limit } : undefined)) out.push(entry)
  return out
}

// Pull a joiner's OWN profile core into our store while it is still connected — the approve path is
// the one window the joiner is guaranteed reachable. Without it, a joiner that disconnects right
// after a co-member's approval leaves NO peer holding its own record, and the OR-Set fold (which
// needs the joiner's own `member/<S>.active`) can never converge it on anyone, the owner included.
// The WHOLE core, contiguous: a sparse record-read leaves gaps the owner's live follow cannot
// reconstruct from us (peers=1 yet no blocks ever land). The joiner serves its core on `socket` only
// once it has vetted the grant we sent there, so the head is waited for on that socket. Best-effort
// and bounded: never throws, never blocks approval past `timeoutMs`, and timeoutMs<=0 disables
// capture.
export async function captureJoinerMembership(joinerKeyHex, spaceId, { timeoutMs = getCaptureMemberRecordMs(), socket = null } = {}) {
  if (!(timeoutMs > 0)) return false
  const startedAt = Date.now()
  const r = await capturePeerBee(joinerKeyHex, { deadline: startedAt + timeoutMs, authorSocket: socket })
  if (r.complete) return true
  // len=0 ⇒ the joiner's profile-bee head never reached us in time (replication/announce);
  // len>0 && contig<len ⇒ the head arrived but blocks stalled (starved session / throughput), or
  // the bee grew while the sweep ran and the tail is still owed. A joiner we granted over a live
  // socket is expected to serve, so its miss is surfaced.
  const miss = `membership capture incomplete — ${joinerKeyHex.slice(0, 8)} space ${spaceId.slice(0, 8)} len=${r.length} contig=${r.contiguous} ${Date.now() - startedAt}ms`
  if (socket) log.warn(miss)
  else log.debug(miss)
  return false
}

// Publish OUR participation id for a space into our own (replicated) profile bee, under the
// `drive/<spaceId>` name. Nothing in this release reads a peer's copy: the row is for co-members on
// earlier releases, whose fold hydrates a record-derived member's id from it.
export async function markSpaceDriveKey(spaceId, driveKeyHex) {
  if (!profileBee || !driveKeyHex) return
  const cur = await profileBee.get('drive/' + spaceId)
  if (cur?.value === driveKeyHex) return
  await profileBee.put('drive/' + spaceId, driveKeyHex)
}

// Publish OUR per-space loose-catalog key so peers can read our in-place loose files. Same model as
// markSpaceDriveKey: a member derived purely from replicated records gets the key from the fold.
export async function markSpaceLooseCatalogKey(spaceId, keyHex) {
  if (!profileBee || !keyHex) return
  const cur = await profileBee.get('loosecat/' + spaceId)
  if (cur?.value === keyHex) return
  await profileBee.put('loosecat/' + spaceId, keyHex)
}

// v2 (SCK-encrypted) loose-catalog key with the epoch whose SCK decrypts it. Published in a
// distinct field so a reader knows from the FIELD that the catalog is encrypted and needs the
// SCK to read; the epoch is a sibling row, loosecatEpoch/<spaceId>, because every reader of the
// …Enc row takes a bare hex string, and a profile with no epoch row is at epoch 0. Setting the
// pair clears the plaintext loosecat/ key so we never advertise a dangling key pointing at a
// purged plaintext core (write-time invariant: exactly one of the two is set, not a convention
// readers must tolerate). Key, epoch and the clear land in one batch, so a replicating peer
// never reads a key with the epoch of another.
export async function markSpaceLooseCatalogKeyEnc(spaceId, keyHex, epoch = 0) {
  if (!profileBee || !keyHex) return
  const plaintext = await profileBee.get('loosecat/' + spaceId)
  const cur = await profileBee.get('loosecatEnc/' + spaceId)
  const curEpoch = await profileBee.get('loosecatEpoch/' + spaceId)
  if (plaintext == null && cur?.value === keyHex && curEpoch?.value === epoch) return
  const batch = profileBee.batch()
  if (plaintext != null) await batch.del('loosecat/' + spaceId)
  await batch.put('loosecatEnc/' + spaceId, keyHex)
  await batch.put('loosecatEpoch/' + spaceId, epoch)
  await batch.flush()
}

// A peer's display identity (displayName + avatar, plus per-space keys) read from their
// replicated profile bee — the same bee readMembershipRecord reads. Bounded like the other peer
// reads so an unreachable / not-yet-replicated bee degrades to null rather than hanging. Null
// when no field is present yet; the caller keeps its placeholder until a later read (driven by
// the member-view bee watcher) heals it.
/** @param {string} profileKeyHex @param {string | null} [spaceId] */
export async function readProfileRecord(profileKeyHex, spaceId = null) {
  try {
    return await withReadTimeout(loadProfileRecord(profileKeyHex, spaceId), peerReadTimeoutMs(), null)
  } catch {
    return null
  }
}

// The per-space key rows of a profile bee, as values, read together so the added row costs no
// deadline. The epoch is meaningful only beside an encrypted key; a profile written before the
// row existed reads as epoch 0.
async function readSpaceKeyRows(bee, spaceId) {
  if (!spaceId) return { looseCatalogKey: null, looseCatalogKeyEnc: null, looseCatalogEpoch: null }
  const [looseCatalogKey, looseCatalogKeyEnc, epoch] = await Promise.all(
    ['loosecat/', 'loosecatEnc/', 'loosecatEpoch/'].map(async (prefix) => (await bee.get(prefix + spaceId))?.value ?? null),
  )
  const looseCatalogEpoch = looseCatalogKeyEnc ? (isEpoch(epoch) ? epoch : 0) : null
  return { looseCatalogKey: looseCatalogKey || null, looseCatalogKeyEnc: looseCatalogKeyEnc || null, looseCatalogEpoch }
}

function loadProfileRecord(profileKeyHex, spaceId) {
  return withPeerBee(profileKeyHex, async (bee) => {
    const displayName = (await bee.get('displayName'))?.value || null
    const avatar = (await bee.get('avatar'))?.value || null
    const keys = await readSpaceKeyRows(bee, spaceId)
    if (!displayName && !avatar && !keys.looseCatalogKey && !keys.looseCatalogKeyEnc) return null
    return {
      displayName: displayName ? clampDisplayName(displayName) : null,
      avatar: sanitizeAvatar(avatar, getMembershipCaps().maxAvatarBytes),
      ...keys,
    }
  })
}
