// The mount verbs of a mirror — start, stop and restart its loop; unmount, relocate and enable the
// mount. Each one is a write to the mount record plus the loop control that keeps the running
// mirror in step with it; the loop and the per-mount state are the root's and arrive injected.
import { MOUNT_STATUS, MIRROR_STATE } from '../contract/statuses.js'
import { AppError } from '../core/errors.js'
import { CODES } from '../contract/errors.js'
import { createLogger } from '../core/logger.js'
import { getForeignMount, mutateForeignMount, deleteForeignMount } from './mount-store.js'
import { mirrorIncomplete, setMirrorState, tombstoneMirror } from './mirror-records.js'
import { emitMirrorEvent, emitStatus, syncMirrorRecord } from './mirror-signals.js'
import { forgetMirrorAttempts, forgetMirrorFetch } from './mirror-fetch.js'
import { initialMaterializeScan, runMaterializeTick } from './mirror-pass.js'
import { recordMirrorScanFault } from './foreign-pause.js'
import { mirrorKey } from './mirror-policy.js'
import { ownerKeyOf } from './mirror-state.js'
import { memberWaits } from '../network/share-wait.js'
import { SHARE_WAIT_SOURCE } from '../transfer/share-wait-set.js'
import { forgetMirrorVerified } from '../transfer/files.js'

const log = createLogger('foreign-verbs')

let loops = null
let state = null
let passWriter = null
let watch = { start: () => {}, stop: () => {} }

export function initForeignVerbs(d) {
  loops = d.loops
  state = d.state
  passWriter = d.passWriter
  watch = d.watch ?? watch
}

// The loop and the disk watcher are armed and disarmed together, here and in stopForeignLoop only:
// every path that makes a mirror live or not runs through these two verbs.
export async function startForeignLoop(mount) {
  loops.start(mirrorKey(mount.spaceId, mount.shareId), { spaceId: mount.spaceId, shareId: mount.shareId })
  watch.start(mount)
}

// Un-wedge one mirror: the stop generation-invalidates a hung pass so it bails at its next
// checkpoint without writing, and the restart drops the dead in-flight promise the stop leaves
// behind — without that the fresh interval coalesces straight back onto it.
export async function restartForeignLoop(spaceId, shareId) {
  loops.restart(mirrorKey(spaceId, shareId), { spaceId, shareId })
    .catch((err) => log.debug('materialize tick after restart failed:', err.message))
}

const WALK_REQUEST_DEBOUNCE_MS = 250

// A reader that saw a mirrored file diverge from what the mirror verified asks for a walk rather
// than acting on it, and the walk settles the file. No write, so a listing may call it. A converged
// mirror is skipping ticks, so it is poked now; one still walking every tick is left to it, which
// keeps a file the pass cannot settle from turning every re-list into another pass.
//
// `now` pokes an unconverged mirror too. A disk event is a fact about the folder that a pass in
// flight may already have walked past, and the loop coalesces the poke into exactly one follow-up;
// an event source cannot storm the way a re-list can, because a file the pass cannot settle is a
// file the pass never writes.
export function requestMirrorWalk(spaceId, shareId, { now = false } = {}) {
  const key = mirrorKey(spaceId, shareId)
  const converged = state?.requestWalk(key)
  if ((converged || now) && loops.live(key)) loops.debounce(key, { spaceId, shareId }, WALK_REQUEST_DEBOUNCE_MS)
}

// Ask again for the files the mirror stopped asking for: their attempt budgets are forgotten and a
// walk runs now.
export function retryBlockedFiles(spaceId, shareId) {
  const key = mirrorKey(spaceId, shareId)
  forgetMirrorAttempts(key)
  if (state.noteBlocked(key, 0)) emitMirrorEvent('event:transfers-updated', {})
  requestMirrorWalk(spaceId, shareId, { now: true })
}

// The owner key the mirror materialized at `localRel`, or null for a path it never wrote. Read from
// the live state, not the record: a pass persists once, at its end, and what it claimed on landing
// a moment ago is in the live state long before the record carries it.
export function mirrorOwnerKeyAt(mount, localRel) {
  const ownerKey = ownerKeyOf({ renamedPaths: state.renamedFor(mount) }, localRel)
  return state.syncedSetFor(mount).has(ownerKey) ? ownerKey : null
}

export function stopForeignLoop(spaceId, shareId, { discardPartial = false } = {}) {
  loops.stop(mirrorKey(spaceId, shareId), { discardPartial })
  watch.stop(spaceId, shareId)
  memberWaits.cancelShare(spaceId, shareId, SHARE_WAIT_SOURCE.MIRROR)
}

// Unmount and relocate both come through here: the caches are keyed by the mount path in effect
// (state.reset says why).
function resetForeignSyncState(spaceId, shareId) {
  const key = mirrorKey(spaceId, shareId)
  state.reset(key)
  loops.forgetLiveness(key)
}

// `shareGone` says the owner deleted the share or left: the mirror's verified rows are the ancestors a
// re-mount onto the same folder merges against, so they are dropped only when no re-mount can come.
export async function unmountForeignFolder(spaceId, shareId, { shareGone = false } = {}) {
  stopForeignLoop(spaceId, shareId, { discardPartial: true })
  // Only here, not in stopForeignLoop: that runs on pause and on a health restart too, and
  // re-arming there would re-record the same mismatch on every resume.
  forgetMirrorFetch(mirrorKey(spaceId, shareId))
  // Overlay copies no bytes into a drive (it serves straight from the owner's
  // source), so there is no per-share blob cache to reclaim on unmount — the
  // materialized files stay on disk, matching owner-delete behaviour.
  await deleteForeignMount(spaceId, shareId)
  // After the record: a failure here leaves rows no mount reads, never a mount without its hashes.
  if (shareGone) await forgetMirrorVerified(spaceId, shareId).catch((err) => log.warn('mirror verified rows kept:', err.message))
  resetForeignSyncState(spaceId, shareId)
  await syncMirrorRecord(spaceId, shareId, () => tombstoneMirror(spaceId, shareId))
  emitStatus(spaceId, shareId, MOUNT_STATUS.IDLE)
  emitMirrorEvent('event:share-files-updated', { spaceId, shareId })
}

// The initial scan, with its fault recorded through the scan's own writer. Resolves what it came to:
// 'done', 'stopped' (cancelled), 'skipped' (nothing it could walk) or 'faulted'.
export async function scanForeignMount(mount) {
  const writer = passWriter(mount, loops.generationOf(mirrorKey(mount.spaceId, mount.shareId)))
  try {
    const result = await initialMaterializeScan(mount)
    if (result.stopped) return 'stopped'
    if (result.skipped) return 'skipped'
    return 'done'
  } catch (err) {
    log.warn('mirror initial scan failed:', mount.shareId, '-', err.message)
    await recordMirrorScanFault(writer, mount, err)
      .catch((e) => log.debug('mirror scan fault record failed:', mount.shareId, '-', e.message))
    return 'faulted'
  }
}

// Move the mount, not the bytes. `discardPartial` is deliberately NOT passed to the stop: a
// half-written file at the old path is the user's to keep or delete, and deleting it here would
// destroy data the relocate never promised to touch.
//
// Everything that can fail happens BEFORE anything is torn down — same rule as pauseMount and
// resumeIndex — so a failed write leaves a mount that is still running against its old path rather
// than one with no loop, no caches and a record that disagrees with both.
export async function relocateForeignFolder(spaceId, shareId, mountPath) {
  const key = mirrorKey(spaceId, shareId)
  loops.invalidate(key)
  // Decided inside the write, against the record as it is then, so a pause that lands first keeps
  // its enabled/status. A disabled mount keeps the status and reason it was disabled WITH:
  // collapsing an auto-pause ('mount-point-gone', 'paused-enospc') into a plain user 'paused' would
  // take it out of the auto-pause set and permanently disable the auto-resume that exists to rescue
  // exactly the mirrors this verb is used on. An enabled one re-enters at scanning, and its old
  // path's fault reason goes with it.
  const next = await mutateForeignMount(spaceId, shareId, (m) => {
    const enabled = m.enabled !== false
    return {
      ...m,
      mountPath,
      syncedPaths: [],
      renamedPaths: {},
      status: enabled ? MOUNT_STATUS.SCANNING : (m.status ?? MOUNT_STATUS.PAUSED),
      lastError: enabled ? null : (m.lastError ?? null),
    }
  })
  if (!next) throw new AppError(CODES.MOUNT_NOT_ON_DEVICE, 'Mount not found')

  stopForeignLoop(spaceId, shareId)
  resetForeignSyncState(spaceId, shareId)
  // stopForeignLoop deliberately leaves the in-flight pass alone; without this a pass still
  // running against the OLD path makes every later tick coalesce onto that dead promise, and
  // because a coalesced call never marks a pass started, the liveness probe reports it healthy.
  loops.dropInFlight(key)
  emitStatus(spaceId, shareId, next.status)

  if (next.enabled !== false) {
    // A pause or another relocate during the await below invalidates `at`, and then owns the loop.
    const at = loops.generationOf(key)
    await syncMirrorRecord(spaceId, shareId, () => passWriter(next, at).setMirrorState(MIRROR_STATE.SYNCING))
    if (!loops.stopped(key, at)) rearmRelocated(next)
  }
  emitMirrorEvent('event:share-files-updated', { spaceId, shareId })
  return next
}

// The initial scan, not a tick: it is the pass that closes 'scanning', and it runs adopt-only while
// the owner is offline. It gets its own copy of the record, which it fills in as it goes; the tick
// after a scan that got through settles a share whose listing the scan would not call complete.
function rearmRelocated(next) {
  const { spaceId, shareId } = next
  startForeignLoop(next)
  scanForeignMount({ ...next })
    .then((outcome) => outcome === 'done' && runMaterializeTick(spaceId, shareId))
    .catch((err) => log.debug('relocate tick failed:', shareId, '-', err.message))
}

// A failed pause has only invalidated the generation, so the record is still enabled — and a
// relocate that deferred its re-arm to this pause must not leave it without a loop.
async function rearmAfterFailedPause(spaceId, shareId) {
  const record = await getForeignMount(spaceId, shareId).catch(() => null)
  if (record && record.enabled !== false) startForeignLoop(record)
}

// The record half of setForeignEnabled. Resolves the mount as written, and whether it was enabled
// before. Only the pause that stops a mirror decides `pausedIncomplete` (mirrorIncomplete says
// why it is kept): a second pause would read the state the first one wrote.
async function writeEnabled(spaceId, shareId, enabled) {
  let wasEnabled = false
  const incomplete = enabled ? false : await mirrorIncomplete(spaceId, shareId)
  const mount = await mutateForeignMount(spaceId, shareId, (m) => {
    wasEnabled = m.enabled !== false
    return {
      ...m,
      enabled,
      status: enabled ? MOUNT_STATUS.ACTIVE : MOUNT_STATUS.PAUSED,
      ...(enabled ? { lastError: null } : {}),
      pausedIncomplete: enabled ? false : (wasEnabled ? incomplete : !!m.pausedIncomplete),
      ...state.syncFields(m),
    }
  })
  if (!mount) throw new AppError(CODES.MOUNT_NOT_ON_DEVICE, 'Mount not found')
  return { mount, wasEnabled }
}

export async function setForeignEnabled(spaceId, shareId, enabled) {
  if (!enabled) loops.invalidate(mirrorKey(spaceId, shareId))
  let written
  try {
    written = await writeEnabled(spaceId, shareId, enabled)
  } catch (err) {
    if (!enabled) await rearmAfterFailedPause(spaceId, shareId)
    throw err
  }
  const { mount, wasEnabled } = written
  if (enabled) {
    await startForeignLoop(mount)
    // Only a genuine resume (was paused) touches the record and re-evaluates now: set 'syncing',
    // then kick an immediate tick so a mirror with nothing left to fetch settles straight back to
    // 'synced' instead of blinking for a whole poll interval. A redundant enable of an already-
    // active mount must not blink 'synced'->'syncing'.
    if (!wasEnabled) {
      await syncMirrorRecord(spaceId, shareId, () => setMirrorState(spaceId, shareId, MIRROR_STATE.SYNCING))
      runMaterializeTick(spaceId, shareId).catch((err) => log.debug('foreign resume tick failed:', shareId, '-', err.message))
    }
  } else {
    stopForeignLoop(spaceId, shareId)
    await syncMirrorRecord(spaceId, shareId, () => setMirrorState(spaceId, shareId, MIRROR_STATE.PAUSED))
  }
  emitStatus(spaceId, shareId, mount.status)
  return mount
}
