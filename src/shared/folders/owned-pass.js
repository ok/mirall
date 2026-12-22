// One reconcile pass over an owned folder: walk the disk, read the catalog, enqueue the difference
// on the publish lane, then wait for it to settle. At most one pass per share is ever in flight,
// and every phase of it reports progress — the supervisor reads a pass that is running and not
// advancing as wedged, and a legitimate pass over thousands of files is genuinely slow.
import { MOUNT_STATUS } from '../contract/statuses.js'
import { AppError } from '../core/errors.js'
import { CODES } from '../contract/errors.js'
import { createLogger } from '../core/logger.js'
import { createCoalescingRunner } from '../core/concurrency.js'
import { createPassLiveness } from '../core/pass-liveness.js'
import { createLoopBudget } from '../core/loop-budget.js'
import { endOwnedRestore, getOwnedMount, ownedMountAwaitsFiles, touchOwnedMountScan } from './mount-store.js'
import { catalogWritesPaused } from '../core/restore-guard.js'
import { isServableShare } from '../transfer/content-mode.js'
import { listOwnShare } from '../shares/own-catalog.js'
import { ensureServable } from '../transfer/overlay/serve-registration.js'
import { pathFromMount } from './path-guard.js'
import { walkDisk } from './walk-disk.js'
import { OP, PRIORITY } from './work-item.js'
import { ownedRootAvailable, settleCatalog } from './publish-service.js'
import { innerVolumesAway, insideVolume, volumeRootOf } from './volume-root.js'
import { ownedKey, publishVerdict } from './owned-policy.js'
import { loadShareForMount } from './owned-shares.js'
import { roomFor, setRoom } from './owned-room.js'

const log = createLogger('owned-folders')

// How often a phase that iterates without touching the disk (catalog drain, diff) bumps the pass
// heartbeat: often enough that no phase goes quiet for the stall window, rare enough to be free.
const LIVENESS_EVERY = 500

// How many items one slice of a sliced enqueue admits before the loop budget is consulted: far
// below the budget on any system, so the slice size never decides how long the thread is held.
const ENQUEUE_SLICE = 500

// Tracked on the PASS, not the coalescing wrapper: a caller joining a run in flight must not
// re-stamp its heartbeat and make a stalled pass read as fresh.
export const passLiveness = createPassLiveness()

// Diff passes currently reading a mount: a pause or a stop must reach the pass itself, not just the
// queue it is about to fill, or the pass hands enqueueMany everything it walked and the index restarts.
const scanSignals = new Map()

// Injected by owned-folders.js.
let state = null
let scheduler = () => { throw new Error('owned-folders: not started') }

export function initOwnedPass(d) {
  state = d.state
  scheduler = d.scheduler
}

// Guards the diff, not the publish: the diff is stat-only but still O(files), so two must not
// overlap. `deep` is sticky across a fold (it is the only pass that re-hashes size-matching
// files); `deferFresh` is not — an authoritative pass folded in must publish everything it sees.
const runDiff = createCoalescingRunner({
  merge: (queued, next) => ({
    ...next,
    deep: queued.deep || next.deep,
    deferFresh: Boolean(queued.deferFresh && next.deferFresh),
  }),
  // What a queued caller receives when a wedged pass is abandoned under it. The same shape
  // bailIfAborted returns, so no caller of reconcileShare learns a new outcome.
  cancelledValue: { cancelled: true, totalOnDisk: 0 },
})

async function reconcileShare(spaceId, shareId, mountPath, ignore, { deep = false, deferFresh = false } = {}) {
  const key = ownedKey(spaceId, shareId)
  state.remember(spaceId, shareId)
  return await runDiff(key, { mountPath, ignore, deep, deferFresh }, async (opts) => {
    // The token is what makes an abandoned pass inert here: a wedged diff that unparks after its
    // key was recovered would otherwise clear the heartbeat of the fresh pass that replaced it,
    // and that pass would then be invisible to the supervisor for the rest of its life.
    const pass = passLiveness.started(key)
    // Registered for the WHOLE pass, not only the read half: abortScan reaches whatever is in
    // scanSignals, and a pause, stop or recovery must also end the self-heal loop that follows the
    // read — the long pole on a large, fully synced share.
    const signal = { aborted: false }
    scanSignals.set(key, signal)
    try {
      const result = await diffAndEnqueue(spaceId, shareId, opts, pass, signal)
      // Cleared on a pass that reached a DECISION, not on one that merely started: a pass that
      // starts and immediately throws would otherwise drop the share from the reported units, and
      // the policy prunes the strike counter of anything nobody reports.
      if (!result?.cancelled) state.unabandon(key)
      return result
    } finally {
      if (scanSignals.get(key) === signal) scanSignals.delete(key)
      passLiveness.ended(key, pass)
    }
  })
}

// Which of the two abort routes ended a pass decides what the caller records: a pause settles the
// durable status to 'paused', a stop records nothing at all and lets the cadence pick it back up.
async function bailIfAborted(spaceId, shareId, signal) {
  const mount = await getOwnedMount(spaceId, shareId)
  if (mount?.indexPaused) return { skipped: 'index-paused', totalOnDisk: 0 }
  if (signal.aborted) return { cancelled: true, totalOnDisk: 0 }
  return null
}

// Reads both sides of the diff — the disk walk and the catalog — under an abort signal registered
// for this share, so a pause or a stop can end the pass instead of being overwritten by it. The
// signal reaches walk-disk per directory and per file; the re-check afterwards covers the rest of
// the window, because the caller's enqueue is the point of no return and the catalog read is
// O(catalog).
async function readBothSides(spaceId, shareId, mountPath, ignore, pass, signal) {
  const key = ownedKey(spaceId, shareId)
  try {
    const walk = await walkDisk(mountPath, ignore, { signal, onProgress: () => passLiveness.progress(key, pass) })
    // Every phase after the walk beats too: the walk is the only one that reports per file, and a
    // pass whose catalog side is the slow half (a large share, a flush window that just closed) must
    // not go quiet for the stall window and read as wedged.
    passLiveness.progress(key, pass)
    // Commit the space batch first, or this read misses every hash materialized in the last flush
    // window and re-enqueues those files.
    await settleCatalog(spaceId)
    passLiveness.progress(key, pass)
    const known = new Map()
    // A catalog the store still holds in memory is iterated without any real I/O, so this loop is
    // only as interruptible as its budget makes it. The abort is re-checked below, after the read.
    const budget = createLoopBudget()
    for await (const entry of listOwnShare(spaceId, shareId)) {
      if (budget.spent()) await budget.cede()
      known.set(entry.relPath, entry)
      if (known.size % LIVENESS_EVERY === 0) passLiveness.progress(key, pass)
    }
    const bail = await bailIfAborted(spaceId, shareId, signal)
    return bail ? { bail } : { walk, known }
  } catch (err) {
    if (err?.code !== 'PREVIEW_CANCELLED') throw err
    // The `??` is load-bearing: an aborted walk has no result to hand back, so a null bail here
    // would fall through to the caller destructuring an undefined walk.
    return { bail: (await bailIfAborted(spaceId, shareId, { aborted: true })) ?? { cancelled: true, totalOnDisk: 0 } }
  }
}

async function diffAndEnqueue(spaceId, shareId, { mountPath, ignore, deep, deferFresh }, pass, signal) {
  const key = ownedKey(spaceId, shareId)
  const mount = await getOwnedMount(spaceId, shareId)
  if (!mount) throw new AppError(CODES.MOUNT_NOT_ON_DEVICE, 'Mount missing')
  // The root before the pause: a paused INDEX does not make a missing root un-missing, and this
  // pass is the only one a paused mount runs — so reporting 'index-paused' over an absent root
  // leaves the absence unrecorded, and the probe then reads the folder's RETURN as no transition
  // at all.
  //
  // A missing root is ambiguous (transient vs. permanent) and guessing "deleted" would enqueue a
  // retire for every file in the share. Bail without touching the catalog or the queue; the probe
  // loop restarts us when the path returns. The skip is announced by whoever settles this pass,
  // from the durable record — never from here, or the renderer is poked twice for one absence.
  if (!ownedRootAvailable({ ...mount, mountPath })) {
    log.warn('mount path unavailable, skipping reconcile:', mountPath)
    return { skipped: MOUNT_STATUS.MOUNT_POINT_GONE, totalOnDisk: 0 }
  }
  // Taken while the source is known to be there, and kept by a pass that ran.
  const volumeRoot = volumeRootOf(mountPath)
  // Before the walk rather than before the enqueue: the walk is the expensive half on a large tree.
  // It is also what makes a pause survive a restart by construction — boot's resume pass, the
  // reconcile timer and the watcher's catch-up all call in through here.
  if (mount.indexPaused) return { skipped: 'index-paused', totalOnDisk: 0 }
  const share = await loadShareForMount(mount)

  if (!isServableShare(share)) {
    log.warn('skipping scan for unsupported content mode:', share.contentMode, shareId)
    return { skipped: 'unsupported-content-mode', totalOnDisk: 0 }
  }

  const { walk, known, bail } = await readBothSides(spaceId, shareId, mountPath, ignore, pass, signal)
  if (bail) return bail
  const { onDisk } = walk
  // What is on a drive inside the folder that is not mounted now is not deleted, only out of reach.
  const away = innerVolumesAway({ ...mount, mountPath })
  if (away.length) for (const relPath of known.keys()) if (!onDisk.has(relPath) && insideVolume(away, relPath)) walk.unreadable.add(relPath)
  passLiveness.progress(key, pass)

  // One budget from here to the end of the pass: none of these phases is separated from the next
  // by real I/O, so a fresh budget per phase would let them run back to back as one block.
  const budget = createLoopBudget()
  const breathe = async () => {
    await budget.cede()
    passLiveness.progress(key, pass)
  }
  const keepMissing = ownedMountAwaitsFiles(mount)
  const { specs, unchanged, deferred, room, waiting, missing } = await diffSides({ spaceId, shareId, deep, deferFresh, keepMissing }, walk, known, { budget, breathe, signal })
  // The point of no return. A pause or a stop sets the signal before it empties the queue, so the
  // check and the first enqueue share one synchronous step: an abort that landed while the diff was
  // ceded ends the pass here, and one that lands later finds everything this pass admitted.
  if (signal.aborted) return await bailIfAborted(spaceId, shareId, signal)
  setRoom(spaceId, shareId, key, { room, waiting, missing })
  scheduler().beginShare(spaceId, shareId, onDisk.size)
  if (!(await enqueueSpecs(spaceId, shareId, specs, { budget, breathe, signal }))) return await bailIfAborted(spaceId, shareId, signal)
  // A file the diff will not touch still gets the publish path's serve-map check: the catalog
  // advertising a hash the serve gate does not hold (a transient registerFile failure) must heal
  // on the next pass, not the next restart.
  for (const [relPath, prev, info] of unchanged) {
    // ensureServable settles without real I/O while the serve reference is held, so this loop is
    // only as interruptible as its budget makes it; after a restart the serve map is empty and
    // every unchanged file pays a registerFile, a blocking stat.
    if (budget.spent()) await budget.cede()
    // The one phase after the point of no return that can still be stopped, and on a large fully
    // synced share the longest one in the pass. The work already enqueued stands — this is the
    // self-heal, not the diff — so a stop just ends the sweep rather than invalidating the pass.
    if (signal.aborted) break
    // Per file, not throttled like the loops where the bookkeeping could itself become the cost:
    // next to a registerFile a Map lookup is free, and throttling here could skip the entire
    // window on a share with fewer files than the interval.
    passLiveness.progress(key, pass)
    try { await ensureServable({ spaceId, shareId, relPath, absPath: pathFromMount(mountPath, relPath), contentHash: prev.contentHash, size: info.size }) } catch (err) {
      log.debug('ensure servable failed:', relPath, '-', err.message)
    }
  }
  // Not while the restored catalog is held: it may still take in files shared after the backup, and
  // those are not in the folder either.
  if (keepMissing && missing === 0 && !signal.aborted && !(await catalogWritesPaused(spaceId))) await endOwnedRestore(spaceId, shareId)
  await touchOwnedMountScan(spaceId, shareId, {
    mountPath,
    volumeRoot,
    witnesses: walk.volumes.witnesses,
    innerVolumes: [...walk.volumes.innerVolumes, ...away],
  })
  return { enqueued: specs.length, deferred, totalOnDisk: onDisk.size, leftOut: walk.leftOut, waiting }
}

// The diff itself: pure bookkeeping over both sides, no I/O, so it cedes on the loop budget and
// beats at each cede — the only points where a probe can run and read the stamp. Nothing is
// enqueued in here, which is what makes ceding safe: an abort that lands during a cede ends the
// diff early and the caller's check before the enqueue discards it.
async function diffSides({ spaceId, shareId, deep, deferFresh, keepMissing }, { onDisk, unreadable }, known, { budget, breathe, signal }) {
  const specs = []
  const unchanged = []
  let deferred = 0
  // Past the file limit the share keeps what it holds and takes nothing new: a file it already
  // shares is still updated, a file new to it waits, in the order the walk met them.
  let room = roomFor(keepMissing ? known.size : keptCount(onDisk, unreadable, known))
  let waiting = 0
  let missing = 0
  for (const [relPath, info] of onDisk) {
    if (budget.spent()) await breathe()
    if (signal.aborted) break
    const prev = known.get(relPath)
    if (!prev) {
      if (room <= 0) { waiting += 1; continue }
      room -= 1
    }
    const verdict = publishVerdict(prev, info, { deep, deferFresh })
    if (verdict === 'defer') { deferred += 1; continue }
    if (verdict === 'unchanged') { unchanged.push([relPath, prev, info]); continue }
    specs.push({ spaceId, shareId, relPath, op: OP.PUBLISH, size: info.size, mtime: info.mtime, deep, priority: PRIORITY.BULK })
  }
  // A catalog key with no file behind it is a retire candidate whatever its shape: an escaping
  // key is poison an older release wrote, and the executor reclaims it without ever resolving
  // a disk path for it. After a restore it is counted instead, and stays shared.
  for (const [relPath, entry] of known) {
    if (budget.spent()) await breathe()
    if (signal.aborted) break
    if (onDisk.has(relPath) || unreadable.has(relPath)) continue
    if (keepMissing) { missing += 1; continue }
    specs.push({ spaceId, shareId, relPath, op: OP.RETIRE, size: entry.size || 0, priority: PRIORITY.BULK })
  }
  return { specs, unchanged, deferred, room, waiting, missing }
}

// The files the share holds that are still in the folder, an unreadable one included: it stays
// shared, so it keeps its place.
function keptCount(onDisk, unreadable, known) {
  let kept = 0
  for (const relPath of known.keys()) if (onDisk.has(relPath) || unreadable.has(relPath)) kept += 1
  return kept
}

// Hands the diff to the publish lane. A diff that fits one slice is admitted in one call; a larger
// one goes in slices with the event loop ceded between them. Resolves false when an abort landed
// during a cede: whoever aborted has already emptied the queue (a pause, a stop) or is about to
// replace the pass (a recovery, shutdown), so the rest is not admitted behind it.
async function enqueueSpecs(spaceId, shareId, specs, { budget, breathe, signal }) {
  if (specs.length <= ENQUEUE_SLICE) {
    scheduler().enqueueMany(specs)
    return true
  }
  const fill = scheduler().beginFill(spaceId, shareId)
  try {
    for (let from = 0; from < specs.length; from += ENQUEUE_SLICE) {
      if (budget.spent()) {
        await breathe()
        if (signal.aborted) return false
      }
      fill.add(specs.slice(from, from + ENQUEUE_SLICE))
    }
    return true
  } finally {
    fill.end()
  }
}

// Resolves after this pass's items have settled with { uploaded, deleted, failed, totalOnDisk,
// deferred } — plus `cancelled: true` when the pass was cancelled before they did (its counts are
// then partial and its status must not be recorded) — or with { skipped } when the diff could not run.
export async function runPublishPass(spaceId, shareId, mountPath, ignore, opts = {}) {
  const r = await reconcileShare(spaceId, shareId, mountPath, ignore, opts)
  // A pass that declined to run reports no fault and CONSUMES none: the fault it would have
  // carried was observed by something else and is still unreported, so it waits for a pass that
  // actually settles rather than dying with this one.
  if (r.skipped) return { skipped: r.skipped, uploaded: 0, deleted: 0, totalOnDisk: 0 }
  // A diff aborted mid-walk enqueued nothing, so there is no drain to park on and no tally to
  // collect — falling through would read the missing tally as a clean finish and record 'active'.
  if (r.cancelled) return { cancelled: true, uploaded: 0, deleted: 0, failed: 0, totalOnDisk: 0, deferred: 0 }
  const t = await scheduler().whenDrained(spaceId, shareId)
  await settleCatalog(spaceId)
  const faultCode = state.takeFault(spaceId, shareId)
  return {
    uploaded: t?.uploaded ?? 0, deleted: t?.deleted ?? 0, failed: t?.failed ?? 0,
    totalOnDisk: r.totalOnDisk, deferred: r.deferred ?? 0, leftOut: r.leftOut, waiting: r.waiting ?? 0,
    ...(faultCode ? { faultCode } : {}),
    ...(t?.cancelled ? { cancelled: true } : {}),
  }
}

// Stops a walk in progress: walk-disk honours the signal per file (it is how cancel-preview
// works), and the scan passes its own token through readBothSides the same way.
export function abortScan(spaceId, shareId) {
  const signal = scanSignals.get(ownedKey(spaceId, shareId))
  if (signal) signal.aborted = true
  return !!signal
}

// Drops the key so the next request does not coalesce onto a promise that may never settle.
export function cancelPass(key) {
  runDiff.cancel(key)
}

// Shutdown: abort every pass, then settle every caller parked on one. Cancelling BEFORE the set is
// emptied matters — dropping a key without settling its callers leaves the catch-up chain holding a
// promise that never resolves, so its in-flight set never drains and every later close burns its
// full bounded wait on it.
export function abortAllPasses() {
  for (const signal of scanSignals.values()) signal.aborted = true
  for (const key of scanSignals.keys()) runDiff.cancel(key)
  scanSignals.clear()
}

// After the abandoned passes have been waited out, not with them: a pass still unwinding during the
// drain would re-stamp a heartbeat cleared any earlier.
export function resetPasses() {
  passLiveness.clear()
}
