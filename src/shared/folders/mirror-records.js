// Mirror-participation records — the `mirror/<spaceId>/<shareId>` rows in profile bees. Written by
// the peer that mirrors a share (under the `caps/folder-mirrors` capability flag) so the share's
// owner, and any member, can see who is mirroring it and its sync state (syncing | synced | paused):
// a durable, replicated fact that survives the owner being offline. Removal is a soft tombstone
// (unmirroredAt) so a reader tells "stopped mirroring" apart from "not replicated yet". Peers' rows
// are read cap-gated with bounded reads, so an offline member can't stall a caller.
import { MIRROR_STATE } from '../contract/statuses.js'
import { getProfileBee, withPeerBee } from '../spaces/profile.js'
import { withReadTimeout, peerReadTimeoutMs } from '../core/with-timeout.js'
import { createLogger } from '../core/logger.js'
import { prefixRange } from '../core/bee-keys.js'

const log = createLogger('mirror-records')

const MIRRORS_CAP = 'caps/folder-mirrors'
const MIRROR_PREFIX = 'mirror/'

const keyFor = (spaceId, shareId) => MIRROR_PREFIX + spaceId + '/' + shareId

// Serialize read-modify-write per record key: the state is written from several lifecycle points
// (mount, pause/resume, the materialize tick, unmount) that can overlap, and a bare get→put would
// let a stale tick clobber a pause or resurrect a tombstone. One chain per key makes each mutation
// atomic w.r.t. the others (the same discipline space.js uses for member writes).
const writeChains = new Map()
function serialize(key, op) {
  const prev = writeChains.get(key) ?? Promise.resolve()
  const next = prev.then(op, op)
  writeChains.set(key, next.then(() => {}, () => {}))
  return next
}

export async function ensureFolderMirrorsCap() {
  const bee = getProfileBee()
  const entry = await bee.get(MIRRORS_CAP)
  if (!entry?.value) await bee.put(MIRRORS_CAP, true)
}

export function publishMirror(spaceId, shareId, { state = MIRROR_STATE.SYNCING, mountedAt = Date.now() } = {}) {
  const key = keyFor(spaceId, shareId)
  return serialize(key, async () => {
    await ensureFolderMirrorsCap()
    await getProfileBee().put(key, { shareId, state, mountedAt, ts: Date.now() })
    return true
  })
}

// Create the record only if it is absent or tombstoned — used by boot resume so a mount that
// predates this feature (or whose mount-time publish failed) still gains a participation record,
// without re-stamping (and re-broadcasting) a healthy one on every restart.
export function ensureMirror(spaceId, shareId, { state = MIRROR_STATE.SYNCING, mountedAt = Date.now() } = {}) {
  const key = keyFor(spaceId, shareId)
  return serialize(key, async () => {
    const bee = getProfileBee()
    const entry = await bee.get(key)
    if (entry?.value && !entry.value.unmirroredAt) return false
    await ensureFolderMirrorsCap()
    await bee.put(key, { shareId, state, mountedAt, ts: Date.now() })
    return true
  })
}

// state is one of 'syncing' | 'synced' | 'paused'. Returns whether the record changed, so a caller
// driving this from the poll loop only re-broadcasts on a genuine transition (not every tick).
// `stopped` is a pass writer's generation check (pass-writer.js).
export function setMirrorState(spaceId, shareId, state, { stopped = () => false } = {}) {
  const key = keyFor(spaceId, shareId)
  return serialize(key, async () => {
    const bee = getProfileBee()
    const entry = await bee.get(key)
    if (!entry?.value || entry.value.unmirroredAt || entry.value.state === state || stopped()) return false
    await bee.put(key, { ...entry.value, state, ts: Date.now() })
    return true
  })
}

export function tombstoneMirror(spaceId, shareId) {
  const key = keyFor(spaceId, shareId)
  return serialize(key, async () => {
    const bee = getProfileBee()
    const entry = await bee.get(key)
    if (!entry?.value || entry.value.unmirroredAt) return false
    await bee.put(key, { ...entry.value, unmirroredAt: Date.now(), ts: Date.now() })
    return true
  })
}

export async function readOwnMirrors(spaceId) {
  const bee = getProfileBee()
  const prefix = MIRROR_PREFIX + spaceId + '/'
  const out = []
  for await (const entry of bee.createReadStream(prefixRange(prefix))) {
    if (!entry.value.unmirroredAt) out.push(entry.value)
  }
  return out
}

/** @param {string} spaceId @param {string} shareId @returns {Promise<{ shareId: string, state: string, mountedAt: number, ts: number } | null>} */
export function readOwnMirror(spaceId, shareId) {
  return getProfileBee().get(keyFor(spaceId, shareId)).then((e) => (e?.value && !e.value.unmirroredAt ? e.value : null))
}

// Whether this device's mirror of a share was short of files at its last pass. A pause overwrites
// the state this reads, so the mount record keeps the answer as `pausedIncomplete`: a mirror paused
// while whole has nothing to transfer. No record reads as incomplete, since nothing says it is whole.
export async function mirrorIncomplete(spaceId, shareId) {
  return (await readOwnMirror(spaceId, shareId))?.state !== MIRROR_STATE.SYNCED
}

export async function readPeerMirrors(profileKeyHex, spaceId, timeoutMs = peerReadTimeoutMs()) {
  try {
    return await withReadTimeout(collectPeerMirrors(profileKeyHex, spaceId, timeoutMs), timeoutMs, null)
  } catch (err) {
    log.warn('readPeerMirrors failed for', profileKeyHex.slice(0, 16) + '...', '-', err.message)
    return null
  }
}

// Single-record point read of one peer's mirror row for a specific share — avoids a whole-space
// range scan when the caller only wants one share (the per-share widget path).
export async function readPeerMirror(profileKeyHex, spaceId, shareId, timeoutMs = peerReadTimeoutMs()) {
  try {
    return await withReadTimeout(collectPeerMirror(profileKeyHex, spaceId, shareId, timeoutMs), timeoutMs, null)
  } catch (err) {
    log.warn('readPeerMirror failed for', profileKeyHex.slice(0, 16) + '...', '-', err.message)
    return null
  }
}

// Whether a peer mirrors one share, or null when that is unknown — its bee unread in time, or the
// cap not replicated yet. Unlike readPeerMirror, "no record" is a firm false here.
export function peerMirrorsShare(profileKeyHex, spaceId, shareId, timeoutMs = peerReadTimeoutMs()) {
  return withPeerBee(profileKeyHex, async (bee) => {
    if (!(await bee.get(MIRRORS_CAP))?.value) return null
    const entry = await bee.get(keyFor(spaceId, shareId))
    return !!entry?.value && !entry.value.unmirroredAt
  }, { timeoutMs, fallback: null })
}

// Cap-gated bounded read. withPeerBee owns the open, the head sync and the close.
function withPeerMirrorBee(profileKeyHex, fn, opts) {
  return withPeerBee(profileKeyHex, async (bee) => {
    const cap = await bee.get(MIRRORS_CAP)
    return cap?.value ? fn(bee) : null
  }, opts)
}

function collectPeerMirrors(profileKeyHex, spaceId, timeoutMs) {
  return withPeerMirrorBee(profileKeyHex, async (bee) => {
    const prefix = MIRROR_PREFIX + spaceId + '/'
    const out = []
    for await (const entry of bee.createReadStream(prefixRange(prefix))) {
      if (!entry.value.unmirroredAt) out.push(entry.value)
    }
    return out
  }, { timeoutMs })
}

function collectPeerMirror(profileKeyHex, spaceId, shareId, timeoutMs) {
  return withPeerMirrorBee(profileKeyHex, async (bee) => {
    const entry = await bee.get(keyFor(spaceId, shareId))
    return entry?.value && !entry.value.unmirroredAt ? entry.value : null
  }, { timeoutMs })
}
