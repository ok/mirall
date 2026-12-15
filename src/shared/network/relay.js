import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { decodeRelayKey } from './relay-ticket.js'

export { decodeRelayKey }

// One slot in, at most one key out. hyperdht's selectRelay handles arrays, functions and a
// bare key; a one-element array is the least invasive shape.
export function enabledRelayKeys(relay) {
  if (!relay || relay.enabled === false) return []
  const key = decodeRelayKey(relay.publicKey)
  return key ? [key] : []
}

// A private relay is installed only with the member identity it was minted for. While a new pinned
// identity waits on a restart the node still presents the old one, so every dial through the new
// relay would be refused instead of falling back to a direct connection. A node that booted with a
// member identity presents it on every relay dial, so it never installs an open relay, whether the
// person chose it or an organization locked it: an open relay must never see that identity.
export function installableRelay(relay, identityPending, identityPinned = false) {
  const waitsOnIdentity = identityPending && relay?.kind === 'private'
  const wouldShowIdentity = identityPinned && relay?.kind !== 'private'
  return waitsOnIdentity || wouldShowIdentity ? null : relay
}

// The key the relay matches in its firewall, and the only thing derived from a ticket seed.
// No seed means today's behaviour — a fresh random key per boot, which is the correct
// identity for an open relay: one that admits everyone has no business holding a durable
// name for us. hypercore-crypto.keyPair and hyperdht's own createKeyPair are the same
// sodium.crypto_sign_seed_keypair call, so a seeded pair is exactly the key the operator
// wrote to their roster when they minted the ticket.
export function relayIdentityKeyPair(seedHex) {
  if (typeof seedHex !== 'string' || !/^[0-9a-f]{64}$/.test(seedHex)) return crypto.keyPair()
  return crypto.keyPair(b4a.from(seedHex, 'hex'))
}

// Whether the relay in force needs another identity than the one this node booted with, and a new
// node would present it. A pinned node under an open relay owes a fresh key; an unpinned node whose
// private relay is back owes the member identity, but only while the seed is held to derive it. A
// person's own pending change owns its restart, which Settings offers.
export function identityRestartOwed({ relay, pinned, seedHeld, identityPending }) {
  if (identityPending || !relay) return false
  return pinned ? relay.kind !== 'private' : relay.kind === 'private' && seedHeld
}

// The member seed keys the DHT node only while the relay in force is private. Every relay the node
// dials sees that key, so under an open relay (an organization's locked one included) the seed is
// set aside and the node gets the fresh per-start key above. Overlay locks in place at start are
// read here; one that arrives or leaves while running takes effect at the next start.
export function memberSeedFor(seedHex, relay) {
  return relay?.kind === 'private' ? seedHex : null
}

// hyperswarm calls this per connection attempt (Hyperswarm._connect, passing
// peerInfo.forceRelaying) and hyperdht calls it on the announce path with no arguments
// (Server._addHandshake → selectRelay). The modes map onto its own semantics:
//   off    — no function at all, byte-identical to a build without relay support
//   always — every connection, the only honest way to TEST that a relay works
//   auto   — USE a relay after a punch fails or on a randomized NAT, and OFFER ours to
//            anyone who dials us (see below)
export function relayFunctionFor(keyBuffers, mode, onSelected, { offerable = true } = {}) {
  if (!Array.isArray(keyBuffers) || keyBuffers.length === 0) return null
  const select = () => {
    if (onSelected) onSelected()
    return keyBuffers
  }
  // `always` offers on the announce path too, so it needs the same guard as `auto` below — a
  // private relay must not be handed to a peer that cannot be admitted to it. Withholding costs
  // nothing between members: hyperdht relays the connection if EITHER side supplies a relay
  // (Server._addHandshake takes the relay branch on ours OR the remote payload's), and a private
  // relay only works when both ends are members anyway.
  if (mode === 'always') return (force) => (force === undefined && !offerable ? null : select())
  if (mode === 'auto') {
    return (force, swarm) => {
      // `force === undefined` IS the announce path: Server._addHandshake calls selectRelay with no
      // arguments, while every dial passes peerInfo.forceRelaying (a boolean from the PeerInfo
      // constructor). A calling convention, not an API — the unit test pins both shapes.
      // Offering costs nothing on a healthy link (the handshake returns before touching the relay
      // when the direct path works) and lets a peer with no relay of its own adopt OURS straight
      // out of the handshake payload (relayConnection in hyperdht's connect.js).
      //
      // A PRIVATE relay is not offerable: it admits only its roster, so a stranger who adopts this
      // key gets a handshake refusal it cannot tell from the relay being down, and the operator
      // sees noise in their refusal counter. Offering a path guaranteed to fail is worse than not
      // offering.
      //
      // Not `select()`: the offer is not a selection, and counting it would make relaying.selected
      // climb on every inbound connection; hyperdht's own stats.relaying.attempts
      // (Server._relayConnection) counts the ones taken up.
      if (force === undefined) return offerable ? keyBuffers : null
      return force || swarm?.dht?.randomized ? select() : null
    }
  }
  return null
}

// hyperswarm latches peerInfo.forceRelaying on a dial error it judges relay-worthy and never clears
// it, so a peer that once failed to punch keeps taking a relay for the life of the process. Cleared
// when the user asks for a reconnect, or the new connections would rebuild the state they left.
export function clearForcedRelaying(swarm) {
  if (!swarm?.peers) return 0
  let cleared = 0
  for (const peerInfo of swarm.peers.values()) {
    peerInfo.forceRelaying = false
    cleared++
  }
  return cleared
}
