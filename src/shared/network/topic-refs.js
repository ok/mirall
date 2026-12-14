// How a peer frame names a space. A frame carries `topicRef` (deriveTopicRef under the sender's
// Noise key), never the topic, and the receiver matches it against the topics it holds. A frame that
// names a space by its bearer topic names nothing, and a socket that has not named a space yet is
// sent only its ref.
//
// Everything here is per socket and held in WeakMaps: the Noise keys refs are derived under are the
// socket's own, so the state goes when the socket does and a swarm restart starts from nothing.
import { deriveTopicRef, isHex64 } from './handshake-guard.js'
import { spaceTopics } from './swarm-registries.js'

const ownRefs = new WeakMap()      // socket → Map<spaceId, our ref under socket.publicKey>
const remoteRefs = new WeakMap()   // socket → Map<spaceId, the remote's ref under socket.remotePublicKey>
const provenSpaces = new WeakMap()    // socket → Set<spaceId> it named in a form we matched

function memoRef(memo, socket, noiseKey, spaceId, topicHex) {
  let refs = memo.get(socket)
  if (!refs) memo.set(socket, (refs = new Map()))
  let ref = refs.get(spaceId)
  if (!ref) refs.set(spaceId, (ref = deriveTopicRef(topicHex, noiseKey)))
  return ref
}

/**
 * The field that names spaceId on a frame sent over socket; null when we hold no topic for it.
 * @param {{ publicKey?: Uint8Array | null }} socket
 * @param {string} spaceId
 * @param {string} [topicHex]
 * @returns {{ topicRef: string } | null}
 */
export function topicField(socket, spaceId, topicHex = spaceTopics.get(spaceId)) {
  if (!topicHex || !socket.publicKey) return null
  return { topicRef: memoRef(ownRefs, socket, socket.publicKey, spaceId, topicHex) }
}

/**
 * The space a frame received on socket names among `topics`, matched by its topicRef.
 * @param {{ topicRef?: string }} msg
 * @param {{ remotePublicKey?: Uint8Array | null }} socket
 * @param {Iterable<[string, string]>} [topics]
 * @returns {{ spaceId: string } | null}
 */
export function frameSpace(msg, socket, topics = spaceTopics) {
  const remoteKey = socket.remotePublicKey
  if (!remoteKey || !isHex64(msg.topicRef)) return null
  for (const [spaceId, topicHex] of topics) {
    if (memoRef(remoteRefs, socket, remoteKey, spaceId, topicHex) === msg.topicRef) return { spaceId }
  }
  return null
}

// A socket proves a space by naming it in a form only a holder of the topic can produce. True the
// first time socket proves spaceId.
export function noteSpaceProven(socket, spaceId) {
  let spaces = provenSpaces.get(socket)
  if (!spaces) provenSpaces.set(socket, (spaces = new Set()))
  if (spaces.has(spaceId)) return false
  spaces.add(spaceId)
  return true
}

export function hasProvenSpace(socket, spaceId) {
  return provenSpaces.get(socket)?.has(spaceId) ?? false
}
