// The swarm's shared indexes: who is connected, over which socket, on which topics. Every section of
// swarm.js reads them, which is exactly why they belong to none of it.
//
// Exported bindings, not accessors: a Map's identity never changes, so importers mutate contents
// through a stable reference. resetRegistries() is what a teardown calls instead of clearing each
// one by hand.
import { createAnnounceLedger } from './announce-ledger.js'

// profileKey → { socket, profileKey, displayName, avatar, spaces: Set<spaceId>,
//                looseCatalogKeys: Map<spaceId, { key, keyEnc, epoch }> }
export const connectedPeers = new Map()
// socket → Set<profileKey>  (reverse index for disconnect lookup)
export const socketToPeers = new Map()
export const spaceTopics = new Map()
// spaceId → PeerDiscovery (kept so reconnectAll can refresh)
export const spaceDiscoveries = new Map()
// socket → Protomux msgHandler (for sending handshakes to existing connections)
export const socketMsgHandlers = new Map()
// profileKey → socket. A peer we cannot admit yet (a pending joiner, or a member whose approval has
// not folded here) has no admitted handshake, so its socket is tracked here to grant against or
// readmit later.
export const pendingRequesters = new Map()
// profileKey → signerKey hex. Every identity frame a peer sends carries its bound ed25519 signer
// key; remembering it per profileKey is what lets a membership:grant be sealed to a
// CURRENTLY-CONNECTED joiner, independent of the join-request record's lifecycle (which loses it
// across leave/rejoin churn). A grant only ever reaches a connected joiner, so its key is always here.
export const boundSignerKeys = new Map()

// Which identity frames went out on which socket and still await their implicit ack. Same test as
// the Maps above — the handshake records into it, disconnect prunes it, the outbound handshake
// stamps it and the convergence tick drains it — so it is nobody's private state either.
export const announceLedger = createAnnounceLedger()

const ALL = [connectedPeers, socketToPeers, spaceTopics, spaceDiscoveries, socketMsgHandlers, pendingRequesters, boundSignerKeys, announceLedger]

export function resetRegistries() {
  for (const m of ALL) m.clear()
}

// === Reading the indexes ===
//
// The questions the swarm asks of these Maps. Each rule has one implementation, so every caller
// gets the same answer.

// True when this identity passed the identity binding on THIS socket. Answers both "is the
// requester admitted here?" (owner side) and "did this reply come from the owner?" (consumer
// side). Deliberately per socket rather than per peer: a draining socket keeps its entry until
// close, so during an owner reconnect both sockets are authorized rather than neither.
export function authorizedOn(socket, profileKeyHex) {
  return !!socketToPeers.get(socket)?.has(profileKeyHex)
}

// Every socket this identity passed the binding on, the one it is reached by and any other: a peer
// can hold more than one connection, and one that is draining answers until it closes.
export function socketsOf(profileKeyHex) {
  const out = []
  for (const [socket, keys] of socketToPeers) if (keys.has(profileKeyHex)) out.push(socket)
  return out
}

// True when someone on this socket is in the space with us. The space is the peer's, the socket is
// where that peer proved who it is: a peer's other socket answers for itself.
export function socketCarriesMemberOf(socket, spaceId) {
  for (const profileKey of socketToPeers.get(socket) ?? []) {
    if (connectedPeers.get(profileKey)?.spaces.has(spaceId)) return true
  }
  return false
}

// The channel a frame addressed to one peer goes out on. A pending joiner has no handshake yet, so
// it isn't in connectedPeers — fall back to the socket recorded when its membership:request arrived.
export function channelForPeer(profileKeyHex) {
  const peer = connectedPeers.get(profileKeyHex)
  const peerHandler = peer ? socketMsgHandlers.get(peer.socket) : null
  if (peerHandler) return { socket: peer.socket, handler: peerHandler }
  const socket = pendingRequesters.get(profileKeyHex)
  const handler = socket ? socketMsgHandlers.get(socket) : null
  return handler ? { socket, handler } : null
}

// A connected peer's live metadata for a space (the loose-catalog key announced in its handshake,
// plus displayName/avatar), or null if it isn't currently handshaked here. The member registry uses
// this to enrich a newly-derived member entry; absent ⇒ the member is offline and its identity fills
// in from its profile bee or its next handshake.
export function getConnectedMemberMeta(spaceId, profileKeyHex) {
  const peer = connectedPeers.get(profileKeyHex)
  if (!peer || !peer.spaces.has(spaceId)) return null
  const loose = peer.looseCatalogKeys?.get(spaceId)
  return { looseCatalogKey: loose?.key || null, looseCatalogKeyEnc: loose?.keyEnc || null, looseCatalogEpoch: loose?.epoch ?? null, displayName: peer.displayName, avatar: peer.avatar }
}

// The bound signer key a connected peer last asserted, for sealing a membership:grant to it.
export function getBoundSignerKey(profileKeyHex) {
  return boundSignerKeys.get(profileKeyHex) || null
}

// The peers sharing this space with us, as [profileKey, entry].
export function* peersInSpace(spaceId) {
  for (const [profileKey, peer] of connectedPeers) {
    if (peer.spaces.has(spaceId)) yield [profileKey, peer]
  }
}

// Send one frame to one peer. Best-effort: a socket mid-close must not abort a fan-out, so a
// failed send is reported rather than thrown. Returns whether the frame reached a channel.
export function safeSend(peer, frame) {
  const handler = socketMsgHandlers.get(peer.socket)
  if (!handler) return false
  try {
    handler.send(frame)
    return true
  } catch {
    return false
  }
}

// Fan one frame out to a space. The caller serializes it once: every recipient gets the same
// bytes. Returns how many peers it reached.
export function broadcastToSpace(spaceId, frame) {
  let sent = 0
  for (const [, peer] of peersInSpace(spaceId)) {
    if (safeSend(peer, frame)) sent++
  }
  return sent
}

// === Detaching a peer from a space ===

// Remove one space from a peer's membership, with the loose catalog key that belongs to it.
// Returns true when the peer is left in no space at all — the condition for forgetting the peer
// itself.
//
// What follows that `true` belongs to the caller, because it differs by event. When WE leave a
// space the control socket is destroyed and its close handler completes the teardown; when THEY
// leave, that path unwinds socketToPeers itself, and closes the socket only once nobody admitted
// rides it.
export function detachPeerFromSpace(peer, spaceId) {
  peer.spaces.delete(spaceId)
  peer.looseCatalogKeys?.delete(spaceId)
  return peer.spaces.size === 0
}

// Park a not-yet-admitted peer's socket, bounded by `cap` (0 = unbounded). Only a frame whose binding
// verified may move an already-parked peer to another socket. Returns false when refused.
export function parkPendingRequester(profileKey, socket, { bound, cap }) {
  const current = pendingRequesters.get(profileKey)
  if (current && current !== socket && !bound) return false
  if (cap && pendingRequesters.size >= cap && !current) return false
  pendingRequesters.set(profileKey, socket)
  return true
}

// Forget the signer key a departing peer bound. The key may only outlive the socket while the peer
// is still connected elsewhere or still pending a grant; otherwise it has to go, or a grant sealed
// after a later reconnect can be sealed to a key that peer no longer holds. Every teardown path —
// a socket close, and a leave that strands a peer in no space — asks this one question.
export function forgetBoundSignerKey(profileKey) {
  if (connectedPeers.has(profileKey) || pendingRequesters.has(profileKey)) return
  boundSignerKeys.delete(profileKey)
}

// Remove one identity from a socket's set, and the socket once no identity rides it. The
// disconnect path does not use this: there the socket itself is gone, so its whole entry goes at
// once.
export function memberAmong(profileKeys) {
  for (const profileKey of profileKeys) {
    const peer = connectedPeers.get(profileKey)
    if (peer) return { profileKey, displayName: peer.displayName ?? null }
  }
  return null
}

export function memberOnSocket(socket) {
  return memberAmong(socketToPeers.get(socket) ?? [])
}

export function forgetPeerOnSocket(socket, profileKey) {
  const set = socketToPeers.get(socket)
  if (!set) return
  set.delete(profileKey)
  if (set.size === 0) socketToPeers.delete(socket)
}
