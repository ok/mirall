// The four outbound membership frames. They leave the swarm because each is addressed: a grant,
// a deny and a removal notice go to ONE peer's channel, a cancel to every open socket (with topic refs enforced, every
// socket that named the space) — a pending joiner is not in any peer's connectedPeers, so there is no
// membership to address it by.

import b4a from 'b4a'
import { PEER_FRAME } from '../contract/peer-frames.js'
import { sealSck } from '../spaces/sck-seal.js'
import { getProfileKey } from '../spaces/profile.js'
import { socketMsgHandlers, channelForPeer } from './swarm-registries.js'
import { sendFrame, getLocalBinding, controlSenderFields } from './identity-frames.js'
import { topicField, hasProvenSpace } from './topic-refs.js'
import { isTopicRefsEnforced } from '../core/runtime-config.js'
import { replicateOn } from './replication-gate.js'

// Hand the joiner the SCK AND assert this space's OR-Set root, bound to our identity. The
// joiner pins creatorKey only from this authenticated assertion — never from the bearer
// invite. creatorKeyHex is our own pinned/derived root; granterKey + binding let the joiner
// verify WE are an authorized member making the claim. `epoch` names which SCK epoch the
// sealed key belongs to. `lifted` names the removals of the joiner that a readmission lifted, so a
// member that has not read the readmission yet cannot talk it out of the space again.
export function sendMembershipGrant(profileKeyHex, spaceId, sckHex, creatorKeyHex, recipientSignerPkEd, { epoch = 0, lifted = [] } = {}) {
  const channel = channelForPeer(profileKeyHex)
  const topic = channel && topicField(channel.socket, spaceId)
  // Sealed-only: without the recipient's bound signer key we cannot seal, so we refuse to
  // grant rather than fall back to a plaintext SCK a transport observer could capture.
  if (!topic || !recipientSignerPkEd) return false
  try {
    const sckSealed = b4a.toString(sealSck(b4a.from(sckHex, 'hex'), recipientSignerPkEd), 'hex')
    sendFrame(channel.handler, {
      type: PEER_FRAME.MEMBERSHIP_GRANT,
      ...topic,
      sckSealed,
      epoch,
      ...(lifted.length ? { lifted } : {}),
      creator: creatorKeyHex || null,
      granterKey: b4a.toString(getProfileKey(), 'hex'),
      ...(getLocalBinding() || {}),
    })
    replicateOn(channel.socket)
    return true
  } catch {
    return false
  }
}

// Withdraw our own pending join request (an ephemeral request-lifecycle signal, not
// convergence gossip): tell connected members so their "wants to join" banner clears. A
// pending joiner isn't admitted anywhere, so it isn't in any peer's connectedPeers — and
// cancelling doesn't promptly close the shared socket — so send over every socket;
// recipients no-op if they hold no matching request.
export function broadcastMembershipCancel(spaceId, joinerKey) {
  const sender = controlSenderFields()
  for (const [socket, handler] of socketMsgHandlers) {
    if (isTopicRefsEnforced() && !hasProvenSpace(socket, spaceId)) continue
    const topic = topicField(socket, spaceId)
    if (!topic) continue
    try { handler.send(JSON.stringify({ type: PEER_FRAME.MEMBERSHIP_CANCEL, ...topic, joinerKey, ...sender })) } catch {}
  }
}

// `rosterPath` names the approval chain from the creator to us that the joiner vets the deny against.
/** @param {string} profileKeyHex @param {string} spaceId @param {string[] | null} [rosterPath] */
export function sendMembershipDeny(profileKeyHex, spaceId, rosterPath = null) {
  const channel = channelForPeer(profileKeyHex)
  const topic = channel && topicField(channel.socket, spaceId)
  if (!topic) return false
  try {
    channel.handler.send(JSON.stringify({ type: PEER_FRAME.MEMBERSHIP_DENY, ...topic, ...controlSenderFields(), ...(rosterPath ? { rosterPath } : {}) }))
    return true
  } catch {
    return false
  }
}

// Tells a removed peer that it was removed and by whom. It can no longer read the remover's record
// from us, so this frame is the only way it learns. A peer we refuse announces itself again and
// again, so the notice is repeated, since one may arrive before its app can act on it, but no more
// often than this.
const REMOVED_NOTICE_FLOOR_MS = 15000
const removedNoticesSent = new WeakMap()   // socket → Map<spaceId, when>

/**
 * @param {string} profileKeyHex @param {string} spaceId
 * @param {{ by: string | null, removals: { by: string, seq: number | null }[] }} removal who removed the peer, and each removal that stands
 * @param {object | null} [onSocket] the socket the peer just spoke on, when it holds no channel yet
 */
export function sendMembershipRemoved(profileKeyHex, spaceId, removal, onSocket = null) {
  const channel = onSocket && socketMsgHandlers.get(onSocket)
    ? { socket: onSocket, handler: socketMsgHandlers.get(onSocket) }
    : channelForPeer(profileKeyHex)
  const topic = channel && topicField(channel.socket, spaceId)
  if (!topic) return false
  let sent = removedNoticesSent.get(channel.socket)
  if (!sent) removedNoticesSent.set(channel.socket, sent = new Map())
  if (Date.now() - (sent.get(spaceId) ?? 0) < REMOVED_NOTICE_FLOOR_MS) return false
  try {
    channel.handler.send(JSON.stringify({ type: PEER_FRAME.MEMBERSHIP_REMOVED, ...topic, ...controlSenderFields(), by: removal.by, removals: removal.removals.map(({ by, seq }) => ({ by, seq })) }))
    sent.set(spaceId, Date.now())
    return true
  } catch {
    return false
  }
}
