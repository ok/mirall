// The admission gates: may this peer join this space, and on whose authority. Two questions the
// handshake asks before it registers anyone — approval (does any member vouch for them?) and the
// creator root (do we and they agree on who founded the space?).
//
// A factory over three collaborators: `connectedPeers` is the shared peer registry
// (swarm-registries.js), `log` the swarm's named logger, and `getIpc` reaches the pipe lazily —
// the IPC handle is null until the worker wires it, so it is read at emit time, not captured.
// `readApproval`, `isFoldApproved` and `isRemovedMember` default to the production readers and are
// test seams.
import { getLocalPublicKeyHex, readPeerApproval, hasOwnApproval, readOwnInvite, readPeerInvite, readPeerInviteSnapshot, revokeInvite } from '../spaces/profile.js'
import { getSpace } from '../spaces/space.js'
import { recordJoinRequest } from '../spaces/join-requests.js'
import { pinCreatorKey, markCreatorDivergence, clearCreatorDivergence } from '../spaces/creator-pin.js'
import { getAdmissionReadTimeoutMs } from '../core/runtime-config.js'
import { reconcileAssertedRoot } from '../spaces/creator-root.js'
import { snapshotCandidates, UNREAD_INVITE } from '../spaces/invites.js'
import { isLeft, isRemoved, openMemberView, closeMemberView, isApprovedJoiner, keepVouchOnJoining } from '../spaces/member-registry.js'
import { isParticipationId } from '../spaces/participation.js'
import { someWithin } from '../core/concurrency.js'
import { verifiedMembersOf, isVerifiedMemberOf } from '../spaces/membership/read.js'

const MAX_APPROVAL_READS_IN_FLIGHT = 8

export function createAdmissionGates({
  connectedPeers, log, getIpc, readApproval = readPeerApproval, isFoldApproved = isApprovedJoiner,
  isRemovedMember = isRemoved,
}) {
  // A v2 peer is admitted if we already hold them as a member, or any member we know has an
  // authored `approved/<S>/<joiner>` record for them (an approval by one member propagates
  // via replication — no gossip). Our own record and the fold's approved set answer locally; only
  // records the fold has not seen yet are read from the other members' bees, all under one
  // admission budget, the first approval winning.
  async function isApprovedByPeers(space, joinerKey) {
    // An owner's removal outranks every vouch, our own included, until an owner lifts it.
    if (isRemovedMember(space.spaceId, joinerKey)) return false
    // Our OWN approval counts: the fold may not yet hold the joiner's (not-yet-replicated) record,
    // and without this the owner could not admit a peer it approved itself.
    if (await hasOwnApproval(space.spaceId, joinerKey)) return true
    if (isFoldApproved(space.spaceId, joinerKey)) return true
    return await someWithin(approversToAsk(space, joinerKey), {
      limit: MAX_APPROVAL_READS_IN_FLIGHT,
      deadlineAt: Date.now() + getAdmissionReadTimeoutMs(),
      check: (key, timeoutMs) => readApproval(key, space.spaceId, joinerKey, { timeoutMs }),
    })
  }

  // Every other member, those connected in this space first: a live member answers within the
  // budget, so offline ones queued ahead of it cannot hold every read slot until the deadline.
  function approversToAsk(space, joinerKey) {
    const me = getLocalPublicKeyHex()
    const others = verifiedMembersOf(space).map((m) => m.publicKey).filter((key) => key !== joinerKey && key !== me)
    const live = (key) => !!connectedPeers.get(key)?.spaces?.has(space.spaceId)
    return [...others.filter(live), ...others.filter((key) => !live(key))]
  }

  async function isApprovedMember(spaceId, joinerKey) {
    const space = await getSpace(spaceId)
    if (!space || isRemovedMember(spaceId, joinerKey)) return false
    if (isVerifiedMemberOf(space, joinerKey)) return true
    return await isApprovedByPeers(space, joinerKey)
  }

  // Resolve a link's per-link record from anywhere in the member set: our own bee first (the minter
  // resolving its own join), then every co-member's replicated bee (read concurrently — an offline
  // member costs a full read budget, and a space's worth of them must not stack on the join path),
  // then the local contiguous snapshot of any member that is genuinely OFFLINE.
  //
  // The snapshot is gated on the author having no live connection, not merely on the read failing:
  // a read that TIMES OUT against a connected peer says nothing about the record, and trusting a
  // stale prefix there would auto-admit a link that peer has since revoked. Offline + a captured
  // prefix is the only case we answer from local state. UNREAD_INVITE means a connected member did
  // not answer, which the next knock asks again. Null means no member who can be reached holds the
  // record: an offline one may, but waiting for it would hide the request from everyone for as long
  // as it is away. Prunes our own expired record.
  async function resolveInvite(space, inviteId) {
    if (!inviteId) return null
    const me = getLocalPublicKeyHex()
    const own = await readOwnInvite(space.spaceId, inviteId)
    if (own) {
      if (own.expiresAt && own.expiresAt < Date.now()) {
        await revokeInvite(space.spaceId, inviteId)
        return { ...own, expired: true }
      }
      return own
    }
    const peers = verifiedMembersOf(space).filter((m) => m.publicKey !== me).map((m) => m.publicKey)
    const live = await Promise.all(peers.map((key) => readPeerInvite(key, space.spaceId, inviteId)))
    for (const rec of live) {
      if (rec?.resolved && rec.value) return rec.value   // an authoritative live read wins outright
    }
    for (const key of snapshotCandidates(peers, live, (k) => connectedPeers.has(k))) {
      const snap = await readPeerInviteSnapshot(key, space.spaceId, inviteId)
      if (snap) return { ...snap, stale: true }
    }
    const awaited = peers.some((key, i) => !live[i]?.resolved && connectedPeers.has(key))
    return awaited ? UNREAD_INVITE : null
  }

  // Reconcile a connected member's authenticated creator-root assertion against our pin. Adopt
  // (corrects a poisoned TOFU — trust-on-first-use — pin) or confirm (clears the unverified flag)
  // when ours is provisional; refuse (surface divergence, keep our pin) when ours is already
  // confirmed. A pin whose KEY actually changes must re-fold the live member view off the
  // corrected root.
  async function crossCheckCreatorRoot(spaceId, space, asserted) {
    const decision = reconcileAssertedRoot({
      pinned: space.creatorKey,
      pinnedIsAuthenticated: !space.creatorUnverified,
      asserted,
    })
    if (decision === 'noop') {
      // An authenticated peer re-asserted the pinned root — the conflict is no longer live. Emit so
      // an open view re-derives and drops the banner, mirroring the set path below.
      if (space.creatorDivergence) {
        await clearCreatorDivergence(spaceId)
        getIpc()?.emit('event:membership-creator-divergence', { spaceId })
      }
      return
    }
    if (decision === 'refuse') {
      log.warn('handshake creator divergence — confirmed', space.creatorKey.slice(0, 12) + '...', 'vs peer', asserted.slice(0, 12) + '...')
      await markCreatorDivergence(spaceId)
      getIpc()?.emit('event:membership-creator-divergence', { spaceId })
      return
    }
    const keyChanged = space.creatorKey !== asserted
    await pinCreatorKey(spaceId, asserted)
    if (keyChanged) {
      closeMemberView(spaceId)
      await openMemberView(spaceId)
    }
  }

  // The read gate. Returns true if the peer is admitted — a recognized member, or one a co-member
  // approved (admitted via the APPROVAL record in the approver's already-replicated bee, not the
  // joiner's own record, which isn't replicated to us until admission). When admitted with the
  // identity binding enforced, its authenticated creator root is cross-checked. Returns false
  // (handshake must STOP) for a peer we just saw leave, or an unapproved one — which we record as a
  // converging join request: it already announces a participation id (so it was approved by SOME
  // member), but we raise no approve banner, since under replication lag that would let a co-member
  // "re-approve" a peer who already joined. (Genuine joiners come through onJoinRequest, which
  // still does.) `onDeferred` runs for that recorded case, so the caller can park the socket for the
  // readmit that follows once the fold vouches for the peer. A peer an owner removed is refused
  // before anything else and nothing is recorded for it; `onRemoved` runs so the caller can tell it.
  async function admitMember(spaceId, space, msg, { onDeferred = null, onRemoved = null } = {}) {
    // A peer we just saw leave: ignore lingering handshakes (the connection often outlives the leave
    // frame during teardown). Cleared when they send a fresh join request.
    if (isLeft(spaceId, msg.profileKey)) return false
    if (isRemovedMember(spaceId, msg.profileKey)) {
      onRemoved?.()
      return false
    }
    const known = isVerifiedMemberOf(space, msg.profileKey)
    if (!known && !(await isApprovedByPeers(space, msg.profileKey))) {
      recordJoinRequest(spaceId, msg.profileKey, msg.displayName, null, msg.driveKey || null)
      onDeferred?.()
      return false
    }
    // Confirm a provisional pin against the now-authenticated asserted root, or surface
    // divergence against a confirmed one.
    if (space.creatorKey && typeof msg.creator === 'string') {
      await crossCheckCreatorRoot(spaceId, space, msg.creator)
    }
    // The participation id a member announces is the joining it is in.
    if (isParticipationId(msg.driveKey)) await keepVouchOnJoining(spaceId, msg.profileKey, msg.driveKey)
    return true
  }

  return { isApprovedByPeers, isApprovedMember, resolveInvite, admitMember }
}
