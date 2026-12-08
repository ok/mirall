// Joining and leaving a space's Hyperswarm topic, and evicting that space's peers when we leave it.
import b4a from 'b4a'
/** @import { ReconnectResult } from '../contract/responses.js' */
import { getSpace } from '../spaces/space.js'
import { createLogger } from '../core/logger.js'
import { joinContentTopic, leaveContentTopic, destroyContentPeerSockets, destroyAllContentPeerSockets, clearContentForcedRelaying, refreshContentDiscoveries } from './content-swarm.js'
import { clearForcedRelaying } from './relay.js'
import { noteAnnounced } from './connectivity.js'
import { scheduleStatusEmit } from './network-status.js'
import { forgetSpaceConvergence } from './convergence-tick.js'
import { sendSingleHandshake } from './identity-frames.js'
import { forgetPeer } from './handshake-apply.js'
import { connectedPeers, spaceTopics, spaceDiscoveries, socketMsgHandlers, detachPeerFromSpace } from './swarm-registries.js'
import { memberWaits } from './share-wait.js'
import { adoptUnheldTopics } from './topic-refs.js'
import { withdrawOn } from './replication-gate.js'

const log = createLogger('space-topics')

const RECONNECT_THROTTLE_MS = 5000

let getSwarm = () => null
let lastReconnectAt = 0

export function initSpaceTopics(deps) {
  getSwarm = deps.getSwarm
  // The throttle belongs to the swarm being wired, not to the process: a swarm that restarts owes
  // the user a reconnect it can act on, not one refused by the last generation's clock.
  lastReconnectAt = 0
}

export async function joinSpaceTopic(spaceId) {
  const space = await getSpace(spaceId)
  if (!space) return
  const topicHex = space.topic
  const topic = b4a.from(topicHex, 'hex')

  spaceTopics.set(spaceId, topicHex)
  log.info('joining topic for space', spaceId, '(' + topicHex.slice(0, 16) + '...)')

  const discovery = getSwarm().join(topic, { server: true, client: true })
  spaceDiscoveries.set(spaceId, discovery)
  joinContentTopic(spaceId, topicHex) // no-op unless the content plane is active
  discovery.flushed().then(
    () => {
      noteAnnounced()
      log.info('topic flushed — discoverable:', spaceId)
    },
    (err) => log.error('topic flush error:', spaceId, err.message)
  )
  scheduleStatusEmit()

  // Hyperswarm reuses existing sockets, so no connection event fires for them: handshake the new
  // space to every already-connected peer explicitly.
  if (socketMsgHandlers.size > 0) {
    adoptUnheldTopics(spaceId, topicHex)
    log.info('sending new space handshake to', socketMsgHandlers.size, 'existing connections')
    for (const [sock, handler] of socketMsgHandlers) {
      sendSingleHandshake(sock, handler, spaceId).catch((err) => log.debug('join handshake failed:', err.message))
    }
  }
}

export async function leaveSpaceTopic(spaceId) {
  const space = await getSpace(spaceId)
  if (!space) return
  const topic = b4a.from(space.topic, 'hex')
  await getSwarm().leave(topic)
  spaceTopics.delete(spaceId)
  spaceDiscoveries.delete(spaceId)
  try { await leaveContentTopic(spaceId) } catch {} // no-op unless the content plane is active
  // The announce ledger self-prunes the left space on its next drain (status resolves null →
  // settled); the tick's per-space escalation state has to be dropped explicitly.
  forgetSpaceConvergence(spaceId)
  log.info('left topic for space', spaceId)
  scheduleStatusEmit()
}

// End the live connections, then re-announce.
//
// Both halves are needed and neither is sufficient. Refreshing discovery fixes an announce that went
// stale, but a peer we are already connected to is never re-dialled, so a transport setting the user
// just changed — a relay above all — would keep missing exactly the connections they are watching.
// hyperswarm reads swarm.relayThrough per dial and hyperdht per inbound handshake, so the choice is
// made once, when the connection is built: dropping the socket is the only way to have it made again.
/** @param {{ now?: number }} [opts] @returns {Promise<ReconnectResult>} */
export async function reconnectAll({ now = Date.now() } = {}) {
  if (now - lastReconnectAt < RECONNECT_THROTTLE_MS) return { ok: false, throttled: true }
  lastReconnectAt = now
  const control = destroyControlPeerSockets()
  const content = destroyAllContentPeerSockets()
  clearForcedRelaying(getSwarm())
  clearContentForcedRelaying()
  log.info('reconnect: dropped', control, 'control and', content, 'content connections, refreshing', spaceDiscoveries.size, 'topics')
  for (const [spaceId, discovery] of spaceDiscoveries) {
    try {
      await discovery.refresh({ client: true, server: true })
      log.debug('refreshed discovery for', spaceId)
    } catch (err) {
      log.warn('refresh failed for', spaceId, err.message)
    }
  }
  try { await refreshContentDiscoveries() } catch {} // no-op unless the content plane is active
  scheduleStatusEmit()
  return { ok: true, control, content }
}

// Keyed by socket rather than by peer: socketMsgHandlers holds every control socket that opened the
// handshake channel, including one whose peer has not handshaked yet, and each socket's own close
// handler completes the teardown.
function destroyControlPeerSockets() {
  let dropped = 0
  for (const socket of [...socketMsgHandlers.keys()]) {
    try { socket.destroy() } catch {}
    dropped++
  }
  return dropped
}

// Detach every connected peer from this space; a peer left in no spaces has its socket dropped.
export function disconnectPeersFromSpace(spaceId) {
  memberWaits.forget({ spaceId })
  for (const [key, peer] of connectedPeers) {
    if (!peer.spaces.has(spaceId)) continue
    // A peer we still share another space with keeps its socket, without this space's catalogs.
    if (!detachPeerFromSpace(peer, spaceId)) {
      withdrawOn(peer.socket)
      continue
    }
    try { peer.socket.destroy() } catch {}
    // The overlay content channel rides the CONTENT socket, not this one. Dropping only the
    // control socket leaves the bulk plane serving a space we have just left.
    try { destroyContentPeerSockets(key) } catch {}
    // The close handler that follows finds this key already gone from connectedPeers and skips the
    // rest of its per-peer teardown, so finish it here.
    forgetPeer(key)
  }
}
