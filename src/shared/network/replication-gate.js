// Core replication on a control socket waits for membership: a socket replicates only once it
// carries a peer admitted to a space we share, or one we exchanged a membership grant with. A socket
// is never handed to the store. The gate answers each ask for a core itself and offers the cores we
// are reading, so what a socket is served is decided here, core by core. An admitted socket is
// served every core the store holds, and a socket stops replicating only by closing.
//
// Protomux rejects a channel the remote opens before anything is paired for it, and the remote does
// not ask again until its core next turns downloading. So the cores a socket asks for before
// admission are remembered and offered from our side once it is admitted; the remote's own per-core
// pairing answers that open.
import Hypercore from 'hypercore'
import Protomux from 'protomux'
import b4a from 'b4a'
import { createLogger } from '../core/logger.js'
import { mapLimit } from '../core/concurrency.js'
import { createTimers } from '../core/timers.js'
import { socketToPeers } from './swarm-registries.js'

const log = createLogger('replication-gate')

// A peer asks for every core it is downloading when it attaches, across all its spaces, so the bound
// covers a large working set while keeping a stranger from growing the set without limit.
const MAX_EARLY_ASKS = 1024
const OFFERS_IN_FLIGHT = 8
const HEX64 = /^[0-9a-f]{64}$/i

// socket → hex discovery keys asked for before admission. Present only while the socket is gated.
const earlyAsks = new WeakMap()

// Muxes of the admitted sockets: a core we start reading is offered on each of them.
const admittedMuxes = new Set()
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
  admittedMuxes.clear()
  timers.close()
  timers = createTimers()
}

export function gateReplication(socket) {
  const asked = new Set()
  let capped = false
  earlyAsks.set(socket, asked)
  Hypercore.createProtocolStream(socket, {
    ondiscoverykey(discoveryKey) {
      if (asked.size < MAX_EARLY_ASKS) {
        asked.add(b4a.toString(discoveryKey, 'hex'))
      } else if (!capped) {
        capped = true
        log.debug('early asks past the cap are not offered back on admission')
      }
    },
  })
}

/**
 * @param {object} socket
 * @returns {boolean}
 */
export function replicateOn(socket) {
  const asked = earlyAsks.get(socket)
  // An admitted socket is forgotten only on its 'close', which a socket already closing has emitted
  // or is about to: attaching it now would keep its mux for good.
  if (!asked || socket.destroying || socket.destroyed) return false
  const store = currentStore()
  if (!store || store.closing) return false
  earlyAsks.delete(socket)
  try {
    attachSelectively(store, socket)
  } catch (err) {
    log.warn('replication attach failed:', err.message)
    return false
  }
  mapLimit([...asked], OFFERS_IN_FLIGHT, (hex) => offerCore(socket, hex))
    .catch((err) => log.debug('early-ask offer failed:', err.message))
  return true
}

// What the store's own replicate does for a stream, kept here so that each core reaches the socket
// through this module: the remote's ask for a core is answered, the cores we are reading are offered
// now, and one we start reading later is offered then. Rests on corestore and hypercore internals
// (see "Replication gate" in .claude/solution-architecture.md).
function attachSelectively(store, socket) {
  const mux = socket.userData
  Hypercore.createProtocolStream(socket, {
    // Protomux rejects the remote's channel unless the core is paired by the time the handler
    // returns, or by the time the promise it returns settles.
    ondiscoverykey(discoveryKey) {
      if (store.closing) return
      return store._attachMaybe(mux, discoveryKey)
    },
  })
  offerLaterReads(store)
  admittedMuxes.add(mux)
  socket.once('close', () => admittedMuxes.delete(mux))
  mux.cork()
  for (const core of store.cores) {
    if (core.opened && core.replicator.downloading) offerOn(mux, core)
  }
  socket.opened.then(() => mux.uncork())
}

function offerOn(mux, core) {
  if (!core.replicator.attached(mux)) core.replicator.attachTo(mux)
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
      for (const mux of admittedMuxes) offerOn(mux, core)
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
// peer that has to read it before either side admits the other. An admitted socket is already served
// every core.
export async function holdPeerCore(socket, profileKeyHex) {
  if (!earlyAsks.has(socket)) return false
  const core = await attachPeerCore(socket, profileKeyHex)
  if (!core) return false
  const release = () => core.close().catch((err) => log.debug('held core close failed:', err.message))
  if (socket.destroyed) release()
  else socket.once('close', release)
  return true
}

// Peers' own cores on a socket that replicates nothing yet, for `holdMs`: long enough for its peer to
// read them once, not to follow them. A core another session keeps open stays served after its lent
// session closes, so the window ends by closing the socket unless it was admitted meanwhile. An
// admitted socket already reads every core.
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
// and only once the session opened: attaching one that failed would destroy the mux.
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
