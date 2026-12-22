// sources-unavailable: an owner tells the members of a space which of its sources it cannot read
// right now (owned folders whose root is gone, loose files whose folder is gone), so a member shows
// those files as unavailable instead of offering a download the owner would never serve.
//
// Ephemeral like presence. The frame is a full snapshot, re-announced on every change and after
// every handshake, never replicated: a member keeps the newest it heard from each owner and needs no
// rule for clearing a stale claim, because the next snapshot replaces it. `seq` orders snapshots
// across the sockets one owner may hold open, and a clock-based one still orders across a restart.
//
// A claim speaks only for the sender's own shares and files: it is stored under the authenticated
// sender and only consulted for that owner's rows, so a member cannot mark someone else's file.
import b4a from 'b4a'
import { PEER_FRAME } from '../contract/peer-frames.js'
import { MOUNT_STATUS } from '../contract/statuses.js'
import { getProfileKey } from '../spaces/profile.js'
import { listOwnedMounts } from '../folders/mount-store.js'
import { LOOSE_SHARE_ID } from '../transfer/transfer-id.js'
import { connectedPeers, authorizedOn, broadcastToSpace, safeSend, socketMsgHandlers, spaceTopics } from './swarm-registries.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('source-availability')

// The frame cap is 64 KiB. Names past this budget are left out: those files read Available to a
// member, and a download of one is refused by the owner as before. Bounded so a snapshot can never
// cost the owner its control channel.
const NAMES_BUDGET_BYTES = 32 * 1024
const MAX_WIRE_NAMES = 4096
const MAX_NAME_LENGTH = 4096

let getIpc = () => null
let onSourceBack = () => {}
// Which loose files of a space the owner cannot read. Handed in by the overlay runtime rather than
// imported: the loose publisher reaches the swarm, and the swarm reaches this module.
/** @type {(spaceId: string) => Set<string>} */
let looseUnavailablePaths = () => new Set()
let lastSeq = 0
// spaceId -> the snapshot every connected member holds, so an unchanged one is not re-sent. Forgotten
// once a member may hold another: a change nobody was there to hear, or a handshake told a newer one.
const lastSent = new Map()
// ownerKey -> Map<spaceId, { seq, shares: Set<shareId>, loose: Set<relPath> }>
const claims = new Map()

/** @param {{ getIpc: () => any, onSourceBack: (ownerKey: string, spaceId: string) => void }} deps */
export function initSourceAvailability(deps) {
  getIpc = deps.getIpc
  onSourceBack = deps.onSourceBack
}

/** @param {(spaceId: string) => Set<string>} reader */
export function setLooseUnavailableReader(reader) {
  looseUnavailablePaths = reader
}

export function resetSourceAvailability() {
  lastSent.clear()
  claims.clear()
}

// === Owner side ===

async function snapshotFor(spaceId) {
  const shares = (await listOwnedMounts())
    .filter((m) => m.spaceId === spaceId && m.status === MOUNT_STATUS.MOUNT_POINT_GONE)
    .map((m) => m.shareId)
    .sort()
  const loose = []
  let budget = NAMES_BUDGET_BYTES
  for (const relPath of [...looseUnavailablePaths(spaceId)].sort()) {
    budget -= relPath.length + 3
    if (budget < 0 || loose.length >= MAX_WIRE_NAMES) {
      log.warn('sources-unavailable snapshot truncated for space', spaceId.slice(0, 8), 'at', loose.length, 'names')
      break
    }
    loose.push(relPath)
  }
  return { shares, loose }
}

function frameOf(spaceId, snapshot) {
  const self = getProfileKey()
  if (!self) return null
  lastSeq = Math.max(Date.now(), lastSeq + 1)
  return JSON.stringify({ type: PEER_FRAME.SOURCES_UNAVAILABLE, profileKey: b4a.toString(self, 'hex'), spaceId, seq: lastSeq, ...snapshot })
}

// Never throws: a source going away or coming back is reported where it happened, whatever the
// network makes of it.
export function announceSourcesUnavailable(spaceId) {
  if (socketMsgHandlers.size === 0) {
    lastSent.delete(spaceId)
    return
  }
  snapshotFor(spaceId).then((snapshot) => {
    const key = JSON.stringify(snapshot)
    if (lastSent.get(spaceId) === key) return
    const frame = frameOf(spaceId, snapshot)
    if (!frame) return
    lastSent.set(spaceId, key)
    broadcastToSpace(spaceId, frame)
  }).catch((err) => log.debug('sources-unavailable announce skipped:', err?.message || err))
}

// After a handshake, whatever the snapshot holds, empty included: it is what replaces a claim the
// member kept from before a restart or a reconnect.
export function sendSourcesUnavailableTo(personKey, spaceId) {
  snapshotFor(spaceId).then((snapshot) => {
    const peer = connectedPeers.get(personKey)
    if (!peer?.spaces.has(spaceId)) return
    const frame = frameOf(spaceId, snapshot)
    if (!frame) return
    if (lastSent.get(spaceId) !== JSON.stringify(snapshot)) lastSent.delete(spaceId)
    safeSend(peer, frame)
  }).catch((err) => log.debug('sources-unavailable send skipped:', err?.message || err))
}

// === Member side ===

const wireNames = (list) =>
  Array.isArray(list) && list.length <= MAX_WIRE_NAMES && list.every((n) => typeof n === 'string' && n.length > 0 && n.length <= MAX_NAME_LENGTH)

const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x))

const validFrame = ({ profileKey, spaceId, seq, shares, loose }) =>
  typeof profileKey === 'string' && typeof spaceId === 'string' && Number.isSafeInteger(seq) && wireNames(shares) && wireNames(loose)

// The newer snapshot replaces the older; returns the one it replaced, or null when it is stale.
function keepClaim({ profileKey, spaceId, seq, shares, loose }) {
  let bySpace = claims.get(profileKey)
  const prev = bySpace?.get(spaceId)
  if (prev && prev.seq >= seq) return null
  if (!bySpace) claims.set(profileKey, (bySpace = new Map()))
  bySpace.set(spaceId, { seq, shares: new Set(shares), loose: new Set(loose) })
  return prev ?? { seq: 0, shares: new Set(), loose: new Set() }
}

// The space must be one of ours, which bounds what one peer can make this device keep. Whether the
// sender is a member there is not asked: its snapshot can arrive while its handshake is still being
// admitted, and it is not sent twice.
export function handleSourcesUnavailableFrame(socket, msg) {
  if (!validFrame(msg) || !spaceTopics.has(msg.spaceId) || !authorizedOn(socket, msg.profileKey)) return
  const was = keepClaim(msg)
  if (!was) return
  const { profileKey, spaceId } = msg
  const next = claims.get(profileKey).get(spaceId)
  const ipc = getIpc()
  if (!sameSet(was.loose, next.loose)) ipc?.emit('event:share-files-updated', { spaceId, shareId: LOOSE_SHARE_ID })
  const flipped = [...new Set([...was.shares, ...next.shares])].filter((id) => was.shares.has(id) !== next.shares.has(id))
  for (const shareId of flipped) ipc?.emit('event:share-files-updated', { spaceId, shareId })
  if (flipped.length) ipc?.emit('event:shares-updated', { spaceId })
  // A source that came back serves again: what waited on it resumes as on the owner's return.
  const back = [...was.shares].some((s) => !next.shares.has(s)) || [...was.loose].some((p) => !next.loose.has(p))
  if (back) onSourceBack(profileKey, spaceId)
}

// The owner's presence lapsing takes its claims with it: an offline owner reads Not available on
// its own, and the snapshot after its next handshake says what is true then.
export function forgetSourceClaims(personKey, spaceId) {
  const bySpace = claims.get(personKey)
  if (!bySpace) return
  bySpace.delete(spaceId)
  if (bySpace.size === 0) claims.delete(personKey)
}

/**
 * Whether the owner says it cannot read this file's source right now.
 * @param {string} ownerKey @param {string} spaceId @param {string} shareId @param {string} relPath
 */
export function ownerSourceMissing(ownerKey, spaceId, shareId, relPath) {
  const claim = claims.get(ownerKey)?.get(spaceId)
  if (!claim) return false
  return shareId === LOOSE_SHARE_ID ? claim.loose.has(relPath) : claim.shares.has(shareId)
}

/** Whether the owner says one of its folders cannot be read right now. */
export function ownerFolderMissing(ownerKey, spaceId, shareId) {
  return !!claims.get(ownerKey)?.get(spaceId)?.shares.has(shareId)
}

/** The owner's loose files in this space whose source it says it cannot read right now. */
export function ownerLooseMissing(ownerKey, spaceId) {
  return claims.get(ownerKey)?.get(spaceId)?.loose ?? new Set()
}
