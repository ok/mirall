// The single, process-global HyperOverlayV2 instance. Content addressing is
// global by hash, so ONE instance (not per-space) avoids per-space core blow-up;
// it gets its own stable Corestore namespace. This module owns the instance
// lifecycle (initOverlay / attachOverlay / teardownOverlay) and wires the serve gate
// (makeServeAuthorizer in overlay-authorize.js) to the real socket-auth, membership and
// rate-limit collaborators (see .claude/solution-architecture.md, "Serve authorization").
import { countUploaded } from '../transfer-rates.js'
import { HyperOverlayV2 } from './engine/overlay-v2.js'
import { contentHashOf } from './engine/content-path.js'
import { getJournalDir } from './overlay-journals.js'
import { OVERLAY_NAMESPACE, OVERLAY_NAMESPACE_ENC } from './overlay-namespaces.js'
import { serveIndex } from './overlay-serve-index.js'
import { makeServeAuthorizer, makeHolderAuthorizer, SECURITY_DENIALS } from './overlay-authorize.js'
import { recordServeDenial, resetServeDenialAudit } from './serve-denial-audit.js'
import { onServeStart as ledgerServeStart, onChunkServed as ledgerChunkServed, onServeEnd as ledgerServeEnd, onServeControl as ledgerServeControl, onServeBaseline as ledgerServeBaseline } from '../serve-ledger.js'
import { getStore, hasMasterSecret, overlayIndexEncryptionKey } from '../../core/store.js'
import { PARTIAL_SUFFIX } from '../partial-suffix.js'
import { applySocketBuffers } from '../socket-buffers.js'
import { attachPathCheck, resetPathCheck } from '../path-check.js'
import b4a from 'b4a'
import os from 'bare-os'
import { getLocalPublicKeyHex } from '../../spaces/profile.js'
import { isApprovedMember } from '../../network/handshake-apply.js'
import { connectedPeers } from '../../network/swarm-registries.js'
import { contentSenderAuthorizedOnSocket, contentSocketAuthenticated } from '../../network/content-swarm.js'
import { createServePacer } from './serve-pacer.js'
import { getOverlayServeLimit, getBandwidthLimits, getServeChunkMapCacheBytes, getTransferLevers } from '../../core/runtime-config.js'
import { createBandwidthLimiter } from '../bandwidth-limiter.js'
import { createChunkMapCache } from '../chunk-map-cache.js'
import { createLogger } from '../../core/logger.js'
import { traceEvent, traceConnection } from '../trace/trace-sink.js'
import { TRACE_EVENTS } from '../trace/trace-record.js'

const log = createLogger('overlay')

// Where the prepare pass hashes on threads. A platform joins once the threaded pass has produced
// the worker-thread pass's result there and measured faster; elsewhere the pass stays on the
// worker thread.
const HASH_THREAD_PLATFORMS = new Set(['darwin', 'win32', 'linux'])
// Where a received file is checked on a thread of its own, under the same rule: the same accepted
// and refused chunks, partial file and journal as on the worker thread, and less of the worker
// thread per gigabyte received, shown on that platform.
const RECEIVE_THREAD_PLATFORMS = new Set(['darwin', 'win32', 'linux'])

// Encrypt only when M is available. Insecure/headless mode (no KEK ⇒ no M) stays
// on the plaintext generation with no key — never key a core we can't reopen.
function useEncryptedOverlay() {
  return hasMasterSecret()
}

// Discovery keys of the overlay's live local cores, so the leftover scan treats them
// as wanted. Empty when the overlay isn't up — the classifier's positive file-index
// detection protects them regardless.
export async function getOverlayLocalDiscoveryKeys() {
  const cores = getOverlay()?.localCores() ?? []
  const dks = []
  for (const core of cores) { try { await core.ready(); dks.push(b4a.toString(core.discoveryKey, 'hex')) } catch {} }
  return dks
}

// Logical on-disk size of the overlay index (chunk maps + version marker).
export async function getOverlayLocalByteLength() {
  const cores = getOverlay()?.localCores() ?? []
  let bytes = 0
  for (const core of cores) { try { await core.ready(); bytes += core.byteLength } catch {} }
  return bytes
}

let overlay = null
let serveLimiter = null
// Module-scoped so teardownOverlay can destroy them: each owns a live timer while a
// transfer is parked on it.
let uploadLimiter = null
let downloadLimiter = null
// overlay protocol peer → swarm socket, captured at attach. The authorizer maps
// a content-request's peer back to the socket the handshake authenticated on.
const peerSocket = new WeakMap()

// Short remote Noise key for log lines; attachOverlay records the socket before onopen fires.
function noiseKeyLabel(peer) {
  const key = peerSocket.get(peer)?.remotePublicKey
  return key ? b4a.toString(key, 'hex').slice(0, 16) + '...' : 'unknown'
}

export function getOverlay() {
  return overlay
}

// The swarm socket an overlay protocol peer rides, or null once it is gone.
export function socketOfOverlayPeer(peer) {
  return peerSocket.get(peer) ?? null
}

export async function initOverlay() {
  if (overlay) return overlay
  serveLimiter = createServePacer(getOverlayServeLimit())
  // Rates are read per call, so a settings change reaches in-flight transfers without
  // rebuilding anything.
  // A sub-floor cap is raised to the floor. The Network settings screen clamps to the same
  // value on commit, so this only fires for a caller with no UI — a hand-edited config, or
  // the daemon — where an unexplained 4x discrepancy is otherwise very hard to diagnose.
  const warnClamped = (dir) => (requested, effective) =>
    log.warn(`${dir} cap ${requested} B/s is below the ${effective} B/s floor — using the floor`)
  uploadLimiter = createBandwidthLimiter(() => getBandwidthLimits().upload, { onClamp: warnClamped('upload') })
  downloadLimiter = createBandwidthLimiter(() => getBandwidthLimits().download, { onClamp: warnClamped('download') })
  // The overlay channel rides the content connection, so serve authorization keys on that
  // socket's content-hello.
  const socketAuthorized = contentSenderAuthorizedOnSocket
  // A denial must stay observationally identical to "I don't hold it" TO THE REQUESTER, so
  // membership cannot be probed. Recording it locally does not weaken that — the audit log never
  // goes on the wire — and a refused content request is exactly the "unauthorized access attempt"
  // line an audit trail exists for. Do not "simplify" this away.
  //
  // Only a SECURITY denial is recorded: a rate-limited request is flow control mid-transfer, a
  // missing socket is a teardown race, and a hash we advertise nowhere is a requester asking a
  // peer it is connected to — recording those is one identical row per file of an ordinary mirror.
  const serveAuthorizer = makeServeAuthorizer({
    peerSocket, socketAuthorized, isApprovedMember, serveLimiter, serveIndex,
    onDeny: (reason, ctx) => {
      if (!SECURITY_DENIALS.has(reason)) return
      recordServeDenial(reason, ctx)
    },
  })
  const holderAuthorizer = makeHolderAuthorizer({ peerSocket, socketAuthorized })
  const enc = useEncryptedOverlay()
  overlay = new HyperOverlayV2(getStore(), {
    namespace: enc ? OVERLAY_NAMESPACE_ENC : OVERLAY_NAMESPACE,
    indexEncryptionKey: enc ? overlayIndexEncryptionKey() : null,
    // App-private receive journals (resume snapshots) — sibling of the Corestore,
    // never in the user's downloads folder.
    journalDir: getJournalDir(),
    partialSuffix: PARTIAL_SUFFIX,
    localProfileKey: getLocalPublicKeyHex(), // stamped on outbound content-requests (msg.from)
    serveAuthorizer,                          // gates every inbound content-request
    holderAuthorizer,                         // picks which peers an outbound content-request goes to
    // Sender-side download indicator: the protocol serves by synthetic path
    // 'content:<hash>'; strip it to the hash the serve ledger resolves to a file.
    onServeStart: ({ from, path, total, peer }) => {
      traceEvent(TRACE_EVENTS.SERVE_START, { peer })
      ledgerServeStart({ from, contentHash: contentHashOf(path), total, inSpace: (spaceId) => !!connectedPeers.get(from)?.spaces.has(spaceId) })
    },
    onChunkServe: ({ from, path, bytes }) => {
      countUploaded(bytes)
      ledgerChunkServed({ from, contentHash: contentHashOf(path), bytes })
    },
    onServeEnd: ({ from, path, peer }) => {
      traceEvent(TRACE_EVENTS.SERVE_END, { peer })
      ledgerServeEnd({ from, contentHash: contentHashOf(path) })
    },
    // pause → relabel; stop → drop. Resume rides a fresh content-request → onServeStart.
    onServeControl: ({ from, path, state }) => ledgerServeControl({ from, contentHash: contentHashOf(path), state }),
    // Resume baseline: the downloader's true on-disk have-bytes raise its ledger row.
    onServeProgress: ({ from, path, have }) => ledgerServeBaseline({ from, contentHash: contentHashOf(path), have }),
    uploadLimiter,
    downloadLimiter,
    // The engine's own events (a holder handing chunks back, the watchdog, an abandoned drain
    // wait) carry the kind as the trace names it.
    onTrace: traceEvent,
    // A test run file's sizing; absent in every other run, and the engine then keeps its own.
    fetchCap: getTransferLevers().inflightCap,
    memStashBytes: getTransferLevers().stashBytes,
    hashThreads: HASH_THREAD_PLATFORMS.has(os.platform()),
    onHashThreadsUnavailable: ({ reason, retry }) =>
      log.warn(`hash threads unavailable (${reason}) — preparing on the worker thread${retry ? '' : ' from now on'}`),
    receiveThread: RECEIVE_THREAD_PLATFORMS.has(os.platform()),
    onReceiveThreadUnavailable: ({ reason, retry }) =>
      log.warn(`receive thread unavailable (${reason}) — checking on the worker thread${retry ? '' : ' from now on'}`),
    deferDrain: getTransferLevers().deferDrain,
    // Decoded chunk maps, shared by every serve loop and bounded by bytes; cleared by the
    // index on close, so nothing to tear down here. 0 disables it (runtime-config).
    chunkMapCache: createChunkMapCache({ maxBytes: getServeChunkMapCacheBytes() }),
    // The remote's overlay protocol version, announced in the channel handshake. Below the minimum
    // the protocol closes that channel only — socket, control channel and replication stay up.
    // No minVersion is passed, so nothing in the field is refused and onPeerRejected is unreachable
    // in every shipping configuration — deliberately: the first release that drops a message slot
    // or changes a codec only has to raise the constant. Not dead code.
    onPeerOpen: ({ peer, version, capabilities }) =>
      log.debug(`peer ${noiseKeyLabel(peer)} overlay v${version} caps=0x${capabilities.toString(16)}`),
    onPeerRejected: ({ peer, version, minVersion }) =>
      log.warn(`peer ${noiseKeyLabel(peer)} overlay v${version} is below the minimum v${minVersion} — content channel closed`),
  })
  await overlay.ready() // builds the protocol and index cores; REQUIRED before attach
  log.info('instance ready')
  return overlay
}

/**
 * Bind this swarm connection to the overlay protocol. Called SYNCHRONOUSLY inside
 * swarm.on('connection'): protomux will not pair a channel opened after the remote's. The channel
 * never serves an unauthenticated peer: the serve authorizer reads `peerSocket` + `socketAuthorized`,
 * both empty until the connection's handshake (mirall/handshake or mirall/content-hello)
 * authenticates the sender on this socket.
 */
export function attachOverlay(mux, socket) {
  if (!overlay) return
  const peer = overlay.attachProtocol(mux) // protocol 'hyper-overlay/v2' on the SAME mux as mirall/handshake
  if (!peer) return
  peerSocket.set(peer, socket)
  applySocketBuffers(socket.rawStream, getTransferLevers())
  attachPathCheck(mux, socket, () => contentSocketAuthenticated(socket))
  traceConnection(socket)
}

// Stop serving the content this space advertises. The serve grant is cached per (peer, hash) at
// request time, so a departure has to revoke it ACTIVELY — un-announcing the topic and dropping
// the control socket leaves the content socket happily streaming the bytes of a space the peer is
// no longer in. Must run BEFORE the catalog purge: it resolves hash → spaces through serveIndex,
// which the purge empties.
//
// `onlyFrom` scopes it to ONE requester, and is required when a peer left a space we are still in:
// without it we would also revoke the grants of every other member still legitimately downloading
// from us. Omit it only when WE are the one leaving — then nobody is entitled to the space's bytes.
export function revokeServesForSpace(spaceId, onlyFrom = null) {
  if (!overlay) return 0
  return overlay.revokeServes(({ contentHash, from }) => {
    if (!contentHash) return false
    if (onlyFrom && from !== onlyFrom) return false
    // Revoke only when the leaving space is the SOLE advertiser of this hash. Content is
    // deduplicated by hash, so the same bytes can be shared by another space we remain in — those
    // grants must survive (the epoch re-auth drops them only for a peer the live gate no longer
    // approves), or a leave would cut off co-members still legitimately pulling the hash elsewhere.
    let advertisedHere = false
    for (const s of serveIndex.spacesFor(contentHash)) {
      if (s !== spaceId) return false
      advertisedHere = true
    }
    return advertisedHere
  })
}

// Any membership mutation (member removed, approval revoked, leave applied) invalidates the
// cached grants: the next chunk request re-runs the real gate instead of trusting a decision
// taken before the change.
export function bumpServeEpoch() {
  overlay?.bumpServeEpoch()
}

export async function teardownOverlay() {
  try {
    await overlay?.close()
  } finally {
    overlay = null
    serveLimiter?.destroy()
    serveLimiter = null
    // The bandwidth limiters own a live (deliberately non-unref'd) timer whenever a
    // transfer is parked on them, and resolve anything still awaiting take() on destroy.
    // Leaving them behind keeps that timer alive past teardown.
    for (const limiter of [uploadLimiter, downloadLimiter]) {
      try { limiter?.destroy() } catch {}
    }
    uploadLimiter = null
    downloadLimiter = null
    resetServeDenialAudit()
    resetPathCheck()
  }
}
