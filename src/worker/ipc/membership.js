// @ts-check
// Membership: the five peer-frame handlers behind mirall/handshake's membership control channel,
// the durable member registry the composition root folds with, and the approve/deny surface the
// renderer drives. One module because a knock reaches us on both paths and must resolve the same
// way whichever arrives first.
//
// `ipc` and `log` are bound once by createMembership, which the entry calls before boot() — the
// registry and the frame router are boot collaborators, so they must exist before the root does.
// Binding them here rather than closing over them keeps every handler at module scope, where its
// own size is visible.

import { RESOLVE_OUTCOME, record, recordResolved } from '../../shared/audit/audit-log.js'
import { noteSpaceActivity } from '../../shared/audit/space-activity.js'
import { peerActor, selfActor, spaceRef, systemActor, targetRef } from '../../shared/audit/audit-record.js'
import { OUTCOME, TARGET_KIND } from '../../shared/contract/audit-kinds.js'
import { DENY_OUTCOME } from '../../shared/contract/deny-outcome.js'
import { CODES } from '../../shared/contract/errors.js'
import { PEER_FRAME } from '../../shared/contract/peer-frames.js'
import { isPersonKey } from '../../shared/contract/principals.js'
import { AppError, errorMessage } from '../../shared/core/errors.js'
import { getDeriveDebounceMs, getMembershipCaps } from '../../shared/core/runtime-config.js'
import { peerReadTimeoutMs } from '../../shared/core/with-timeout.js'
import { sanitizeAvatar } from '../../shared/contract/identity-limits.js'
import { reconcileAssertedRoot } from '../../shared/spaces/creator-root.js'
import { classifyInvite, UNREAD_INVITE } from '../../shared/spaces/invites.js'
import { applyLocalApproval, applyLocalDenial, applyLocalReadmission, closeMemberView, dropTombstone, isApprovedJoiner, isDeniedJoiner, isLeft, isRemoved, keepVouchOnJoining, liftedRemovalsOf, openMemberView, recomputeMemberView, removalAppliedAt, removalOf, roleStanding } from '../../shared/spaces/member-registry.js'
import { BLOCK, leaveBlock, removalBlock, roleChangeBlock } from '../../shared/spaces/membership/owner-actions.js'
import { MAX_NAMED_REMOVALS, lentRecords, namedRemovals } from '../../shared/spaces/membership/removal-notice.js'
import { gapsToCarry } from '../../shared/spaces/membership/roles.js'
import { isParticipationId } from '../../shared/spaces/participation.js'
import { ASK_PEERS, cancelVerdict, denierVerdict, denyVerdict, granterVerdict, knockSettledByRecords, knockInviteVerdict } from '../../shared/spaces/knock-policy.js'
import { approvalPath, foldHoldsMember } from '../../shared/spaces/member-view.js'
import { captureJoinerMembership, getIdentitySigner, getLocalPublicKeyHex, heldLength, requireLocalPublicKeyHex, markOwnerRole, markReadmission, markRemoval, markRequest, markRequestDenied, ownDenialStands, peerBeeCut, readMembershipRecord, readProfileRecord } from '../../shared/spaces/profile.js'
import { getSpace, getSpaceContentKey, mutateSpace, spaceEpoch } from '../../shared/spaces/space.js'
import { claimJoinRequestAudit, clearJoinRequest, firstSightOfJoinRequest, forgetJoinRequestAudit, hasApprovedVerdict, listJoinRequests, listPendingRequests, recordJoinRequest, releaseJoinRequestAudit, rememberApprovedVerdict } from '../../shared/spaces/join-requests.js'
import { clearCreatorDivergence, markCreatorDivergence, pinCreatorKey } from '../../shared/spaces/creator-pin.js'
import { keepNextEpochKey, materializeSpace, recordApproval } from '../../shared/spaces/space-lifecycle.js'
import { purgeSpace } from '../../shared/spaces/leave-records.js'
import { makeKeyedCoalescer } from '../../shared/core/coalesce.js'
import { forgetUnreferencedPeerCores } from '../../shared/storage/leftover.js'
import { MAX_ROSTER_PATH, checkControlSender, checkGrantAssertion, clampDisplayName, frameEpoch, rosterPathOf } from '../../shared/network/handshake-guard.js'
import { openSealedSck } from '../../shared/spaces/sck-seal.js'
import { heldEpoch } from '../../shared/spaces/space-keys.js'
import { broadcastProfileUpdate } from '../../shared/network/identity-frames.js'
import { disconnectPeersFromSpace, leaveSpaceTopic } from '../../shared/network/space-topics.js'
import { getAdmissionGates, resolveInvite } from '../../shared/network/handshake-apply.js'
import { dropRemovedPeer, markSpaceLeaving, unmarkSpaceLeaving } from '../../shared/network/leave-protocol.js'
import { readmitConnectedMembers } from '../../shared/network/deferred-admission.js'
import { channelForPeer, getBoundSignerKey, getConnectedMemberMeta } from '../../shared/network/swarm-registries.js'
import { broadcastMembershipCancel, sendMembershipDeny, sendMembershipGrant, sendMembershipRemoved } from '../../shared/network/membership-frames.js'
import { topicField } from '../../shared/network/topic-refs.js'
import { attachPeerCore, closeIfUnadmitted, lendPeerCores, replicateOn } from '../../shared/network/replication-gate.js'
import { peerActorIn, spaceRefOf } from '../audit-refs.js'
import { applyOwnRemoval } from './space-removed.js'
import { createShareDiscovery } from '../../shared/shares/share-discovery.js'
import b4a from 'b4a'
import { assertProfileWritable, profileWritesPaused } from '../../shared/core/restore-guard.js'
import { tipHint, TIP_HINT } from '../../shared/tips/tip-hints.js'
import { isVerifiedMemberOf, rosterOf, verifiedMembersOf } from '../../shared/spaces/membership/read.js'
/** @import { WorkerIpc } from '../../shared/core/ipc.js' */
/** @import { Logger } from '../../shared/core/logger.js' */
/** @import { StoredSpace } from '../../shared/spaces/space.js' */
/** @import { JsonValue } from '../../shared/contract/request-args.js' */
/** @import { ApproveMemberResult, JoinRequest } from '../../shared/contract/responses.js' */

// A frame is the sender's claim: the intake proves only that it is an object with a string type,
// so every other field is narrowed where it is read.
/** @typedef {{ type: string, [field: string]: JsonValue }} PeerFrame */
/** @typedef {{ socket: object, peerInfo: object, reply: (payload: object) => void, spaceId: string | null }} PeerFrameContext */

/** @type {WorkerIpc} */
let ipc
/** @type {Logger} */
let log
/** @type {(spaceId: string) => void} */
let dropSpaceDownloadRoot

// One poke per followed member per share-record append — K raw frames while K records
// replicate, each driving a 3-IPC useShares refresh incl. per-member network head-pulls.
// Coalesce per space at the source; files-updated is additionally coalesced downstream
// into event:reconcile by the hint bus.
const sharesPoke = makeKeyedCoalescer((/** @type {string} */ spaceId) => {
  ipc.emit('event:shares-updated', { spaceId })
  ipc.emit('event:files-updated', { spaceId })
}, { intervalMs: 250 })

// A followed member added or removed a shared folder, which does not move the member set: poke the
// share and file lists so a member we never handshaked still has its share surface.
const shareDiscovery = createShareDiscovery({ onChange: (spaceId) => sharesPoke.poke(spaceId) })

// Durable (Tier-1) membership: derive each space's member set from replicated records and
// write it into space.members. Swarm metadata + the IPC emitter are injected so the registry
// needs no swarm import. (Runs alongside the handshake/gossip path under a conservative
// contract: it only ever agrees-or-adds, and removes a member only once the replicated
// evidence and the live connection state agree — a live handshake always outranks stale
// records.)
const memberRegistry = {
  metaFor: (/** @type {string} */ spaceId, /** @type {string} */ key) => getConnectedMemberMeta(spaceId, key),
  isConnected: (/** @type {string} */ spaceId, /** @type {string} */ key) => !!getConnectedMemberMeta(spaceId, key),
  profileFor: (/** @type {string} */ spaceId, /** @type {string} */ key) => readProfileRecord(key, spaceId),
  readmitConnected: (/** @type {string} */ spaceId, /** @type {readonly string[]} */ keys) => readmitConnectedMembers(spaceId, keys),
  // A change in the derived member set changes whose files + shares we surface (both lists
  // read peer content keyed on space.members), so refresh all three renderer views — not
  // just the member list. On a removal these events are the only signal that drops the gone
  // member's content from the file/share views.
  emitMembersUpdated: (/** @type {string} */ spaceId) => {
    ipc.emit('event:members-updated', { spaceId })
    ipc.emit('event:shares-updated', { spaceId })
    ipc.emit('event:files-updated', { spaceId })
  },
  emitRolesUpdated: (/** @type {string} */ spaceId) => ipc.emit('event:members-updated', { spaceId }),
  rolesSettled: (/** @type {string} */ spaceId, /** @type {any} */ roles) => {
    void keepStandIns(spaceId, roles)
    void withdrawLapsedGrants(spaceId, roles)
  },
  memberRemoved: onMemberRemoved,
  roleChanged: onRoleChanged,
  selfRemoved: (/** @type {string} */ spaceId, /** @type {import('./space-removed.js').OwnRemoval} */ removal) => { void applyOwnRemoval(spaceId, removal) },
  emitJoinRequest: (/** @type {string} */ spaceId, /** @type {JoinRequest} */ req) => {
    ipc.emit('event:member-join-request', { spaceId, ...req })
    auditJoinRequest(spaceId, req.publicKey, req.displayName)
  },
  emitJoinRequestsUpdated: (/** @type {string} */ spaceId) => ipc.emit('event:join-requests-updated', { spaceId }),
  memberFollowed: (/** @type {string} */ spaceId, /** @type {string} */ key) => shareDiscovery.follow(spaceId, key),
  memberViewClosed: (/** @type {string} */ spaceId) => shareDiscovery.closeSpace(spaceId),
}

/** @type {Readonly<Record<string, (msg: PeerFrame, ctx: Partial<PeerFrameContext>) => Promise<void>>>} */
const MEMBERSHIP_HANDLERS = Object.freeze({
  [PEER_FRAME.MEMBERSHIP_REQUEST]: (msg, ctx) => onJoinRequest(msg, ctx),
  [PEER_FRAME.MEMBERSHIP_GRANT]: (msg, ctx) => onGrant(msg, ctx),
  [PEER_FRAME.MEMBERSHIP_DENY]: (msg, ctx) => onDeny(msg, ctx),
  [PEER_FRAME.MEMBERSHIP_CANCEL]: (msg, ctx) => onCancel(msg, ctx),
  [PEER_FRAME.MEMBERSHIP_REMOVED]: (msg, ctx) => onRemovedNotice(msg, ctx),
})

/** @param {PeerFrame} msg @param {Partial<PeerFrameContext>} [ctx] */
async function handleMembershipControl(msg, ctx) {
  try {
    return await MEMBERSHIP_HANDLERS[msg.type]?.(msg, ctx ?? {})
  } catch (err) {
    log.warn('membership control failed:', msg?.type, '-', errorMessage(err))
  }
}

/** @param {PeerFrame} msg @param {Partial<PeerFrameContext>} [ctx] */
async function onJoinRequest(msg, ctx = {}) {
  const { profileKey } = msg
  // The wire admits either case when the identity binding is off; the key is recorded, approved
  // and denied only in its canonical spelling.
  if (typeof profileKey !== 'string' || !isPersonKey(profileKey)) return
  const { spaceId } = ctx
  if (!spaceId) return
  const space = await getSpace(spaceId)
  if (!space) return
  // Capture the leave-tombstone (the kept "this peer left" marker) BEFORE clearing it: a peer
  // mid-leave can still be transiently in space.members (handleLeaveFrame's removeMember hasn't
  // committed), so a peer we've observed leaving must go through fresh approval, never the
  // reconnect re-grant shortcut. It reads a different record than the approval below, so the two
  // are free to be read together.
  const hadLeft = isLeft(spaceId, profileKey)
  // Read like the key: a peer's frame is untrusted, and an older build names no joining.
  const joining = isParticipationId(msg.joining) ? msg.joining : null
  const removed = isRemoved(spaceId, profileKey)
  const settled = knockSettledByRecords({
    selfPending: space.status === 'pending',
    isMember: isVerifiedMemberOf(space, profileKey),
    hadLeft,
    isApproved: isApprovedJoiner(spaceId, profileKey),
    isRemoved: removed,
  })
  if (settled === 'ignore') return
  // A fresh request means they want back in — lift any leave-tombstone (in-memory + durable) so the
  // gate and the fold treat them as a normal (re)joiner again.
  await dropTombstone(spaceId, profileKey)
  const grant = () => {
    // Honor the same pause resolveJoinRequest enforces: while the creator-root conflict is
    // unresolved, hand out no content key. Harmless for a reconnecting member (it already holds
    // the SCK); load-bearing for the approved-but-keyless branch below, whose grant would be the
    // joiner's FIRST SCK delivery under the disputed trust anchor.
    if (space.creatorDivergence) { log.warn('re-grant blocked — creator root divergence unresolved:', spaceId); return }
    const sck = getSpaceContentKey(spaceId, space)
    if (sck) sendMembershipGrant(profileKey, spaceId, b4a.toString(sck, 'hex'), space.creatorKey, boundSignerPk(profileKey), { epoch: spaceEpoch(space), lifted: liftedRemovalsOf(spaceId, profileKey) })
  }
  if (settled === 'regrant') {
    await keepVouchOnJoining(spaceId, profileKey, joining)
    return grant()
  }

  const verdict = await knockVerdict(space, msg, profileKey, { hadLeft, removed })
  if (verdict === 'defer') return
  if (verdict === 'deny-expired' || verdict === 'deny-replay') {
    await sendVettableDeny(space, profileKey)
    return
  }
  // Approving writes the profile, so a held one records the knock and answers it after the release.
  if (verdict === 'auto-approve' && !profileWritesPaused()) {
    await resolveJoinRequest(space, profileKey, 'approve', joining)
    return
  }
  // A removed peer may not know it was removed: refused everywhere, it reads the removal nowhere.
  if (removed) sendMembershipRemoved(profileKey, spaceId, removalOf(spaceId, profileKey))
  await recordKnock(spaceId, profileKey, msg, { hadLeft, joining, shown: verdict !== 'carry' })
}

// Resolving the invite is deferred past the settled verdicts on purpose: resolveInvite REVOKES
// an expired link, so reading one for a peer we are about to re-grant retires a link nobody used.
/** @param {StoredSpace} space @param {PeerFrame} msg @param {string} profileKey @param {{ hadLeft: boolean, removed: boolean }} facts */
async function knockVerdict(space, msg, profileKey, { hadLeft, removed }) {
  const { spaceId } = space
  let inviteRec = null
  let inviteVerdict = null
  if (msg.inviteId) {
    inviteRec = await resolveInvite(space, msg.inviteId)
    inviteVerdict = classifyInvite(inviteRec)
  }
  return knockInviteVerdict({
    inviteVerdict,
    hasInviteRecord: !!inviteRec && inviteRec !== UNREAD_INVITE,
    hadLeft,
    isDenied: isDeniedJoiner(spaceId, profileKey) || await ownDenialStands(spaceId, profileKey),
    isRemoved: removed,
    selfIsOwner: !!roleStanding(spaceId)?.owners.has(requireLocalPublicKeyHex()),
  })
}

// `shown` is false for a removed peer's request on a device that is not an owner's: the request is
// an owner's to answer, so everyone else keeps the receipt, for an owner who is offline now to
// hear of it, and shows nothing.
/** @param {string} spaceId @param {string} profileKey @param {PeerFrame} msg @param {{ hadLeft: boolean, joining: string | null, shown: boolean }} how */
async function recordKnock(spaceId, profileKey, msg, { hadLeft, joining, shown }) {
  const displayName = clampDisplayName(msg.displayName)
  // The frame budget already bounded the SIZE of what arrived; what it cannot check is the shape.
  // Every other avatar ingress sanitizes, and this one writes durably into the replicated profile
  // bee, so a peer-supplied `javascript:` or `data:text/html` value would replicate to co-members
  // and reach the renderer. Bounded by the storage cap, not the frame budget: an arrived frame is
  // by definition already under the frame cap.
  const avatar = sanitizeAvatar(msg.avatar, getMembershipCaps().maxAvatarBytes)
  const changed = shown && recordJoinRequest(spaceId, profileKey, displayName, avatar, null, joining)
  // The durable receipt runs on EVERY knock — markRequest short-circuits on an existing one,
  // so a re-announced (heartbeat) request is nearly free while a first write that failed
  // self-heals. A departed peer (hadLeft) that re-requests must write a FRESH receipt ts, so
  // co-members reading it via replication surface the rejoin instead of suppressing it
  // against our leave stamp. Only the renderer emit is deduped: an unchanged heartbeat
  // keeps the banner quiet, and this sits strictly AFTER the replay branches above, so a
  // re-knock still replays a lost grant/deny.
  // A held profile cannot take the receipt; the knock repeats on a heartbeat and the first one after the
  // restore is confirmed writes it.
  if (!profileWritesPaused()) await markRequest(spaceId, profileKey, { displayName, avatar, refresh: hadLeft, joining, newerThan: removalAppliedAt(spaceId, profileKey) })
  if (!shown) return
  if (changed || hadLeft) ipc.emit('event:member-join-request', { spaceId, publicKey: profileKey, displayName, avatar })
  // Every knock, not only a changed one: the audit dedupes itself, and a row the log did not take is
  // retried by the next heartbeat knock.
  auditJoinRequest(spaceId, profileKey, displayName)
}

// A knock reaches us two ways — the live membership:request frame, and the replicated fold when a
// co-member heard it first — and either can arrive first. Both record through here so the row
// appears regardless of path, and appears once. The claim is taken before the read so concurrent
// knocks record once, and given back only for a lost row, which the next knock then retries.
/** @param {string} spaceId @param {string} publicKey @param {string | null} displayName */
function auditJoinRequest(spaceId, publicKey, displayName) {
  if (firstSightOfJoinRequest(spaceId, publicKey)) noteSpaceActivity(spaceId)
  const claim = claimJoinRequestAudit(spaceId, publicKey)
  if (!claim) return
  recordResolved('membership.requested', async () => {
    const space = await getSpace(spaceId)
    return {
      actor: peerActor(publicKey, displayName || null),
      space: spaceRef(spaceId, space?.name ?? null),
      target: targetRef(TARGET_KIND.MEMBER, publicKey, displayName || null),
    }
  }, { context: { space: spaceId.slice(0, 12) }, spaceId: null }).then((outcome) => {
    if (outcome === RESOLVE_OUTCOME.LOST) releaseJoinRequestAudit(claim)
  })
}

// The bound ed25519 signer key of a currently-connected peer, as a buffer, to seal its SCK grant.
// A grant only reaches a connected peer, so this is the single reliable source (boundSignerKeys is
// populated from every verified identity frame); no need to thread it through the request record.
/** @param {string} profileKeyHex */
function boundSignerPk(profileKeyHex) {
  const hex = getBoundSignerKey(profileKeyHex)
  return hex ? b4a.from(hex, 'hex') : null
}

// Reconcile the granter's authenticated root assertion against our pin. noop with an
// assertion = an authenticated granter re-confirmed the pinned root, so a flagged divergence
// is no longer live (noop without one clears nothing); refuse = a confirmed conflict, the
// grant must stop. Returns { blocked, decision }.
/** @param {string} spaceId @param {StoredSpace} space @param {string | null} asserted */
async function reconcileGrantCreator(spaceId, space, asserted) {
  const pinnedIsAuthenticated = !!space.creatorKey && !space.creatorUnverified
  const decision = reconcileAssertedRoot({ pinned: space.creatorKey || null, pinnedIsAuthenticated, asserted })
  if (decision === 'noop' && asserted && space.creatorDivergence) {
    await clearCreatorDivergence(spaceId)
    ipc.emit('event:membership-creator-divergence', { spaceId })
  }
  if (decision === 'refuse') {
    record('security.creator_divergence', {
      actor: systemActor(),
      space: spaceRefOf(space),
      target: targetRef(TARGET_KIND.SPACE, spaceId, space?.name ?? null),
      subject: { pinned: space.creatorKey ?? null, asserted: asserted ?? null },
      outcome: OUTCOME.DENIED,
    })
    log.warn('membership:grant creator divergence — confirmed', space.creatorKey?.slice(0, 12) + '...', 'vs granter', asserted?.slice(0, 12) + '...')
    await markCreatorDivergence(spaceId)
    ipc.emit('event:membership-creator-divergence', { spaceId })
    return { blocked: true, decision }
  }
  return { blocked: false, decision }
}

/** @param {PeerFrame} msg @param {Partial<PeerFrameContext>} [ctx] */
async function onGrant(msg, ctx = {}) {
  const { spaceId } = ctx
  if (!spaceId) return
  const space = await getSpace(spaceId)
  if (!space) return
  if (space.status !== 'pending') return onNextEpochKey(msg, ctx, space)

  // Authenticate the member-set root assertion before trusting it. The granter is, by the read
  // gate, an authorized member; verifying its identity binding (the signature tying its profile
  // key to this socket's Noise key) proves it really is the peer it claims to be. We pin
  // creatorKey from THIS authenticated assertion, not from the bearer invite.
  const verdict = checkGrantAssertion(ctx.peerInfo, msg)
  if (!verdict.ok) {
    log.warn('rejected membership:grant —', verdict.reason)
    return
  }
  // The epoch the sealed key belongs to; a granter that predates the field sends none (epoch 0).
  // Checked before the root reconcile, which records and persists what it decides.
  const epoch = frameEpoch(msg.epoch)
  if (epoch === null) {
    log.warn('rejected membership:grant — malformed epoch')
    return
  }
  // Checked before the root reconcile, so a refused granter neither adopts nor refuses a root.
  if (!(await granterRecognized(ctx.socket, spaceId, space, verdict.granterKey))) {
    log.warn('rejected membership:grant — granter is not the inviter, the creator or a member:', verdict.granterKey?.slice(0, 12))
    return
  }
  const { blocked, decision } = await reconcileGrantCreator(spaceId, space, verdict.creator)
  if (blocked) return

  const sckBuf = grantedKey(msg)
  if (!sckBuf) return

  await materializeSpace(spaceId, sckBuf, { epoch })
  // Kept before the member view opens: a member that has not read our readmission yet will still
  // tell us we are removed, and so will our own records until the readmission arrives.
  const lifted = namedRemovals(msg.lifted)
  if (lifted.length) await mutateSpace(spaceId, (s) => ({ ...s, readmittedOver: lifted }))
  if (ctx.socket) replicateOn(ctx.socket)
  if (verdict.creator && (decision === 'adopt' || decision === 'confirm')) await pinCreatorKey(spaceId, verdict.creator)
  await broadcastProfileUpdate()
  await openMemberView(spaceId)
  // verdict.granterKey, not msg.profileKey: the grant frame (swarm.js sendMembershipGrant)
  // carries `granterKey` and no profileKey at all.
  //
  // How strong that attribution is depends on the same flag `asserted` above is gated on:
  // checkGrantAssertion verifies granterKey against the socket's identity binding when enforcement
  // is on (the default), and returns it unverified when it is switched off. It is recorded either
  // way, so the kind's tier B describes the enforced case.
  await recordGrantReceived(spaceId, verdict.granterKey)
  ipc.emit('event:membership-granted', { spaceId })
}

// The SCK arrives sealed to our bound signer key; a plaintext sck field is refused as a
// downgrade. A sealed 32-byte SCK is exactly 80 bytes (32 + crypto_box_SEALBYTES) = 160 hex
// chars; bound the length so a peer can't trigger a large allocation with a multi-megabyte
// sckSealed.
/** @param {PeerFrame} msg */
function grantedKey(msg) {
  const signer = getIdentitySigner()
  if (typeof msg.sckSealed !== 'string' || !/^[0-9a-f]{160}$/i.test(msg.sckSealed) || !signer) return null
  const sckBuf = openSealedSck(b4a.from(msg.sckSealed, 'hex'), signer)
  return sckBuf?.length === 32 ? sckBuf : null
}

// A grant to someone who is already a member hands over the key of a later epoch. Only an owner's
// counts: whoever sets the key decides who can read on, which is what a removal is for, so a
// plain member must not be able to put a key of their own in its place. The epoch has to be past
// every one held, so a key in hand is never replaced. The key is kept; the member's own epoch and
// cores are untouched.
/** @param {PeerFrame} msg @param {Partial<PeerFrameContext>} ctx @param {StoredSpace} space */
async function onNextEpochKey(msg, ctx, space) {
  const spaceId = /** @type {string} */ (ctx.spaceId)
  const verdict = checkGrantAssertion(ctx.peerInfo, msg)
  if (!verdict.ok) {
    log.warn('rejected membership:grant —', verdict.reason)
    return
  }
  const epoch = frameEpoch(msg.epoch)
  if (epoch === null || epoch <= Math.max(spaceEpoch(space), heldEpoch(spaceId) ?? 0)) return
  if (!roleStanding(spaceId)?.owners.has(verdict.granterKey)) {
    log.warn('rejected membership:grant — a key for a later epoch from someone who is not an owner:', verdict.granterKey.slice(0, 12))
    return
  }
  const sckBuf = grantedKey(msg)
  if (!sckBuf) return
  await keepNextEpochKey(spaceId, sckBuf, epoch)
  log.info('holding the key of epoch', epoch, 'for space', spaceId.slice(0, 12))
  ipc.emit('event:files-updated', { spaceId })
}

/** @param {object | undefined} socket @param {string} spaceId @param {StoredSpace} space @param {string | null} granterKey */
async function granterRecognized(socket, spaceId, space, granterKey) {
  const creatorKey = space.creatorKey ?? null
  const verdict = granterVerdict({ granterKey, inviteOwner: space.inviteOwner ?? null, creatorKey })
  return deciderHeld(socket, spaceId, creatorKey, granterKey, verdict, { readable: null, lentSuffices: false })
}

// A decider verdict settled: 'check-fold' asks the fold rooted at the creator, anything but
// 'reject' is accepted as it stands.
/**
 * @param {object | undefined} socket @param {string} spaceId @param {string | null} creatorKey @param {string | null} key
 * @param {'accept' | 'check-fold' | 'reject'} verdict @param {FoldReadScope} opts
 */
async function deciderHeld(socket, spaceId, creatorKey, key, verdict, opts) {
  if (verdict !== 'check-fold') return verdict !== 'reject'
  return !!key && !!creatorKey && await foldHoldsOver(socket, { spaceId, creatorKey, key }, opts)
}

// The fold check walks this space's roster from the creator to the decider (a granter or a
// denier), and a pending joiner may hold none of those records: the decider does. So each core the
// walk reads is attached to the decider's socket alone, which replicates nothing else until a grant
// is applied. What the socket can read from us is limited to those same roster cores, and never our
// own: that would serve our profile bee to whoever sent the frame before either side admitted the
// other. A denier serves only the approval chain it names, so the walk reads nothing outside
// `readable`. Closing a walk's session leaves its core paired on the socket, so the walk is a loan
// that ends by closing a refused sender's socket unless it was admitted meanwhile.
// The decider may know of a newer version of a record than it holds, with its author offline. With
// `lentSuffices` such a record counts as far as the decider holds it. That is for a deny alone: at
// worst it drops a request that can be made again, while a grant hands over a key and is vetted only
// against the newest version.
/**
 * @typedef {{ readable: Set<string> | null, lentSuffices: boolean }} FoldReadScope
 */
/**
 * @param {object | undefined} socket @param {{ spaceId: string, creatorKey: string, key: string }} member
 * @param {FoldReadScope} opts
 */
async function foldHoldsOver(socket, { spaceId, creatorKey, key }, { readable, lentSuffices }) {
  /** @type {{ close: () => Promise<void> }[]} */
  const attached = []
  const self = getLocalPublicKeyHex()
  const held = lentSuffices ? (/** @type {import('../../shared/spaces/peer-bee.js').HeldCore} */ core) => heldLength(core, socket) : null
  /** @param {string} rosterKey @param {object | null} cuts */
  const readOver = async (rosterKey, cuts) => {
    if (readable && !readable.has(rosterKey)) return null
    const core = socket && rosterKey !== self ? await attachPeerCore(socket, rosterKey) : null
    if (core) attached.push(core)
    return readMembershipRecord(rosterKey, spaceId, { cuts, held })
  }
  let recognized = false
  try {
    recognized = await foldHoldsMember({ spaceId, creatorKey, key, readRecord: readOver })
    return recognized
  } finally {
    for (const core of attached) {
      try { await core.close() } catch (err) { log.debug('roster core session close failed:', errorMessage(err)) }
    }
    if (socket && attached.length && !recognized) closeIfUnadmitted(socket)
  }
}

// A pending joiner withdrew their request (an ephemeral Tier-3 lifecycle signal) — drop our banner. Only the
// members actually showing it author a durable tombstone (the cancel is broadcast to every
// socket; don't pollute uninvolved members' bees) so the withdrawal converges + survives restart.
/** @param {PeerFrame} msg @param {Partial<PeerFrameContext>} [ctx] */
async function onCancel(msg, ctx = {}) {
  const { spaceId, socket } = ctx
  if (!spaceId || typeof msg.joinerKey !== 'string') return
  if (!(await cancelSenderAccepted(spaceId, msg.joinerKey, msg, ctx.peerInfo))) return
  const showing = listJoinRequests(spaceId).some((r) => r.publicKey === msg.joinerKey)
  const had = clearJoinRequest(spaceId, msg.joinerKey)
  if (showing) await markRequestDenied(spaceId, msg.joinerKey)
  // Ack so the joiner stops replaying. applied:true whenever the withdrawal is DURABLY applied here
  // (we just wrote the tombstone, or already hold one from a prior replay) — re-attesting on every
  // replay so a single lost ack can't leave the joiner replaying forever. isDeniedJoiner reflects
  // the tombstone that replicates the withdrawal to co-members.
  const applied = showing || isDeniedJoiner(spaceId, msg.joinerKey)
  if (socket) ctx.reply?.({ type: PEER_FRAME.MEMBERSHIP_CANCEL_ACK, ...topicField(socket, spaceId), joinerKey: msg.joinerKey, applied })
  if (had || showing) ipc.emit('event:join-requests-updated', { spaceId })
}

/** @param {string} spaceId @param {string} joinerKey @param {PeerFrame} msg @param {object | undefined} peerInfo */
async function cancelSenderAccepted(spaceId, joinerKey, msg, peerInfo) {
  const sender = checkControlSender(peerInfo, msg)
  if (!sender.ok) {
    log.debug('dropped membership:cancel —', sender.reason)
    return false
  }
  const { senderKey } = sender
  const senderIsMember = senderKey !== joinerKey && isVerifiedMemberOf(await getSpace(spaceId), senderKey)
  const verdict = cancelVerdict({ senderKey, joinerKey, senderIsMember })
  // debug, not warn: a member's banner-clearing cancel reaches every socket holding the topic,
  // pending joiners that cannot place that member included.
  if (verdict === 'reject') log.debug('dropped membership:cancel — sender is neither the joiner nor a member:', spaceId)
  return verdict !== 'reject'
}

// The request was rejected — the joiner never became a member, so drop the pending space entirely
// instead of leaving it stranded in the list.
/** @param {PeerFrame} msg @param {Partial<PeerFrameContext>} [ctx] */
async function onDeny(msg, ctx = {}) {
  const { spaceId } = ctx
  if (!spaceId) return
  const space = await getSpace(spaceId)
  if (space?.status !== 'pending') return
  if (!(await denierRecognized(ctx.socket, ctx.peerInfo, space, msg))) return
  // The fold read can outlast a grant that lands meanwhile, and a granted space is not ours to purge.
  if ((await getSpace(spaceId))?.status !== 'pending') return
  await discardPendingSpace(spaceId, 'join-denied')
  ipc.emit('event:membership-denied', { spaceId })
}

/** @param {object | undefined} socket @param {object | undefined} peerInfo @param {StoredSpace} space @param {PeerFrame} msg */
async function denierRecognized(socket, peerInfo, space, msg) {
  const sender = checkControlSender(peerInfo, msg)
  if (!sender.ok) {
    log.warn('rejected membership:deny —', sender.reason)
    return false
  }
  const { spaceId } = space
  const denierKey = sender.senderKey
  const creatorKey = space.creatorKey ?? null
  const verdict = denierVerdict({ denierKey, inviteOwner: space.inviteOwner ?? null, creatorKey })
  const readable = new Set(rosterPathOf(msg, { creatorKey, denierKey }) ?? [])
  const accepted = await deciderHeld(socket, spaceId, creatorKey, denierKey, verdict, { readable, lentSuffices: true })
  if (!accepted) log.warn('rejected membership:deny — sender is not the inviter, the creator or a member:', denierKey.slice(0, 12))
  return accepted
}

// Single chokepoint for a member resolving a pending join request (an ephemeral Tier-3
// request becoming durable Tier-1 membership). On
// approve it authors the approval record (recordApproval) and hands the joiner the SCK
// grant directly; co-members converge on the new member by replicating that record (the
// fold re-derives) — no approval gossip. On deny it signals the joiner and tells
// co-members to drop the banner. Routing all decision sites (manual approve, auto-admit,
// deny) through here means none can omit a step. outcome: 'approve' | 'deny'.
/**
 * @overload
 * @param {StoredSpace} space
 * @param {string} joinerKey
 * @param {'approve'} outcome
 * @param {string | null} [heard]
 * @returns {Promise<ApproveMemberResult>}
 */
/**
 * @overload
 * @param {StoredSpace} space
 * @param {string} joinerKey
 * @param {'deny'} outcome
 * @returns {Promise<void>}
 */
/**
 * @param {StoredSpace} space
 * @param {string} joinerKey
 * @param {'approve' | 'deny'} outcome
 * @param {string | null} [heard] the joining the request in hand names, when the caller holds it
 * @returns {Promise<ApproveMemberResult | void>}
 */
async function resolveJoinRequest(space, joinerKey, outcome, heard = undefined) {
  // The knock is settled; forget it so a genuine later re-knock (e.g. after a denial) records
  // again rather than being swallowed by the first one's dedupe.
  forgetJoinRequestAudit(space.spaceId, joinerKey)
  const spaceId = space.spaceId
  if (outcome === 'approve') {
    // A confirmed creator-root conflict disputes the roster's trust anchor — handing out the
    // SCK now would admit members under an unresolved identity split. This check is what makes
    // the divergence banner's "approvals are paused" claim true.
    if (space.creatorDivergence) {
      log.warn('approval blocked — creator root divergence unresolved:', spaceId)
      throw new AppError(CODES.CREATOR_DIVERGENCE_UNRESOLVED, 'approvals are paused while the creator root conflict is unresolved')
    }
    const sck = getSpaceContentKey(spaceId, space)
    if (!sck) return false
    const lifted = isRemoved(spaceId, joinerKey) ? await readmit(spaceId, joinerKey) : liftedRemovalsOf(spaceId, joinerKey)
    await recordApproval(spaceId, joinerKey, heard)
    applyLocalApproval(spaceId, joinerKey)
    // The read-model is already correct here (member approved, request cleared), so clear the
    // approver's banner now instead of gating it on the grant/capture below — matches the deny path.
    ipc.emit('event:join-requests-updated', { spaceId })
    // Grant FIRST so the joiner flips to approved promptly — delaying it widens a race where a
    // co-member's (no-op) deny reaches a still-pending joiner and makes it discard the space.
    let delivered = false
    if (space.topic) {
      // The grant is sealed to the joiner's bound signer key, read from its live connection
      // (the joiner must be connected to be granted). Surface a failure loudly rather than leaving
      // the joiner silently stuck on "waiting for approval".
      const signerPk = boundSignerPk(joinerKey)
      delivered = sendMembershipGrant(joinerKey, spaceId, b4a.toString(sck, 'hex'), space.creatorKey, signerPk, { epoch: spaceEpoch(space), lifted })
      if (!delivered) log.warn('approval grant not delivered —', joinerKey.slice(0, 8), '— signer key', signerPk ? 'present' : 'missing')
    }
    // THEN durably capture the joiner's OWN profile core while it is still connected (it stays
    // connected through this awaited handler). Without this, a joiner that disconnects right after
    // approval leaves NO peer holding its record, so the OR-Set fold can never converge it on
    // anyone — the owner included. We serve it onward via our member-view follow. The joiner serves
    // it on the socket the grant went out on, once it has vetted the grant, so without a delivered
    // grant there is nobody to wait for. Best-effort and time-bounded so slow replication can't stall
    // the approval; a miss is converged by the fold later.
    const socket = delivered ? channelForPeer(joinerKey)?.socket ?? null : null
    await captureJoinerMembership(joinerKey, spaceId, { socket })
    return { granted: true, delivered }
  }
  clearJoinRequest(spaceId, joinerKey)
  const deniedTs = await markRequestDenied(spaceId, joinerKey)   // durable, replicated dismissal (+ drops our receipt)
  applyLocalDenial(spaceId, joinerKey, deniedTs)
  if (space.topic) broadcastMembershipCancel(spaceId, joinerKey)   // co-members drop the banner
  ipc.emit('event:join-requests-updated', { spaceId })
  if (space.topic) await sendVettableDeny(space, joinerKey)
}

// Letting a removed member back in is an owner's statement: it names every removal that stands and
// where the member's log stood as this device knows it. What they wrote before that while they were
// out stays uncounted. Written before the approval, so the vouch counts from its first fold.
/** @param {string} spaceId @param {string} memberKey */
async function readmit(spaceId, memberKey) {
  const standing = settledRoles(spaceId)
  if (!standing.owners.has(requireLocalPublicKeyHex())) refuseIfBlocked({ block: BLOCK.NOT_OWNER })
  const fresh = (standing.removals.get(memberKey)?.standing ?? []).flatMap(({ by, seq, cut }) => (typeof seq === 'number' ? [{ by, seq, cut }] : [])).slice(0, MAX_NAMED_REMOVALS)
  const lifts = namedRemovals((await markReadmission(spaceId, memberKey, { lifts: fresh, resume: await peerBeeCut(memberKey) })).map(({ by, seq }) => ({ by, seq })))
  applyLocalReadmission(spaceId, memberKey, lifts)
  return lifts
}

// A joiner vets a deny from anyone but its inviter or the creator against the roster, which it can
// read only from us: lend it the approval chain from the creator to us, and name the chain in the
// frame. A record we know a newer version of than we hold is read as far as we hold it. A replayed deny lends it too; only the denied key's own knock triggers one. The loan outlasts twice the joiner's serial read of that chain, since closing the socket
// ends it and a check cut short refuses the deny.
/** @param {StoredSpace} space @param {string} joinerKey */
async function sendVettableDeny(space, joinerKey) {
  const socket = channelForPeer(joinerKey)?.socket
  const self = getLocalPublicKeyHex()
  const creatorKey = space.creatorKey
  const rosterPath = socket && self && creatorKey && self !== creatorKey
    ? await approvalPath({ creatorKey, key: self, maxLength: MAX_ROSTER_PATH, readRecord: (k) => readMembershipRecord(k, space.spaceId, { sync: false, held: heldLength }) })
    : null
  if (socket && rosterPath) await lendPeerCores(socket, rosterPath, 2 * (rosterPath.length + 1) * peerReadTimeoutMs())
  sendMembershipDeny(joinerKey, space.spaceId, rosterPath)
}

/** @param {StoredSpace} space @param {string} joinerKey */
function denyFacts(space, joinerKey) {
  const spaceId = space.spaceId
  return {
    isMember: isVerifiedMemberOf(space, joinerKey),
    hadLeft: isLeft(spaceId, joinerKey),
    isApproved: isApprovedJoiner(spaceId, joinerKey),
    recentlyApproved: hasApprovedVerdict(spaceId, joinerKey),
    hasOpenRequest: listJoinRequests(spaceId).some((r) => r.publicKey === joinerKey),
  }
}

// Held until a fold that started after the approval landed has published: its debounce plus one
// fold's worth of peer reads.
const approvedVerdictTtlMs = () => getDeriveDebounceMs() + peerReadTimeoutMs()

/** @param {StoredSpace} space @param {string} joinerKey */
async function decideDeny(space, joinerKey) {
  const spaceId = space.spaceId
  // A removed peer's request is shown to owners only, and so is answered by one.
  if (isRemoved(spaceId, joinerKey) && !roleStanding(spaceId)?.owners.has(requireLocalPublicKeyHex())) refuseIfBlocked({ block: BLOCK.NOT_OWNER })
  let current = space
  let verdict = denyVerdict(denyFacts(current, joinerKey))
  if (verdict === ASK_PEERS) {
    const vouched = await getAdmissionGates().isApprovedByPeers(current, joinerKey)
    current = await joinedSpace(spaceId)
    verdict = denyVerdict({ ...denyFacts(current, joinerKey), vouched })
    if (verdict === DENY_OUTCOME.ALREADY_APPROVED) rememberApprovedVerdict(spaceId, joinerKey, approvedVerdictTtlMs())
  }
  if (verdict === DENY_OUTCOME.DENIED) {
    await resolveJoinRequest(current, joinerKey, 'deny')
    return verdict
  }
  // A deny settles the knock whichever way it decided, so the audit claim goes back with it — a
  // later genuine re-knock has its own row to record. Both no-op outcomes emit: the renderer that
  // asked is showing a row that may already be stale.
  forgetJoinRequestAudit(spaceId, joinerKey)
  if (verdict === DENY_OUTCOME.ALREADY_APPROVED) clearJoinRequest(spaceId, joinerKey)
  ipc.emit('event:join-requests-updated', { spaceId })
  return verdict
}

// Tear down a space we only ever sat pending in: no own catalog, owned/foreign mounts, or authored
// membership records exist, so the leave teardown does not apply. This is the cancel path for both
// a deny and a manual "stop waiting". Every step is best-effort so a single failure can't reject
// the caller and surface as an Uncaught in the renderer.
/** @param {string} spaceId @param {'join-discarded' | 'join-denied'} [kind] */
async function discardPendingSpace(spaceId, kind = 'join-discarded') {
  markSpaceLeaving(spaceId)
  const memberViewClosed = closeMemberView(spaceId)
  try {
    const space = await getSpace(spaceId)
    try { await leaveSpaceTopic(spaceId) } catch (err) { log.warn('discard pending: leave topic failed:', errorMessage(err)) }
    try { disconnectPeersFromSpace(spaceId) } catch (err) { log.warn('discard pending: peer disconnect failed:', errorMessage(err)) }
    try { await purgeSpace(spaceId, { kind }) } catch (err) { log.warn('discard pending: remove failed:', errorMessage(err)) }
    dropSpaceDownloadRoot(spaceId)
    await memberViewClosed
    try { await forgetUnreferencedPeerCores(rosterOf(space)) } catch (err) { log.warn('discard pending: peer-core gc failed:', errorMessage(err)) }
  } finally {
    unmarkSpaceLeaving(spaceId)
  }
}

// A peer handed us the space content key — the moment read access was actually granted, and the
// counterpart to the approver's own `membership.approved` row.
/** @param {string} spaceId @param {string | null} granterKey */
async function recordGrantReceived(spaceId, granterKey) {
  // One fresh read for all three fields: onGrant's own `space` was loaded before four awaits
  // (materializeSpace, pinCreatorKey, broadcastProfileUpdate, openMemberView), and the roster
  // this needs is exactly what those may have just filled in.
  const space = await getSpace(spaceId)
  record('membership.granted', {
    actor: peerActorIn(space, granterKey || null),
    space: spaceRefOf(space),
    target: targetRef(TARGET_KIND.SPACE, spaceId, space?.name ?? null),
  })
}

// A member's decision on a request needs a space we have joined. While pending we hold no content
// key, so we could neither grant nor meaningfully refuse — the sck check inside resolveJoinRequest
// is the real gate; this makes the refusal an error the renderer can show.
/** @param {string} spaceId */
async function joinedSpace(spaceId) {
  const space = await getSpace(spaceId)
  if (!space) throw new AppError(CODES.SPACE_NOT_FOUND, 'Space not found')
  if (space.status === 'pending') throw new AppError(CODES.NOT_A_MEMBER, 'Cannot decide requests for a space you have not joined')
  return space
}

// A creator who comes back to a space that ran without them outranks everyone who stood in as an
// owner meanwhile, so what the stand-ins did would stop counting. The creator's app therefore says it
// again in the creator's name, once: it makes each stand-in an owner and repeats their removals.
const keepingStandIns = new Set()

/** @param {string} spaceId @param {{ ownerless?: { owners: Set<string>, removals: Map<string, { length: number, fork: number | null }> } | null, owners: Set<string>, joinings: Map<string, string | null> }} roles */
async function keepStandIns(spaceId, roles) {
  if (keepingStandIns.has(spaceId) || profileWritesPaused()) return
  const space = await getSpace(spaceId)
  if (!space?.keepStandIns) return
  keepingStandIns.add(spaceId)
  try {
    const self = getLocalPublicKeyHex()
    for (const [key, cut] of roles.ownerless?.removals || []) await markRemoval(spaceId, key, cut)
    for (const key of roles.ownerless?.owners || []) {
      if (key !== self && !roles.owners.has(key)) await markOwnerRole(spaceId, key, 'owner', { joining: roles.joinings.get(key) ?? null })
    }
    await mutateSpace(spaceId, ({ keepStandIns: _done, ...rest }) => rest)
    recomputeMemberView(spaceId)
  } catch (err) {
    log.warn('keeping the stand-in owners failed:', spaceId, errorMessage(err))
  } finally {
    keepingStandIns.delete(spaceId)
  }
}

/** @type {Set<string>} */
const withdrawingGrants = new Set()

// An owner who left and came back as a member still holds the grant for their earlier joining. It is
// answered here by the owner whose word on them would count, without anyone asking: until then only
// the returned member's own record says the grant is over. Nothing they decided before they left goes.
/** @param {string} spaceId @param {any} roles */
async function withdrawLapsedGrants(spaceId, roles) {
  if (!roles.lapsedGrants?.size || withdrawingGrants.has(spaceId) || profileWritesPaused()) return
  withdrawingGrants.add(spaceId)
  try {
    const self = requireLocalPublicKeyHex()
    let wrote = false
    for (const [key, cut] of roles.lapsedGrants) {
      const standing = roleStanding(spaceId)
      if (!standing || roleChangeBlock(standing, self, key)) continue
      // A grant just made for the joining they are in is not in the fold yet.
      const own = (await readMembershipRecord(self, spaceId))?.roles.get(key)
      if (own && (own.role !== 'owner' || own.joining === standing.joinings.get(key))) continue
      const gaps = gapsToCarry(standing.outOfRole.get(key), { down: standing.steppedDown?.get(key) ?? null })
      await markOwnerRole(spaceId, key, 'member', { cut, gaps })
      log.info('old owner role withdrawn from a member who came back:', key.slice(0, 12), '→', spaceId)
      wrote = true
    }
    if (wrote) recomputeMemberView(spaceId)
  } catch (err) {
    log.warn('withdrawing an old owner role failed:', spaceId, errorMessage(err))
  } finally {
    withdrawingGrants.delete(spaceId)
  }
}

// Another owner changed a role, or stepped down: told to the window and written to the Activity
// Log once, when the records first show it. Our own changes are recorded where they are made.
/** @param {string} spaceId @param {import('../../shared/spaces/membership/role-changes.js').RoleChange} change */
function onRoleChanged(spaceId, { key, owner, by }) {
  const self = getLocalPublicKeyHex()
  const kind = key === self
    ? (owner ? 'membership.owner_received' : 'membership.owner_lost')
    : by === key ? 'member.stepped_down' : owner ? 'member.owner_granted' : 'member.owner_withdrawn'
  const held = getSpace(spaceId)
  held.then((space) => {
    ipc.emit('event:member-role-changed', { spaceId, publicKey: key, displayName: peerActorIn(space, key).name, self: key === self, owner, changedBy: by, changedByName: peerActorIn(space, by).name })
  }, (err) => log.warn('role change not announced:', spaceId, errorMessage(err)))
  recordResolved(kind, async () => {
    const space = await held
    const target = key === self || by === key
      ? targetRef(TARGET_KIND.SPACE, spaceId, space?.name ?? null)
      : targetRef(TARGET_KIND.MEMBER, key, peerActorIn(space, key).name)
    return { actor: peerActorIn(space, by), space: spaceRefOf(space), target }
  }, { context: { space: spaceId.slice(0, 12) }, spaceId })
}

// An owner's removal of a member took effect on this device. The peer is told before its connection
// goes: refused from here on, it could read the removal nowhere. Our own removal was recorded when
// we made it; another owner's is recorded here, once, when it is news to this device.
/** @param {string} spaceId @param {string} key @param {{ by: string | null, name: string | null, news: boolean }} applied */
function onMemberRemoved(spaceId, key, { by, name, news }) {
  sendMembershipRemoved(key, spaceId, removalOf(spaceId, key))
  dropRemovedPeer(spaceId, key)
  if (!news) return
  ipc.emit('event:member-removed', { spaceId, publicKey: key, displayName: name, removedBy: by })
  if (!by || by === getLocalPublicKeyHex()) return
  recordResolved('member.removed', async () => {
    const space = await getSpace(spaceId)
    return { actor: peerActorIn(space, by), space: spaceRefOf(space), target: targetRef(TARGET_KIND.MEMBER, key, name) }
  }, { context: { space: spaceId.slice(0, 12) }, spaceId })
}

// A member that refuses us says an owner removed us. Its word takes no space off this device: it
// names the profiles it lends on its socket, those are read there, and the fold is run again. Only
// a removal the fold finds in the owners' own records is applied. Each profile is one the socket's
// peer may read from us anyway, being a member we hold.
/** @param {PeerFrame} msg @param {Partial<PeerFrameContext>} [ctx] */
async function onRemovedNotice(msg, ctx = {}) {
  const { spaceId, socket } = ctx
  if (!spaceId || !socket) return
  const space = await getSpace(spaceId)
  if (!space || space.status === 'pending') return
  const sender = checkControlSender(ctx.peerInfo, msg)
  if (!sender.ok || !isVerifiedMemberOf(space, sender.senderKey)) {
    log.warn('ignored membership:removed — sender is not a member we hold:', sender.ok ? sender.senderKey.slice(0, 12) : sender.reason)
    return
  }
  const records = lentRecords(msg.records)
  if (!records.length) {
    log.info('a membership:removed that lends no records is not acted on:', spaceId)
    return
  }
  const self = getLocalPublicKeyHex()
  /** @type {({ close: () => Promise<void> } | null)[]} */
  const lent = await Promise.all(records.filter((key) => key !== self).map((key) => attachPeerCore(socket, key)))
  recomputeMemberView(spaceId)
  for (const core of lent) {
    try { await core?.close() } catch (err) { log.debug('lent record session close failed:', errorMessage(err)) }
  }
}

const BLOCK_CODE = {
  [BLOCK.NOT_OWNER]: [CODES.NOT_AN_OWNER, 'Only an owner of the space can do this'],
  [BLOCK.SENIOR]: [CODES.MEMBER_SENIOR, 'A more senior owner decided this'],
  [BLOCK.LAST_OWNER]: [CODES.LAST_OWNER, 'The space would be left without an owner'],
  [BLOCK.SELF]: [CODES.INVALID_ARGUMENT, 'An owner leaves a space; they do not remove themselves'],
}

// A statement the fold would count for nothing is refused here, so the caller is told instead of
// seeing nothing happen. Roles that have not been read yet answer as "not an owner".
/** @param {import('../../shared/spaces/membership/owner-actions.js').Verdict} verdict */
function refuseIfBlocked(verdict) {
  if (!verdict) return
  const [code, message] = BLOCK_CODE[verdict.block]
  throw new AppError(code, message)
}

/** @param {string} spaceId */
function settledRoles(spaceId) {
  const standing = roleStanding(spaceId)
  if (!standing) throw new AppError(CODES.NOT_AN_OWNER, 'The roles of this space have not been read yet')
  return standing
}

/** @param {string} kind @param {any} space @param {string} memberKey */
function auditOwnerAct(kind, space, memberKey) {
  record(kind, {
    actor: selfActor(),
    space: spaceRefOf(space),
    target: targetRef(TARGET_KIND.MEMBER, memberKey, peerActorIn(space, memberKey).name),
  })
}

/** @param {string} spaceId @param {string} publicKey */
async function removeMember(spaceId, publicKey) {
  assertProfileWritable()
  const space = await joinedSpace(spaceId)
  const standing = settledRoles(spaceId)
  refuseIfBlocked(removalBlock(standing, requireLocalPublicKeyHex(), publicKey))
  if (!standing.members.has(publicKey) && !isApprovedJoiner(spaceId, publicKey)) {
    throw new AppError(CODES.NOT_A_MEMBER, 'Not a member of this space')
  }
  await markRemoval(spaceId, publicKey, await peerBeeCut(publicKey))
  recomputeMemberView(spaceId)
  auditOwnerAct('membership.removed', space, publicKey)
}

/** @param {string} spaceId @param {string} publicKey @param {boolean} owner */
async function setMemberRole(spaceId, publicKey, owner) {
  assertProfileWritable()
  const space = await joinedSpace(spaceId)
  const standing = settledRoles(spaceId)
  const self = requireLocalPublicKeyHex()
  const stepsDown = publicKey === self
  if (!standing.owners.has(self)) refuseIfBlocked({ block: BLOCK.NOT_OWNER })
  if (stepsDown && owner) return
  refuseIfBlocked(roleChangeBlock(standing, self, publicKey))
  if (!standing.members.has(publicKey)) throw new AppError(CODES.NOT_A_MEMBER, 'Not a member of this space')
  // Someone who stepped down is made an owner again by a grant that names that statement. Either
  // word replaces the one that stands, so it carries the stretches they held no role in.
  const over = standing.steppedDown?.get(publicKey) ?? null
  const held = standing.outOfRole.get(publicKey)
  if (owner) {
    const resume = over === null && !held?.cut ? null : await peerBeeCut(publicKey)
    await markOwnerRole(spaceId, publicKey, 'owner', { joining: standing.joinings.get(publicKey) ?? null, over, resume, gaps: gapsToCarry(held, { down: over, resume }) })
  } else if (stepsDown) {
    // Stepping down ends at the statement itself.
    await markOwnerRole(spaceId, publicKey, 'member')
  } else {
    // Taking the role from someone else names where their log stood, since their own log is what
    // their owner statements are positions in.
    await markOwnerRole(spaceId, publicKey, 'member', { cut: await peerBeeCut(publicKey), gaps: gapsToCarry(held, { down: over }) })
  }
  recomputeMemberView(spaceId)
  if (stepsDown) record('membership.stepped_down', { actor: selfActor(), space: spaceRefOf(space), target: targetRef(TARGET_KIND.SPACE, space.spaceId, space.name) })
  else auditOwnerAct(owner ? 'membership.owner_granted' : 'membership.owner_withdrawn', space, publicKey)
}

// What the member list shows and offers: each member's role, whether their build applies removals,
// and what this device may do about them. Null until the space's records have been read.
/** @param {string} spaceId */
function memberRoles(spaceId) {
  const standing = roleStanding(spaceId)
  if (!standing) return null
  const self = requireLocalPublicKeyHex()
  return {
    viewerIsOwner: standing.owners.has(self),
    leave: leaveBlock(standing, self),
    members: [...standing.members].map((publicKey) => ({
      publicKey,
      role: standing.owners.has(publicKey) ? /** @type {const} */ ('owner') : /** @type {const} */ ('member'),
      enforcesRemoval: standing.enforcing.has(publicKey),
      roleChange: roleChangeBlock(standing, self, publicKey),
      removal: removalBlock(standing, self, publicKey),
    })),
  }
}

// Returns the collaborators boot() needs, and `serve`, which registers the renderer-facing half:
// called once the identity is open, so a decision never reaches a data layer that is still booting.
/** @param {WorkerIpc} ipcRef @param {{ log: Logger, dropSpaceDownloadRoot: (spaceId: string) => void }} deps */
export function createMembership(ipcRef, deps) {
  ipc = ipcRef
  log = deps.log
  dropSpaceDownloadRoot = deps.dropSpaceDownloadRoot
  return { memberRegistry, handleMembershipControl, discardPendingSpace, serve }
}

function serve() {
  ipc.handle('space:approve-member', async (msg) => {
    assertProfileWritable()
    const space = await joinedSpace(msg.spaceId)
    const approved = await resolveJoinRequest(space, msg.publicKey, 'approve')
    if (approved) {
      tipHint(TIP_HINT.APPROVED, { spaceId: msg.spaceId })
      record('membership.approved', {
        actor: selfActor(),
        space: spaceRefOf(space),
        target: targetRef(TARGET_KIND.MEMBER, msg.publicKey, peerActorIn(space, msg.publicKey).name),
      })
    }
    return approved
  })
  ipc.handle('space:deny-member', async (msg) => {
    assertProfileWritable()
    const space = await joinedSpace(msg.spaceId)
    const outcome = await decideDeny(space, msg.publicKey)
    if (outcome === DENY_OUTCOME.DENIED) {
      record('membership.denied', {
        actor: selfActor(),
        space: spaceRefOf(space),
        target: targetRef(TARGET_KIND.MEMBER, msg.publicKey, peerActorIn(space, msg.publicKey).name),
        outcome: OUTCOME.DENIED,
      })
    }
    return { outcome }
  })
  ipc.handle('space:remove-member', async (msg) => {
    await removeMember(msg.spaceId, msg.publicKey)
    return { ok: /** @type {const} */ (true) }
  })
  ipc.handle('space:set-member-role', async (msg) => {
    await setMemberRole(msg.spaceId, msg.publicKey, msg.owner)
    return { ok: /** @type {const} */ (true) }
  })
  ipc.handle('space:member-roles', (msg) => memberRoles(msg.spaceId))
  ipc.handle('space:pending-requests', async (msg) => {
    const space = await getSpace(msg.spaceId)
    const memberKeys = new Set(verifiedMembersOf(space).map(m => m.publicKey))
    // An owner sees who removed a requester, so nobody is let back in unknowingly.
    return listPendingRequests(msg.spaceId, memberKeys).map((req) => {
      const { by } = removalOf(msg.spaceId, req.publicKey)
      return by && isRemoved(msg.spaceId, req.publicKey) ? { ...req, removedBy: { publicKey: by, displayName: peerActorIn(space, by).name } } : req
    })
  })
}
