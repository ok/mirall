// Leaving a space, and the two replay lanes that make a leave stick when nobody was listening.
//
// Three concerns, one lifecycle: applying an inbound `leave` frame (adopt the leaver's vouchees,
// tombstone, revoke, ack), replaying our own outbound leave until a co-member acks it durably, and
// replaying a withdrawn join request until a member writes the converging denial. They share the
// leaving-space marker, the purged-topic join/leave helpers and the ack-eligibility bookkeeping,
// and nothing outside them touches those — which is what makes this a module rather than a section.
//
// Membership removal is the member-set fold's job (member-registry): a peer drops from the set
// when their replicated `del member/S` (leave) lands, and stays an offline member otherwise. This
// layer never prunes membership on disconnect — admission is separate from membership display,
// and a dead socket says nothing about membership.
//
// Takes its collaborators through init() rather than importing swarm.js: the swarm handle and the
// IPC channel are both reassigned across a restart, and getLocalBinding caches per-space
// signatures that only the connection layer can mint.
import { PEER_FRAME } from '../contract/peer-frames.js'
import b4a from 'b4a'
import { getProfileKey, revokeApproval, readMembershipRecord } from '../spaces/profile.js'
import { getSpace, removeMember } from '../spaces/space.js'
import { leaveFrameBound } from './handshake-guard.js'
import { destroyContentPeerSockets } from './content-swarm.js'
import { record } from '../audit/audit-log.js'
import { peerLeft } from '../audit/network-watch.js'
import { markLeft, applyLocalRevocation, adoptVouchees, isLeft, persistTombstoneWithinCap, noteLeaveApplied } from '../spaces/member-registry.js'
import { capturePeerBee } from '../spaces/peer-bee.js'
import { attachPeerCore, closeIfUnadmitted, holdPeerCore, withdrawOn } from './replication-gate.js'
import { connectedPeers, socketToPeers, spaceTopics, spaceDiscoveries, socketMsgHandlers, pendingRequesters, authorizedOn, socketsOf, detachPeerFromSpace, forgetPeerOnSocket, forgetBoundSignerKey } from './swarm-registries.js'
import { TARGET_KIND } from '../contract/audit-kinds.js'
import { peerActor, spaceRef, targetRef } from '../audit/audit-record.js'
import { controlSenderFields, getLocalBinding } from './identity-frames.js'
import { topicField, frameSpace, hasProvenSpace } from './topic-refs.js'
import { presence } from './presence-leases.js'
import { memberWaits } from './share-wait.js'
import { clearWaitingFor } from '../transfer/serve-ledger.js'
import { createTimers } from '../core/timers.js'
import { hasRoster, rosterEntryOf, isVerifiedMemberOf } from '../spaces/membership/read.js'

let log = null
let getRevokeServesHook = () => null
// Read at call time, not captured: the Swarm subsystem reassigns both handles.
let getSwarm = () => null
let getIpc = () => null

export function initLeaveProtocol(deps) {
  log = deps.log
  getRevokeServesHook = deps.getRevokeServesHook
  getSwarm = deps.getSwarm
  getIpc = deps.getIpc
}

// spaceIds whose teardown is in flight. Read all over the worker (files:list and size reads
// short-circuit on it so they never race the catalog being purged), which is why it is exported
// through three accessors rather than as the Set.
const leavingSpaces = new Set()
export function markSpaceLeaving(spaceId) { leavingSpaces.add(spaceId) }
export function unmarkSpaceLeaving(spaceId) { leavingSpaces.delete(spaceId) }
export function isSpaceLeaving(spaceId) { return leavingSpaces.has(spaceId) }

// spaceId (we are leaving) → Set<profileKeyHex> of co-members that applied our leave
const leaveAcks = new Map()

// Captured before the teardown drops the member from the roster: the audit row has to stay
// readable once the record is gone.
function memberSnapshot(space, publicKey) {
  return {
    spaceName: space?.name ?? null,
    memberName: rosterEntryOf(space, publicKey)?.displayName ?? null,
  }
}

function recordMemberLeft(spaceId, profileKey, snapshot) {
  record('member.left', {
    actor: peerActor(profileKey, snapshot.memberName),
    space: spaceRef(spaceId, snapshot.spaceName),
    target: targetRef(TARGET_KIND.MEMBER, profileKey, snapshot.memberName),
  })
}

// msg.ts is untrusted wire data used as the durable self-clear stamp — reject a non-finite /
// non-positive value (a negative would make tombstoneActive false and re-add the leaver). It is
// the leaver's own clock, same as the member/<S>.ts a rejoin writes, so the comparison stays
// single-clock in the common path.
function leaveStampFrom(msg) {
  return (typeof msg.ts === 'number' && Number.isFinite(msg.ts) && msg.ts > 0) ? msg.ts : Date.now()
}

// Persist the tombstone so the subtraction survives a restart, incl. the creator/root where
// revokeApproval is a no-op. Then revoke our own approval so a later rejoin needs fresh approval,
// not a silent re-admit off the surviving grow-only record. Unconditional + idempotent: a leaver
// already pruned by the fold (or a duplicate frame) must still lose our vouch. No-op for the
// creator (we hold no approval for the root). Safe to unroot the leaver here: the caller adopts its
// vouchees first. `applied` is false when either write failed, which is what the ack attests;
// `revoked` says whether our vouch is gone, which is what the applied-leave stamp attests.
async function applyDurableLeave(spaceId, profileKey, leaveTs) {
  let applied
  let revoked = false
  try {
    applied = await persistTombstoneWithinCap(spaceId, profileKey, leaveTs)
  } catch (err) {
    applied = false
    log.warn('persist leave tombstone failed:', err.message)
  }
  try {
    await revokeApproval(spaceId, profileKey)
    applyLocalRevocation(spaceId, profileKey)
    revoked = true
  } catch (err) {
    applied = false
    log.warn('approval revoke on leave failed:', err.message)
  }
  return { applied, revoked }
}

// The stamp this leave is remembered as applied under: the frame's, or the stamp of the departure
// our copy of the leaver's log already holds when that is later. A leave replayed after an
// interrupted teardown is stamped before the departure it announces is written, and the fold
// compares against the record.
async function appliedStamp(spaceId, profileKey, leaveTs) {
  const rec = await readMembershipRecord(profileKey, spaceId, { sync: false })
  return rec && !rec.active ? Math.max(leaveTs, rec.memberTs || 0) : leaveTs
}

// Detaches the leaver from every socket it is authorized on, and the one its frame came on. The
// entry goes with the socket the peer was last reached by, so another of its sockets can outlive it.
// Returns the sockets left carrying nobody admitted, for the caller to close.
function disconnectLeaver(profileKey, spaceId, frameSocket) {
  const peer = connectedPeers.get(profileKey)
  const authorized = socketsOf(profileKey)
  if (!peer && !authorized.length) return []
  const sockets = [...new Set([peer?.socket, frameSocket, ...authorized])].filter(Boolean)
  // A socket that stays open, for another space or another peer, loses this space's catalogs.
  if (peer && !detachPeerFromSpace(peer, spaceId)) {
    for (const s of sockets) withdrawOn(s)
    return []
  }
  connectedPeers.delete(profileKey)
  for (const s of sockets) {
    forgetPeerOnSocket(s, profileKey)
    if (socketToPeers.has(s)) withdrawOn(s)
  }
  // The socket's close handler may run long after this, so the bound signer key has to be dropped
  // here or it outlives every index that says the peer is reachable.
  forgetBoundSignerKey(profileKey)
  // The overlay content channel rides the CONTENT socket, not this one: a peer we no longer
  // share any space with must lose that socket too, or we keep serving it bulk bytes.
  try { destroyContentPeerSockets(profileKey) } catch {}
  return sockets.filter((s) => !socketToPeers.has(s))
}

// A deferred leave is read again while the frame's socket stays up. The read can lose to a peer that
// went away holding an older copy of the leaver's core: its socket stays open until it times out,
// and the head request sent to it waits that long.
const LEAVE_READ_ATTEMPTS = 3
const LEAVE_READ_RETRY_MS = 1000
let timers = createTimers()

// A leave names its space by topicRef, resolved by the frame intake into namedSpaceId.
export function handleLeaveFrame(socket, peerInfo, msg, namedSpaceId = null) {
  return receiveLeave(socket, peerInfo, msg, { spaceId: namedSpaceId, attempt: 1 })
}

async function receiveLeave(socket, peerInfo, msg, { spaceId, attempt }) {
  const { profileKey } = msg
  if (typeof spaceId !== 'string' || typeof profileKey !== 'string') return

  // Our own teardown destroys the sockets that clear the auth index, so an inbound
  // frame for a space we're leaving races into the rejection below — drop it quietly.
  if (leavingSpaces.has(spaceId)) return

  // A leave is applied only for a peer we hold as a verified member of the space, or one whose leave
  // we already applied: a leaver replays until someone acks, so a tombstoned key is acked again.
  // Checked before the binding, so a key we never held costs no signature verify.
  const space = await getSpace(spaceId)
  if (!hasRoster(space)) return
  const alreadyLeft = isLeft(spaceId, profileKey)
  if (!alreadyLeft && !isVerifiedMemberOf(space, profileKey)) {
    log.debug('leave frame ignored — sender is not a member of', spaceId)
    return
  }

  // Accept iff the sender proves it controls profileKey on THIS connection: the fast path is the
  // per-socket auth index; the robust path is the frame's identity binding, which survives the
  // teardown/reconnect race that clears or has-not-yet-populated that index. Additive — the binding
  // proof is strictly stronger than the index, so a third party still cannot evict a member.
  const onSocket = authorizedOn(socket, profileKey)
  if (!onSocket && !leaveFrameBound(peerInfo, msg)) {
    log.warn('leave frame rejected — sender not authenticated on socket and no valid binding')
    return
  }

  // The leaver's own core over its own socket, whatever that socket's standing: the adoption reads
  // it, the departure it holds is ours to re-host, and a replayed leave arrives on a socket that
  // never replicates.
  const pulled = await attachPeerCore(socket, profileKey)
  let applied
  try {
    applied = await applyLeave(socket, space, msg, { spaceId, alreadyLeft })
  } finally {
    try { await pulled?.close() } catch (err) { log.debug('leaver core session close failed:', err.message) }
  }
  if (applied || attempt >= LEAVE_READ_ATTEMPTS || socket.destroying || socket.destroyed) return
  timers.setTimeout(() => {
    receiveLeave(socket, peerInfo, msg, { spaceId, attempt: attempt + 1 }).catch((err) => log.warn('leave retry failed:', err.message))
  }, LEAVE_READ_RETRY_MS)
}

async function applyLeave(socket, space, msg, { spaceId, alreadyLeft }) {
  const { profileKey } = msg
  // Take over the leaver's vouchees before touching anything else. The revoke below unroots the
  // leaver, and from then on the fold stops walking its bee, so the subtree it alone vouched for
  // could never be recovered. The leaver is connected right now, which is the best window there is
  // to read that record. When it is unreadable, apply NOTHING: the frame is read again while its
  // socket stays up, and the replication-driven path retries once the departure record lands. Both
  // are strictly better than tombstoning here while our vouch still stands (a tombstone would
  // suppress every retry). A tombstoned leaver was adopted from when it was tombstoned.
  if (!alreadyLeft && !(await adoptVouchees(spaceId, profileKey))) {
    log.warn('leave frame deferred — leaver record unreadable, cannot adopt:', profileKey.slice(0, 12))
    return false
  }

  // Started before the ack, because an acked leaver tears its socket down: the capture holds the
  // departure we re-host to members that were offline when it left.
  const captured = capturePeerBee(profileKey)

  // After the deferral above, so a leave we did not apply records nothing.
  const leftSnapshot = memberSnapshot(space, profileKey)

  // Tombstone the leaver FIRST so the member-view fold can't re-add them from their stale
  // still-active record (their del-record may not replicate before they disconnect). Set
  // before removeMember so any in-flight re-derive already subtracts them.
  const leaveTs = leaveStampFrom(msg)
  markLeft(spaceId, profileKey, leaveTs)
  const { applied: durablyApplied, revoked } = await applyDurableLeave(spaceId, profileKey, leaveTs)

  // Ack the leaver over its own socket so it can stop waiting (awaitLeaveAcks) — but ONLY once the
  // durable tombstone + revoke actually landed, since that is exactly what the ack attests. A
  // swallowed durable failure must not resolve the wait early; the leaver falls back to the cap.
  const selfKey = getProfileKey()
  const ackSpace = topicField(socket, spaceId)
  if (durablyApplied && selfKey && ackSpace) {
    try { socketMsgHandlers.get(socket)?.send(JSON.stringify({ type: PEER_FRAME.LEAVE_ACK, ...ackSpace, profileKey: b4a.toString(selfKey, 'hex') })) } catch {}
  }

  // After the ack: the stamp reads the leaver's record, and the leaver is not kept waiting on it.
  if (revoked) await noteLeaveApplied(spaceId, profileKey, await appliedStamp(spaceId, profileKey, leaveTs))

  const removed = await removeMember(spaceId, profileKey)
  if (removed) {
    log.info('peer left space (leave frame):', profileKey.slice(0, 12) + '...', '→', spaceId)
    presence.clear(profileKey, spaceId)   // the leaver is offline in this space immediately
    memberWaits.forget({ spaceId, ownerKey: profileKey })
    clearWaitingFor(profileKey, spaceId)
    peerLeft(profileKey, spaceId)         // ...but that is a LEAVE; member.left carries it
  }

  // Detached even when the fold removed the member before this frame: its live entry is ours.
  const unadmitted = disconnectLeaver(profileKey, spaceId, socket)
  if (removed) announceLeft(spaceId, profileKey, leftSnapshot)

  await captured
  for (const s of unadmitted) closeIfUnadmitted(s)
  return true
}

// An owner removed this peer: it goes offline in the space at once and loses every socket that
// carried nothing else, whether or not it is still connected elsewhere with us. The roster and the
// serve grants are the member registry's to drop; this is the connection half.
export function dropRemovedPeer(spaceId, profileKey) {
  presence.clear(profileKey, spaceId)
  memberWaits.forget({ spaceId, ownerKey: profileKey })
  clearWaitingFor(profileKey, spaceId)
  peerLeft(profileKey, spaceId)
  for (const s of disconnectLeaver(profileKey, spaceId, null)) closeIfUnadmitted(s)
}

function announceLeft(spaceId, profileKey, leftSnapshot) {
  // Their leave revokes our serve grants for this space: the grant is cached per (peer, path) at
  // request time and re-checked against that cache only, so a membership change has to invalidate
  // it actively — otherwise an in-flight transfer keeps streaming to a peer no longer entitled.
  getRevokeServesHook()?.(spaceId, profileKey)

  recordMemberLeft(spaceId, profileKey, leftSnapshot)

  getIpc().emit('event:member-left', { spaceId, publicKey: profileKey })
  getIpc().emit('event:files-updated', { spaceId })
}

// ── pending outbound leaves (leave-while-alone recovery) ────────────────────────
// spaceId → { topic, ts, members }. A leave that provably reached no member is re-announced on
// every new connection until a co-member acks its durable apply. Seeded from the
// pendingleave/ markers at boot (the space record itself is already purged); the worker
// injects onApplied to clear the marker + leave the topic. ts is the ORIGINAL leave
// stamp so a genuine later rejoin (strictly newer member/<S> ts) always outranks the
// replayed tombstone on co-members.
const pendingLeaves = new Map()
const pendingLeaveFramesSent = new WeakMap()   // socket → Set<spaceId> (ack eligibility for the record-less space)
let onPendingLeaveApplied = null

export function configurePendingLeaves(onApplied) { onPendingLeaveApplied = onApplied }

export function registerPendingLeave(spaceId, topicHex, ts, members = []) {
  pendingLeaves.set(spaceId, { topic: topicHex, ts, members })
}

export function unregisterPendingLeave(spaceId) { pendingLeaves.delete(spaceId) }

export function hasPendingLeave(spaceId) { return pendingLeaves.has(spaceId) }

// spaceId → the discovery a replay joined. A rejoin of the space replaces the registration in
// spaceDiscoveries, and only the one named here is a replay's to take down.
const replayDiscoveries = new Map()

// Join/leave the topic of a PURGED space (both leave-replay and cancel-replay need this — the
// space record is gone, so joinSpaceTopic can't read it). Return whether they acted, for logging.
function joinPurgedSpaceTopic(spaceId, topicHex) {
  const swarm = getSwarm()
  if (!swarm || spaceDiscoveries.has(spaceId)) return false
  const discovery = swarm.join(b4a.from(topicHex, 'hex'), { server: true, client: true })
  spaceTopics.set(spaceId, topicHex)
  spaceDiscoveries.set(spaceId, discovery)
  replayDiscoveries.set(spaceId, discovery)
  return true
}

// Unregistered before the network leave is awaited: it can take seconds, and a rejoin meanwhile
// registers its own discovery, which must survive.
async function leavePurgedSpaceTopic(spaceId) {
  const discovery = replayDiscoveries.get(spaceId)
  replayDiscoveries.delete(spaceId)
  if (!discovery || spaceDiscoveries.get(spaceId) !== discovery) return false
  const topicHex = spaceTopics.get(spaceId)
  spaceTopics.delete(spaceId)
  spaceDiscoveries.delete(spaceId)
  try { await getSwarm().leave(b4a.from(topicHex, 'hex')) } catch {}
  return true
}

export function joinPendingLeaveTopic(spaceId, topicHex) {
  if (joinPurgedSpaceTopic(spaceId, topicHex)) log.info('joined topic for pending-leave replay:', spaceId)
}

export async function leavePendingLeaveTopic(spaceId) {
  if (await leavePurgedSpaceTopic(spaceId)) log.info('left pending-leave topic:', spaceId)
}

// The replay reaches a co-member on a socket we never admit (the space is purged), so a roster
// member whose bound handshake names the space is served our own core there to read the departure.
export async function servePendingLeave(socket, spaceId, profileKey) {
  if (!pendingLeaves.get(spaceId)?.members.includes(profileKey)) return
  const self = getProfileKey()
  if (self) await holdPeerCore(socket, b4a.toString(self, 'hex'))
}

// How a leave names its space on socket: by reference, and only to a socket that named the space:
// frame-intake.js sends a pending leave on that proof. null: this socket is not told.
function leaveSpaceField(socket, spaceId, topicHex) {
  if (!hasProvenSpace(socket, spaceId)) return null
  return topicField(socket, spaceId, topicHex)
}

export function sendPendingLeaveFrames(socket, msgHandler, { onlySpaceId = null } = {}) {
  if (pendingLeaves.size === 0) return
  const profileKey = getProfileKey()
  if (!profileKey) return
  const profileKeyHex = b4a.toString(profileKey, 'hex')
  let sent = pendingLeaveFramesSent.get(socket)
  if (!sent) pendingLeaveFramesSent.set(socket, (sent = new Set()))
  for (const [spaceId, { topic, ts }] of pendingLeaves) {
    if (onlySpaceId && spaceId !== onlySpaceId) continue
    const named = leaveSpaceField(socket, spaceId, topic)
    if (!named) continue
    sent.add(spaceId)
    try {
      msgHandler.send(JSON.stringify({ type: PEER_FRAME.LEAVE, ...named, profileKey: profileKeyHex, ts, ...(getLocalBinding() || {}) }))
    } catch (err) {
      log.debug('pending-leave frame send failed:', err.message)
    }
  }
}

// A co-member reads our departure from our own core over the socket the frame arrives on. One we
// have not admitted yet sits parked on a socket that replicates nothing, so our core is held there
// before the frame goes out.
export async function sendLeaveFrameToConnectedPeers(spaceId, rosterKeys) {
  if (socketMsgHandlers.size === 0) return
  const profileKey = getProfileKey()
  if (!profileKey) return
  const profileKeyHex = b4a.toString(profileKey, 'hex')
  leaveAcks.set(spaceId, new Set())   // collect co-member acks BEFORE the frames go out (no missed-ack race)
  for (const key of rosterKeys) {
    const parked = pendingRequesters.get(key)
    if (parked) await holdPeerCore(parked, profileKeyHex)
  }
  const ts = Date.now()
  const binding = getLocalBinding() || {}
  for (const [socket, handler] of socketMsgHandlers) {
    const named = leaveSpaceField(socket, spaceId)
    if (!named) continue
    try { handler.send(JSON.stringify({ type: PEER_FRAME.LEAVE, ...named, profileKey: profileKeyHex, ts, ...binding })) } catch (err) {
      log.warn('leave frame send failed:', err.message)
    }
  }
}

export function leaveAcksSatisfied(expectedKeys, receivedSet) {
  for (const k of expectedKeys) if (!receivedSet.has(k)) return false
  return true
}

// Wait (bounded) for the connected members of a space to confirm they applied our leave — an
// observed signal that the load-bearing revokeApproval ran on our approvers before we tear
// down. Resolves early on full coverage; falls back to the cap for peers on older releases
// (which never ack) or a straggler. No connected members ⇒ nothing to wait for.
export async function awaitLeaveAcks(spaceId, { capMs = 2000, pollMs = 50, floorMs = 0 } = {}) {
  const received = leaveAcks.get(spaceId)
  const expected = new Set(presence.onlineIn(spaceId))
  try {
    if (!received || expected.size === 0) return true
    const start = Date.now()
    for (;;) {
      const elapsed = Date.now() - start
      // Hold at least floorMs even once every ack lands: an ack proves the co-member ran its
      // revoke, but NOT that it pulled our `del member/<S>` block (authored just before the frame)
      // so it can re-host the departure to members offline at leave time. The floor preserves a
      // replication window for that block.
      if (elapsed >= floorMs && leaveAcksSatisfied(expected, received)) return true
      if (elapsed >= capMs) return false
      await new Promise((r) => setTimeout(r, pollMs))
    }
  } finally {
    // Snapshot the acked keys before dropping the ledger, so the pending-leave arm decision can
    // ask "which members provably applied the leave" — the boolean return conflates that with
    // "nobody was connected" (vacuous true), which would skip the marker exactly when a member
    // dropped mid-leave.
    if (received) lastLeaveAckedKeys.set(spaceId, new Set(received))
    leaveAcks.delete(spaceId)
  }
}

// spaceId → Set<keyHex> of members that acked our most recent leave (populated by awaitLeaveAcks).
const lastLeaveAckedKeys = new Map()
export function takeLeaveAckedKeys(spaceId) {
  const set = lastLeaveAckedKeys.get(spaceId)
  lastLeaveAckedKeys.delete(spaceId)
  return set || new Set()
}

export function handleLeaveAckFrame(socket, msg) {
  const spaceId = frameSpace(msg, socket, leaveAckTopics())?.spaceId
  const { profileKey } = msg
  if (!spaceId || !profileKey) return
  // A pending-leave replay ack arrives on a socket with no live handshake for the purged
  // space (we no longer handshake it), so the strict rule below would drop it. Accept it
  // from a socket this pending frame went out on: the Noise session pins the counterparty,
  // and the worst a false ack does is stop the re-announce — the pre-marker behavior.
  if (pendingLeaves.has(spaceId) && pendingLeaveFramesSent.get(socket)?.has(spaceId)) {
    pendingLeaves.delete(spaceId)
    log.info('pending leave acked — clearing marker:', spaceId)
    Promise.resolve(onPendingLeaveApplied?.(spaceId)).catch((err) => log.debug('pending-leave clear failed:', err.message))
  }
  // Only count an ack from a peer that authenticated as this profileKey on this socket, so a peer
  // can't forge acks for other members and collapse the leaver's flush wait early.
  if (!authorizedOn(socket, profileKey)) return
  leaveAcks.get(spaceId)?.add(profileKey)
}

// A pending leave's space is purged, so its topic may live only in the pending record.
function leaveAckTopics() {
  return new Map([...spaceTopics, ...[...pendingLeaves].map(([spaceId, pl]) => [spaceId, pl.topic])])
}

// ── pending outbound cancels (withdraw-a-request delivery) ──────────────────────
// A withdrawing pending joiner must reach at least one member showing its request; that member
// writes a durable denied tombstone which replicates to the rest. Re-announced on every new
// connection until an applied ack lands. In-memory: cleared on restart.
const pendingCancels = new Map()   // spaceId → { topic, joinerKey, attempts }
const pendingCancelFramesSent = new WeakMap()   // socket → Set<spaceId> (ack eligibility)
// Bound the replay so an abandoned withdrawal to an always-offline space can't hold the topic for
// the whole session; a member reached before the cap converges it, past it we give up (a member
// offline the entire time keeps the stale request — the documented in-memory-only residual).
const MAX_CANCEL_ATTEMPTS = 30
let onPendingCancelApplied = null

export function configurePendingCancels(onApplied) { onPendingCancelApplied = onApplied }

export function registerPendingCancel(spaceId, topicHex, joinerKey) {
  pendingCancels.set(spaceId, { topic: topicHex, joinerKey, attempts: 0 })
}

export function hasPendingCancel(spaceId) { return pendingCancels.has(spaceId) }

export function joinPendingCancelTopic(spaceId, topicHex) { joinPurgedSpaceTopic(spaceId, topicHex) }
export async function leavePendingCancelTopic(spaceId) { await leavePurgedSpaceTopic(spaceId) }

export function sendPendingCancelFrames(socket, msgHandler, { onlySpaceId = null } = {}) {
  if (pendingCancels.size === 0) return
  let sent = pendingCancelFramesSent.get(socket)
  if (!sent) pendingCancelFramesSent.set(socket, (sent = new Set()))
  for (const [spaceId, pc] of pendingCancels) {
    if (onlySpaceId && spaceId !== onlySpaceId) continue
    // A cancel waits for the socket to name the space (frame-intake.js).
    if (!hasProvenSpace(socket, spaceId)) continue
    const topic = topicField(socket, spaceId, pc.topic)
    if (!topic) continue
    try { msgHandler.send(JSON.stringify({ type: PEER_FRAME.MEMBERSHIP_CANCEL, ...topic, joinerKey: pc.joinerKey, ...controlSenderFields() })) } catch { continue }
    sent.add(spaceId)
    if (++pc.attempts >= MAX_CANCEL_ATTEMPTS) {
      pendingCancels.delete(spaceId)
      leavePurgedSpaceTopic(spaceId).catch((err) => log.debug('pending-cancel give-up leave failed:', err.message))
    }
  }
}

// Initial send of a freshly-registered cancel on every current connection. Goes through
// sendPendingCancelFrames (not broadcastMembershipCancel) so ack eligibility is recorded per socket
// — otherwise a member acking over the existing connection would be rejected by handleMembershipCancelAck.
export function sendPendingCancelToConnected() {
  for (const [socket, handler] of socketMsgHandlers) sendPendingCancelFrames(socket, handler)
}

// A member acked our cancel with applied:true (it wrote the converging tombstone) on a socket we
// actually sent the cancel on — stop replaying and drop the topic. The socket + frame-sent check
// mirrors handleLeaveAckFrame: a peer that never received our cancel can't clear it.
export function handleMembershipCancelAck(socket, msg) {
  if (!msg.applied) return
  const topics = new Map([...pendingCancels].map(([spaceId, pc]) => [spaceId, pc.topic]))
  const named = frameSpace(msg, socket, topics)
  if (!named || !pendingCancelFramesSent.get(socket)?.has(named.spaceId)) return
  pendingCancels.delete(named.spaceId)
  Promise.resolve(onPendingCancelApplied?.(named.spaceId)).catch((err) => log.debug('pending-cancel clear failed:', err.message))
}

// What destroySwarm calls instead of clearing each container and timer by hand. The two onApplied
// hooks are injected by the worker per boot, so they drop with everything else.
export function resetLeaveProtocol() {
  timers.close()
  timers = createTimers()
  leavingSpaces.clear()
  leaveAcks.clear()
  pendingLeaves.clear()
  lastLeaveAckedKeys.clear()
  pendingCancels.clear()
  replayDiscoveries.clear()
  onPendingLeaveApplied = null
  onPendingCancelApplied = null
}
