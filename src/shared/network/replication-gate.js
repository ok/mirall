// Core replication on a control socket waits for membership: a socket replicates only once it
// carries a peer admitted to a space we share, or one we exchanged a membership grant with. A socket
// is never handed to the store. The gate answers each ask for a core itself and offers the cores we
// are reading, so what a socket is served is decided here, core by core.
//
// A space's catalog reaches only a socket that carries a member of that space. A catalog key is
// self-asserted, so several spaces can name one core: it is then served only where every one of
// them has a member, which lets a false claim narrow who gets a core and never widen it. A core no
// space names (a profile, which carries the membership records) is served to every admitted
// socket. A refusal is silent: to the asker it is a core we do not hold, so membership cannot be
// probed. When a peer stops being in a space, that space's catalogs are taken off its socket and
// everything else on it keeps flowing.
//
// Protomux rejects a channel the remote opens before anything is paired for it, and the remote does
// not ask again until its core next turns downloading. So an ask we do not answer, before admission
// or for a space its peer is not in yet, is remembered and offered from our side once the socket
// may have the core; the remote's own per-core pairing answers that open.
import Hypercore from 'hypercore'
import Protomux from 'protomux'
import b4a from 'b4a'
import { createLogger } from '../core/logger.js'
import { mapLimit } from '../core/concurrency.js'
import { createTimers } from '../core/timers.js'
import { socketCarriesMemberOf, socketToPeers } from './swarm-registries.js'
import { spacesOfCore } from '../shares/catalog-spaces.js'

const log = createLogger('replication-gate')

// A peer asks for every core it is downloading when it attaches, across all its spaces, so the bound
// covers a large working set while keeping a stranger from growing the set without limit.
const MAX_EARLY_ASKS = 1024
const OFFERS_IN_FLIGHT = 8
const HEX64 = /^[0-9a-f]{64}$/i

// socket → hex discovery keys asked for before admission. Present only while the socket is gated.
const earlyAsks = new WeakMap()

// socket → hex discovery keys an admitted socket asked for and may not have yet.
const unanswered = new WeakMap()

// The admitted sockets: a core we start reading is offered on each one that may have it.
const admitted = new Set()
// Stores whose cores already report their turn to downloading here. A core is chained once, so a
// store that outlives a reset is not watched again.
const watchedStores = new WeakSet()

let currentStore = () => null
let timers = createTimers()

export function initReplicationGate(deps) {
  currentStore = deps.getStore
}

export function resetReplicationGate() {
  currentStore = () => null
  admitted.clear()
  timers.close()
  timers = createTimers()
}

export function gateReplication(socket) {
  const asked = new Set()
  earlyAsks.set(socket, asked)
  Hypercore.createProtocolStream(socket, {
    ondiscoverykey(discoveryKey) {
      remember(asked, b4a.toString(discoveryKey, 'hex'))
    },
  })
}

function remember(asked, discoveryKeyHex) {
  if (asked.size < MAX_EARLY_ASKS) asked.add(discoveryKeyHex)
  else if (!asked.has(discoveryKeyHex)) log.debug('an ask past the cap is not offered back later')
}

function mayServe(socket, discoveryKeyHex) {
  return spacesOfCore(discoveryKeyHex).every((spaceId) => socketCarriesMemberOf(socket, spaceId))
}

// Admits a gated socket. Called again for an admitted one, when its peer has joined us in another
// space, it serves what the socket may have since then.
/**
 * @param {object} socket
 * @returns {boolean} whether this call admitted the socket
 */
export function replicateOn(socket) {
  if (admitted.has(socket)) {
    const live = currentStore()
    if (live && !live.closing) serveAllowed(live, socket)
    return false
  }
  const asked = earlyAsks.get(socket)
  // An admitted socket is forgotten only on its 'close', which a socket already closing has emitted
  // or is about to: attaching it now would keep its mux for good.
  if (!asked || socket.destroying || socket.destroyed) return false
  const store = currentStore()
  if (!store || store.closing) return false
  earlyAsks.delete(socket)
  try {
    attachSelectively(store, socket, asked)
  } catch (err) {
    log.warn('replication attach failed:', err.message)
    return false
  }
  return true
}

// What the store's own replicate does for a stream, kept here so that each core reaches the socket
// through this module: the remote's ask for a core is answered, the cores we are reading are offered
// now, and one we start reading later is offered then. Rests on corestore and hypercore internals
// (see "Replication gate" in .claude/solution-architecture.md).
function attachSelectively(store, socket, asked) {
  const mux = socket.userData
  Hypercore.createProtocolStream(socket, {
    // Protomux rejects the remote's channel unless the core is paired by the time the handler
    // returns, or by the time the promise it returns settles.
    ondiscoverykey(discoveryKey) {
      if (store.closing) return
      const discoveryKeyHex = b4a.toString(discoveryKey, 'hex')
      if (!mayServe(socket, discoveryKeyHex)) return remember(asked, discoveryKeyHex)
      return store._attachMaybe(mux, discoveryKey)
    },
  })
  offerLaterReads(store)
  unanswered.set(socket, asked)
  admitted.add(socket)
  socket.once('close', () => admitted.delete(socket))
  serveAllowed(store, socket)
}

// Everything the socket may have and does not have yet: the cores we are reading, and the cores it
// asked for.
function serveAllowed(store, socket) {
  const mux = socket.userData
  mux.cork()
  for (const core of store.cores) {
    if (core.opened && core.replicator.downloading) offerOn(socket, core)
  }
  socket.opened.then(() => mux.uncork())
  const asked = unanswered.get(socket)
  const allowed = [...asked].filter((hex) => mayServe(socket, hex))
  for (const hex of allowed) asked.delete(hex)
  mapLimit(allowed, OFFERS_IN_FLIGHT, (hex) => offerCore(socket, hex))
    .catch((err) => log.debug('offer of an asked core failed:', err.message))
}

// Takes off an admitted socket every core it may no longer have, for a peer that is no longer in a
// space with us. Hypercore has no call that stops one core on one connection: detaching only
// unpairs, so the core's channels are closed here, found on the mux because a channel that is still
// opening has no peer yet. A core attached in this same turn gets its channel only once the wait
// for the socket's open has run, so the channels are closed again after it. What is taken off is
// remembered as asked for, and offered again if the peer comes back into the space.
/** @param {object} socket */
export function withdrawOn(socket) {
  const store = currentStore()
  if (!store || !admitted.has(socket)) return
  const mux = socket.userData
  const refused = new Set()
  for (const core of store.cores) {
    if (core.discoveryKey === null) continue
    const discoveryKeyHex = b4a.toString(core.discoveryKey, 'hex')
    if (mayServe(socket, discoveryKeyHex)) continue
    if (core.replicator.attached(mux)) remember(unanswered.get(socket), discoveryKeyHex)
    core.replicator.detachFrom(mux)
    refused.add(core)
  }
  if (refused.size === 0) return
  closeChannelsOf(refused, mux)
  socket.opened.then(() => {
    const still = [...refused].filter((core) => !core.replicator.attached(mux) && !mayServe(socket, b4a.toString(core.discoveryKey, 'hex')))
    closeChannelsOf(new Set(still), mux)
  })
}

function closeChannelsOf(cores, mux) {
  const replicators = new Set([...cores].map((core) => core.replicator))
  for (const channel of [...mux]) {
    if (replicators.has(channel.userData?.replicator)) channel.close()
  }
}

// A core whose discovery key is not known yet is not offered: nothing says which space it is of.
function offerOn(socket, core) {
  const mux = socket.userData
  if (core.discoveryKey === null || core.replicator.attached(mux)) return
  if (mayServe(socket, b4a.toString(core.discoveryKey, 'hex'))) core.replicator.attachTo(mux)
}

// A core turns downloading when its first reader opens, which is the only signal that we want it
// from our peers. The store calls a watcher as it creates a core, before the core opens: chained any
// later, the hook misses that first turn.
function offerLaterReads(store) {
  if (watchedStores.has(store)) return
  watchedStores.add(store)
  const chain = (core) => {
    const inner = core.replicator.ondownloading
    core.replicator.ondownloading = () => {
      inner?.()
      for (const socket of admitted) offerOn(socket, core)
    }
  }
  for (const core of store.cores) chain(core)
  store.watch(chain)
}

async function offerCore(socket, discoveryKeyHex) {
  const core = await attachCore(socket, { discoveryKey: b4a.from(discoveryKeyHex, 'hex') })
  await core?.close().catch((err) => log.debug('offer session close failed:', err.message))
}

// One peer's own core over that peer's own socket, before the socket replicates anything else: the
// only core this lets the socket read from us is the one its peer wrote. The caller closes the
// returned session; the core stays attached while its channel is open.
/**
 * @param {object} socket
 * @param {string} profileKeyHex
 */
export async function attachPeerCore(socket, profileKeyHex) {
  if (!HEX64.test(profileKeyHex)) return null
  return attachCore(socket, { key: b4a.from(profileKeyHex, 'hex') })
}

// One peer's own core on a socket that replicates nothing yet, held until the socket closes, for a
// peer that has to read it before either side admits the other. An admitted socket is served a
// profile without it.
export async function holdPeerCore(socket, profileKeyHex) {
  if (!earlyAsks.has(socket)) return false
  const core = await attachPeerCore(socket, profileKeyHex)
  if (!core) return false
  const release = () => core.close().catch((err) => log.debug('held core close failed:', err.message))
  if (socket.destroyed) release()
  else socket.once('close', release)
  return true
}

// Whether the socket replicates nothing yet: its peer reads from us only what is lent to it.
/** @param {object} socket */
export function isGated(socket) {
  return earlyAsks.has(socket)
}

// Peers' own cores on a socket that replicates nothing yet, for `holdMs`: long enough for its peer to
// read them once, not to follow them. A core another session keeps open stays served after its lent
// session closes, so the window ends by closing the socket unless it was admitted meanwhile. An
// admitted socket reads a profile without it.
export async function lendPeerCores(socket, profileKeysHex, holdMs) {
  if (!earlyAsks.has(socket)) return
  const cores = (await Promise.all(profileKeysHex.map((key) => attachPeerCore(socket, key)))).filter((core) => core !== null)
  const release = () => {
    for (const core of cores) core.close().catch((err) => log.debug('lent core close failed:', err.message))
  }
  if (socket.destroyed) return release()
  const onClose = () => {
    timers.clear(expiry)
    release()
  }
  const expiry = timers.setTimeout(() => {
    socket.off('close', onClose)
    release()
    closeIfUnadmitted(socket)
  }, holdMs)
  socket.once('close', onClose)
}

// An inactive session, so the core turns downloading only for a reader that wants it and is not
// pushed to every other replicating stream. It attaches to the mux gateReplication gave the socket,
// and only once the session opened: attaching one that failed would destroy the mux. No caller
// reaches a socket with a core the socket may not have.
async function attachCore(socket, opts) {
  const mux = socket.userData
  const store = currentStore()
  if (!store || !Protomux.isProtomux(mux) || socket.destroying || socket.destroyed) return null
  const core = store.get({ ...opts, active: false })
  try {
    await core.ready()
  } catch (err) {
    log.debug('core not attached:', err.message)
    await core.close().catch(() => {})
    return null
  }
  if (!mayServe(socket, b4a.toString(core.discoveryKey, 'hex'))) {
    await core.close().catch(() => {})
    return null
  }
  core.replicate(mux)
  return core
}

// Closing is the only way to stop a socket replicating. A parked knock on the same socket is no
// exception: it knocks again on the reconnect, and keeping the socket for it would let a leaver keep
// replicating by knocking.
/** @param {object} socket */
export function closeIfUnadmitted(socket) {
  if (!socketToPeers.has(socket)) socket.destroy()
}
