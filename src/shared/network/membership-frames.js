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
import { isGated, lendPeerCores, replicateOn } from './replication-gate.js'
import { peerReadTimeoutMs } from '../core/with-timeout.js'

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

// Tells a removed peer that it was removed and by whom. Its app acts only on a removal it finds in
// the owners' own records, and it can no longer read those from us: so the profiles that hold them
// are lent on its socket first, and the frame names them. A peer we refuse announces itself again
// and again, so the notice is repeated, since one may arrive before its app can act on it, but no
// more often than this.
const REMOVED_NOTICE_FLOOR_MS = 15000
const removedNoticesSent = new WeakMap()   // socket → Map<spaceId, when>

// A profile cannot be lent up to a point: while lent, the peer reads whatever its owner writes. So
// one removal is shown to its peer a few times, each for a short while, and after that the notice
// lends nothing. An app that checks needs one loan; a peer that keeps asking gets no more than these.
const REMOVAL_LOANS = 3
const REMOVAL_LOAN_MAX_MS = 30000
const removalLoans = new Map()   // spaceId/peer/remover/position → loans made in this run

function takeRemovalLoan(spaceId, profileKeyHex, removal) {
  const first = removal.removals[0]
  const id = [spaceId, profileKeyHex, first?.by ?? removal.by, first?.seq ?? ''].join('/')
  const made = removalLoans.get(id) ?? 0
  if (made >= REMOVAL_LOANS) return false
  removalLoans.set(id, made + 1)
  return true
}

/**
 * @param {string} profileKeyHex @param {string} spaceId
 * @param {{ by: string | null, removals: { by: string, seq: number | null }[], records?: string[] }} removal who removed the peer,
 *   each removal that stands, and the profiles that show it
 * @param {object | null} [onSocket] the socket the peer just spoke on, when it holds no channel yet
 * @returns {boolean} whether the notice is on its way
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
  const gated = isGated(channel.socket)
  // A socket that already replicates serves these profiles as it is, and costs no loan.
  const records = !gated || takeRemovalLoan(spaceId, profileKeyHex, removal) ? removal.records ?? [] : []
  const frame = JSON.stringify({ type: PEER_FRAME.MEMBERSHIP_REMOVED, ...topic, ...controlSenderFields(), by: removal.by, removals: removal.removals.map(({ by, seq }) => ({ by, seq })), records })
  const send = () => {
    try {
      channel.handler.send(frame)
      return true
    } catch {
      sent.delete(spaceId)
      return false
    }
  }
  // Claimed before the loan is made: the peer's next announcement must not start a second one.
  sent.set(spaceId, Date.now())
  if (!records.length || !gated) return send()
  const holdMs = Math.min(2 * (records.length + 1) * peerReadTimeoutMs(), REMOVAL_LOAN_MAX_MS)
  lendPeerCores(channel.socket, records, holdMs).then(send, () => sent.delete(spaceId))
  return true
}
