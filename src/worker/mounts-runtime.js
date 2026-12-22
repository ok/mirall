// The worker's mount runtime: everything that keeps owned and mirrored folder mounts alive
// between boot and shutdown — the durable status writer, the per-share periodic reconcile
// timers, the resume passes for both mount kinds, and the probe that notices a mount point or a
// download root appearing or disappearing. A Subsystem: the maps are instance state, the probe
// rides `this.timers`, and _close is the bulk stop.
import { timedJob } from '../shared/core/job-timing.js'
import { daemonPaths } from '../shared/contract/paths.js'
/** @import { PauseIndexResult, ResumeIndexResult } from '../shared/contract/responses.js' */
import { MOUNT_STATUS, MIRROR_STATE } from '../shared/contract/statuses.js'
import fs from 'bare-fs'
import { Subsystem } from '../shared/core/subsystem.js'
import { getDeepReconcileEvery } from '../shared/core/runtime-config.js'
import { listOfferedDownloadFolders } from '../shared/core/paths.js'
import { AppError } from '../shared/core/errors.js'
import { CODES } from '../shared/contract/errors.js'
import { faultFromError, statusForFaultCode } from '../shared/folders/mount-fault.js'
import { setOwnedActivity, setOwnedFault, setOwnedIndexPaused, patchOwnedMount, endOwnedRestore, listOwnedMounts, listAllMounts, listForeignMounts, getOwnedMount, getForeignMount } from '../shared/folders/mount-store.js'
import { reconcileOwnedShare, stopOwnedFolder, cancelIndex } from '../shared/folders/owned-folders.js'
import { ownedKey } from '../shared/folders/owned-policy.js'
import { runPublishPass } from '../shared/folders/owned-pass.js'
import { mountRootAvailable, ownedRootAvailable } from '../shared/folders/publish-service.js'
import { resumeAutoPausedForeignMount, autoPauseForeignMountGone } from '../shared/folders/foreign-pause.js'
import { scanForeignMount, startForeignLoop } from '../shared/folders/foreign-verbs.js'
import { ensureMirror } from '../shared/folders/mirror-records.js'
import { rehydrateLooseContent } from '../shared/transfer/overlay/overlay-maintenance.js'
import { announceSourcesUnavailable } from '../shared/network/source-availability.js'

const RECONCILE_INTERVAL_MS = 6 * 60 * 60 * 1000
const MOUNT_PROBE_INTERVAL_MS = 60_000

// The download-root twin of owned-folders' mountRootAvailable, deliberately kept separate: a
// download root is not a mount, and borrowing the mount-named helper would imply it is.
function rootAvailable(root) {
  try { return fs.statSync(root).isDirectory() } catch { return false }
}

// The folders a download can be sent to: each space's, the one new spaces start in, the recent ones.
function readUnavailableRoots() {
  return listOfferedDownloadFolders().filter((root) => !rootAvailable(root))
}

function sameRootSet(a, b) {
  return a.length === b.length && a.every((root, i) => root === b[i])
}

export class MountsRuntime extends Subsystem {
  constructor(name, deps) {
    super(name, deps)
    this.require('ipc', 'watchers')
    this.periodicTimers = new Map()
    this.reconcileCounters = new Map()
    // role:shareId → last-known existence of the mount path. Seeded by the resume passes and
    // maintained by the probe loop; a transition is what drives every status event.
    this.lastMountPointStatus = new Map()
    this.unavailableRoots = []
  }

  async _open() {
    await this._resumeOwnedMounts()
    await this._resumeForeignMounts()
    this.timers.setInterval(() => {
      timedJob('mount-probe', () => this.probeMountPoints()).catch((err) => this.log.debug('mount probe failed:', err.message))
      try { timedJob('download-root-probe', () => this.probeDownloadRoots()) } catch (err) { this.log.debug('download-root probe failed:', err.message) }
    }, MOUNT_PROBE_INTERVAL_MS)
  }

  // Restart a watcher and a reconcile timer for every owned mount whose source folder is still
  // there; record the ones that are not, so the probe reads their return as a gone→present edge.
  async _resumeOwnedMounts() {
    try {
      const mounts = await listOwnedMounts()
      for (const mount of mounts) {
        // Don't point a watcher at a path that isn't there. The mount-point probe
        // loop restarts the watcher + reconcile once the path comes back.
        if (!ownedRootAvailable(mount)) {
          this.log.warn('owned mount path missing at startup:', mount.mountPath)
          this.lastMountPointStatus.set('owned-folder:' + mount.shareId, false)
          await this.recordFault(mount.spaceId, mount.shareId, MOUNT_STATUS.MOUNT_POINT_GONE)
          continue
        }
        this.lastMountPointStatus.set('owned-folder:' + mount.shareId, true)
        // The watcher starts even for a paused index: a paused INDEX is not a paused FOLDER. Edits
        // made during the pause are seen, declined by the publish channel, and re-derived from disk
        // by the resume scan — pausing must not silently lose changes.
        this.watchOwned(mount.shareId, mount.mountPath, mount.ignore)
        // The scan would decline itself anyway, but an interval that can never do work reads as a
        // bug later. Re-assert the status so a restart repaints the badge from the durable record.
        if (mount.indexPaused) {
          await this.recordPause(mount.spaceId, mount.shareId, true)
          continue
        }
        this.armCatchUpScan(mount.spaceId, mount.shareId, mount)
        this.schedulePeriodicReconcile(mount.spaceId, mount.shareId, mount.mountPath, mount.ignore)
      }
    } catch (err) {
      this.log.warn('owned-folder watcher restart failed:', err.message)
    }
  }

  // The mirror half: backfill a participation record, resume what auto-paused, pause what is
  // gone at boot, and start a poll loop for the rest.
  async _resumeForeignMounts() {
    try {
      const mounts = await listForeignMounts()
      for (const mount of mounts) {
        // Seed the probe baseline (parity with owned mounts above) so a later mount-point return
        // registers as a gone→present transition and the probe can auto-resume mid-session.
        this.lastMountPointStatus.set('foreign-folder:' + mount.shareId, mountRootAvailable(mount.mountPath))
        // Backfill a participation record for a mount that predates this feature (or whose mount-time
        // publish failed): only the fresh-mount handler publishes, and setMirrorState can't create one,
        // so without this a restored mirror stays invisible to owners forever.
        await ensureMirror(mount.spaceId, mount.shareId, { state: mount.enabled === false ? MIRROR_STATE.PAUSED : MIRROR_STATE.SYNCING })
          .catch((err) => this.log.debug('mirror record ensure at boot failed for', mount.shareId, '-', err.message))
        if (!mount.enabled) {
          // Auto-paused mirrors (mount-point-gone / enospc / perm) recover at boot if the
          // local target is back and the fault cleared; a user pause ('paused') stays paused.
          await resumeAutoPausedForeignMount(mount.spaceId, mount.shareId).catch((err) =>
            this.log.debug('foreign auto-resume at boot deferred for', mount.shareId, '-', err.message))
          continue
        }
        // Enabled but its local target is missing at boot — durably pause it now. The probe only
        // pauses on a mid-session gone TRANSITION, so without this a gone-at-boot mirror would keep
        // a stale durable 'active' all session (its poll loop even mkdir -p's the missing root).
        if (!mountRootAvailable(mount.mountPath)) {
          await autoPauseForeignMountGone(mount.spaceId, mount.shareId).catch((err) =>
            this.log.debug('foreign gone-at-boot pause failed for', mount.shareId, '-', err.message))
          continue
        }
        // Owner catalog may not be replicated at boot — the polling loop tolerates this and retries
        // every 30 s. The loop starts unconditionally; a scan that faults records it on the mount,
        // as a fresh mount's does, and the first tick that walks the catalog clears it.
        startForeignLoop(mount)
        scanForeignMount(mount)
      }
    } catch (err) {
      this.log.warn('foreign-folder restart failed:', err.message)
    }
  }

  // Clears every per-share reconcile timer; the probe interval rides this.timers, so the base
  // clears it.
  async _close() {
    for (const timer of this.periodicTimers.values()) this.timers.clear(timer)
    this.periodicTimers.clear()
    this.reconcileCounters.clear()
  }

  // An owned folder's watcher, armed and disarmed by every path that makes its mount live or not.
  watchOwned(shareId, mountPath, ignore) {
    this.deps.watchers.watchOwned(shareId, mountPath, ignore)
  }

  unwatchOwned(shareId) {
    this.deps.watchers.unwatchOwned(shareId)
  }

  // Persist + announce in one step. The durable field is what a boot or refresh re-derives the badge
  // from — a transient-only event vanishes on reload — and the event stays as the live decoration.
  // The event carries what the RECORD says, which after the precedence is applied is not always
  // what the caller named.
  async _announce(spaceId, shareId, write) {
    try { await write() } catch (err) {
      this.log.debug('owned mount status persist failed:', shareId, '-', err.message)
    }
    const mount = await getOwnedMount(spaceId, shareId)
    if (!mount) return
    this.deps.ipc.emit('event:owned-folder-mount-status',
      { spaceId, shareId, status: mount.status, ...(mount.lastError ? { error: mount.lastError } : {}) })
    // Members hear whether the folder can be read; an unchanged answer is not re-sent.
    announceSourcesUnavailable(spaceId)
  }

  recordActivity(spaceId, shareId, activity) {
    return this._announce(spaceId, shareId, () => setOwnedActivity(spaceId, shareId, activity))
  }

  recordFault(spaceId, shareId, status, code) {
    return this._announce(spaceId, shareId, () => setOwnedFault(spaceId, shareId, status, code ?? null))
  }

  recordPause(spaceId, shareId, paused) {
    return this._announce(spaceId, shareId, () => setOwnedIndexPaused(spaceId, shareId, paused))
  }

  // Everything that must happen once an owned source folder is known to be missing, from whichever
  // signal noticed first: the mount-point probe, or a scan/reconcile that bailed on the absent root.
  // Recording the absence in `this.lastMountPointStatus` is what lets the probe read the RETURN as a
  // gone→present edge, even when both happen inside one probe window.
  async handleOwnedMountGone(spaceId, shareId) {
    this.lastMountPointStatus.set('owned-folder:' + shareId, false)
    // Stop pointing a watcher at a dead path and stop reconciling. The published snapshot and the
    // mount config are left untouched — a missing root is ambiguous, never a delete.
    this.unwatchOwned(shareId)
    this.cancelPeriodicReconcile(spaceId, shareId)
    // A vanished root makes the watcher emit one unlink per file; every queued retire dies with it.
    stopOwnedFolder(spaceId, shareId)
    await this.recordFault(spaceId, shareId, MOUNT_STATUS.MOUNT_POINT_GONE)
  }

  // Map a reconcile/scan outcome to the durable owned-mount status. A scan RESOLVES (not rejects)
  // with { skipped } when it couldn't run — a missing root or a content mode this build can't serve
  // — so treating any resolution as 'active' would durably record a healthy scan that never ran.
  // A pass that was CANCELLED (delete, relocate, leave, pause) records nothing: whoever
  // cancelled it owns the status from here, and a late 'active' would race a delete's mount
  // removal back into a zombie record. Returns the settled result (null on failure) so callers can
  // gate their scan-completed emit.
  async settleScanStatus(promise, spaceId, shareId) {
    try {
      const result = await promise
      if (result?.cancelled) return result
      if (result?.skipped === MOUNT_STATUS.MOUNT_POINT_GONE) await this.handleOwnedMountGone(spaceId, shareId)
      // A paused index is a decision, not a fault: it carries no lastError and must not reach the
      // paused-error branch below, which raises an error toast and an unhealthy badge.
      else if (result?.skipped === 'index-paused') await this.recordActivity(spaceId, shareId, MOUNT_STATUS.SCANNING)
      else if (result?.skipped) await this.recordFault(spaceId, shareId, MOUNT_STATUS.PAUSED_ERROR, result.skipped)
      // A pass whose items failed on a classified fault is not a healthy scan. The pass resolving
      // does not mean its files reached the catalog — publish failures are per item — and reading
      // that resolution as 'active' is what made a full disk invisible to the owner.
      else if (result?.faultCode) await this.recordFault(spaceId, shareId, statusForFaultCode(result.faultCode), result.faultCode)
      else await this.recordActivity(spaceId, shareId, MOUNT_STATUS.ACTIVE)
      return result
    } catch (err) {
      this.log.warn('owned reconcile failed for', shareId, '-', err.message)
      await this.recordScanFault(spaceId, shareId, err)
      return null
    }
  }

  // The whole-pass half of the same question: the walk's recursive readdir, the catalog read and
  // the batch flush all reject with an errno, classified here rather than shown raw. An
  // unclassified failure keeps its message — an unrecognised error with nothing to say is worse
  // than a raw one, and the renderer shows it as a generic reason either way.
  async recordScanFault(spaceId, shareId, err) {
    const fault = faultFromError(err)
    if (fault) {
      await this.recordFault(spaceId, shareId, fault.status, fault.code)
      return
    }
    // A root that vanished mid-pass: the probe would notice within its interval anyway, but going
    // through the gone path now also records the absence the probe reads the RETURN against.
    if (err?.code === 'ENOENT') {
      const mount = await getOwnedMount(spaceId, shareId)
      if (mount && !ownedRootAvailable(mount)) {
        await this.handleOwnedMountGone(spaceId, shareId)
        return
      }
    }
    await this.recordFault(spaceId, shareId, MOUNT_STATUS.PAUSED_ERROR, err.message)
  }

  // One catch-up pass for an owned mount, honouring any deep-scan debt a relocate left behind: the
  // tree moved and every mtime is fresh, so only a content-hash diff can tell "already published"
  // from "changed". Three runners arm this pass — the boot resume, an explicit resume, and the
  // mount-point probe's return edge — and any of them can be the one that owes it.
  //
  // The debt is CLEARED only by a pass that actually completed, the same rule relocate records it
  // under: the flag is the durable fact and a running pass is not, so a quit mid-pass has to leave
  // it standing for whoever runs next. Clearing it up front would have cost exactly what recording
  // it prevents, one boot later.
  armCatchUpScan(spaceId, shareId, mount) {
    const deep = !!mount.deepScanOwed
    const settled = this.settleScanStatus(
      reconcileOwnedShare(mount, { deep }),
      spaceId, shareId,
    )
    if (!deep) return settled
    return settled.then(async (result) => {
      if (!result || result.cancelled || result.skipped) return result
      try { await patchOwnedMount(spaceId, shareId, { deepScanOwed: false }) } catch (err) {
        this.log.debug('deep-scan debt clear failed, the next pass takes it again:', shareId, '-', err.message)
      }
      return result
    })
  }

  // Publishes what an own catalog refused while a restore held it or a twin stopped it: every owned
  // folder of the space takes its catch-up pass, and its single files are judged against the disk.
  async rescanSpace(spaceId) {
    rehydrateLooseContent(spaceId).catch((err) => this.log.warn('single files of', spaceId, 'not rescanned:', err.message))
    for (const mount of await listOwnedMounts()) {
      if (mount.spaceId !== spaceId || mount.indexPaused) continue
      this.armCatchUpScan(spaceId, mount.shareId, mount)
    }
  }

  schedulePeriodicReconcile(spaceId, shareId, mountPath, ignore) {
    const key = ownedKey(spaceId, shareId)
    const existing = this.periodicTimers.get(key)
    if (existing) this.timers.clear(existing)
    // Through this.timers like every other timer the class arms: _close clears the map itself,
    // but the base is what guarantees nothing survives a close that ended some other way.
    const timer = this.timers.setInterval(() => {
      // Every Nth periodic pass runs deep (content-hash) to catch an in-place rewrite
      // that kept identical size+mtime; the rest are the fast stat-only diff.
      const n = (this.reconcileCounters.get(key) || 0) + 1
      this.reconcileCounters.set(key, n)
      const every = getDeepReconcileEvery()
      const deep = every > 0 && n % every === 0
      this.settleScanStatus(runPublishPass(spaceId, shareId, mountPath, ignore, { deep }), spaceId, shareId)
    }, RECONCILE_INTERVAL_MS)
    this.periodicTimers.set(key, timer)
  }

  cancelPeriodicReconcile(spaceId, shareId) {
    const key = ownedKey(spaceId, shareId)
    const timer = this.periodicTimers.get(key)
    if (timer) {
      this.timers.clear(timer)
      this.periodicTimers.delete(key)
    }
  }

  // Pause an owned folder's index: stop the burst and the cadence, and record the pause durably.
  // Only resumeIndex reverses it; cancelIndex below is the internal primitive, not a user verb.
  /** @param {string} spaceId @param {string} shareId @returns {Promise<PauseIndexResult>} */
  async pauseIndex(spaceId, shareId) {
    const mount = await getOwnedMount(spaceId, shareId)
    if (!mount) throw new AppError(CODES.MOUNT_NOT_ON_DEVICE, 'Folder is not mounted on this device')
    // The flag first: an item enqueued between the cancel and the write must be declined by the
    // publish channel rather than published.
    await this.recordPause(spaceId, shareId, true)
    const cancelled = cancelIndex(spaceId, shareId)
    this.cancelPeriodicReconcile(spaceId, shareId)
    const gone = !ownedRootAvailable(mount)
    // Through the single gone entry, not a bare recordFault: a durable fault with no matching
    // baseline beside it is a state nothing can leave — the probe reads the return as
    // present→present, and boot's paused branch re-derives the fault from the record forever.
    if (gone) await this.handleOwnedMountGone(spaceId, shareId)
    return { cancelled, paused: true, mountPointGone: gone }
  }

  // Everything that can fail happens BEFORE the flag is cleared, so a resume that cannot run leaves
  // the pause intact rather than destroying the intent and silently doing nothing. Clearing it
  // still precedes arming the scan, or that scan is declined by the gate resume has not yet lifted.
  /** @param {string} spaceId @param {string} shareId @returns {Promise<ResumeIndexResult>} */
  async resumeIndex(spaceId, shareId) {
    const mount = await getOwnedMount(spaceId, shareId)
    if (!mount) throw new AppError(CODES.MOUNT_NOT_ON_DEVICE, 'Folder is not mounted on this device')
    if (!ownedRootAvailable(mount)) {
      await this.handleOwnedMountGone(spaceId, shareId)
      throw new AppError(CODES.SOURCE_FOLDER_MISSING, 'Source folder is missing — locate it before resuming')
    }
    await this.recordPause(spaceId, shareId, false)
    // A relocate that landed while this was paused recorded a debt: its deep pass never ran, and
    // the fast diff would re-advertise every entry on the new tree's fresh mtimes.
    const deep = !!mount.deepScanOwed
    // Before the pass, not after: on a large folder the walk is minutes, and a badge still reading
    // 'paused' makes the click look ignored.
    await this.recordActivity(spaceId, shareId, MOUNT_STATUS.SCANNING)
    this.armCatchUpScan(spaceId, shareId, mount)
    this.schedulePeriodicReconcile(spaceId, shareId, mount.mountPath, mount.ignore)
    return { resumed: true, deep }
  }

  // Ends the wait for files a restore did not bring back: the pass withdraws what is not in the
  // folder. Refused while the folder itself is out of reach, when nothing says which files are gone.
  /** @param {string} spaceId @param {string} shareId */
  async withdrawMissing(spaceId, shareId) {
    const mount = await getOwnedMount(spaceId, shareId)
    if (!mount) throw new AppError(CODES.MOUNT_NOT_ON_DEVICE, 'Folder is not mounted on this device')
    if (!ownedRootAvailable(mount)) {
      await this.handleOwnedMountGone(spaceId, shareId)
      throw new AppError(CODES.SOURCE_FOLDER_MISSING, 'Source folder is missing — locate it first')
    }
    await endOwnedRestore(spaceId, shareId)
    if (!mount.indexPaused) this.armCatchUpScan(spaceId, shareId, mount)
  }

  async probeMountPoints() {
    const all = await listAllMounts()
    for (const mount of all) {
      const key = mount.role + ':' + mount.shareId
      // The same question the resume passes ask — is a DIRECTORY there — so a path replaced by a
      // file cannot read present here and absent to them.
      const exists = mount.role === 'owned-folder' ? ownedRootAvailable(mount) : mountRootAvailable(mount.mountPath)
      // The baseline is "what I last saw"; what the UI shows is what was last ANNOUNCED — the
      // durable record. A record that says gone over a path that is back is a transition, whoever
      // wrote it. The early return still bounds the cost: _announce emits on every call, changed
      // record or not, so a probe without it pokes the shares scope once per mount per minute.
      const prev = mount.status === MOUNT_STATUS.MOUNT_POINT_GONE ? false : this.lastMountPointStatus.get(key)
      if (prev === exists) continue
      const wasGone = prev === false
      this.lastMountPointStatus.set(key, exists)

      if (mount.role === 'owned-folder') {
        if (!exists) {
          // Source folder just disappeared — same teardown the watcher-driven path runs.
          await this.handleOwnedMountGone(mount.spaceId, mount.shareId)
        } else if (wasGone) {
          // Source folder came back (USB replugged, network mount up, moved back). Resume: restart
          // the watcher, run one catch-up reconcile whose OUTCOME sets the durable status (so a
          // failing re-scan records paused-error, not a fabricated 'active'), and re-arm the timer.
          this.watchOwned(mount.shareId, mount.mountPath, mount.ignore)
          // A path coming back is not the user pressing Resume: clearing the gone fault returns the
          // mount to whatever it was, which for a paused index is still paused.
          await this.recordActivity(mount.spaceId, mount.shareId, MOUNT_STATUS.SCANNING)
          if ((await getOwnedMount(mount.spaceId, mount.shareId))?.indexPaused) continue
          this.armCatchUpScan(mount.spaceId, mount.shareId, mount)
          this.schedulePeriodicReconcile(mount.spaceId, mount.shareId, mount.mountPath, mount.ignore)
        }
        // A plain present tick (neither branch — e.g. the first probe of a freshly-added mount) must
        // NOT assert durable 'active': status is owned by scan outcomes, and blanket-writing 'active'
        // here would clobber a real paused-error the mount scan just recorded.
      } else {
        if (!exists) {
          // The poll loop may be idle (no writes → no I/O error to classify), leaving a
          // stale durable 'active' that a refresh/boot would resurrect — persist the pause.
          await autoPauseForeignMountGone(mount.spaceId, mount.shareId).catch((err) =>
            this.log.debug('foreign auto-pause on gone path failed for', mount.shareId, '-', err.message))
        }
        if (exists && wasGone) {
          // Local target returned mid-session — resume an auto-paused mirror (owned-branch
          // parity). No-ops for a user pause or a still-faulted mount.
          await resumeAutoPausedForeignMount(mount.spaceId, mount.shareId).catch((err) =>
            this.log.warn('foreign auto-resume after mount return failed for', mount.shareId, '-', err.message))
        }
        // Report the mount's real status (a user pause / still-faulted mount stays paused),
        // not a fabricated 'active' derived from mere path presence.
        const current = exists ? await getForeignMount(mount.spaceId, mount.shareId) : null
        this.deps.ipc.emit('event:foreign-folder-mount-status', {
          spaceId: mount.spaceId,
          shareId: mount.shareId,
          status: current ? (current.status || MOUNT_STATUS.ACTIVE) : MOUNT_STATUS.MOUNT_POINT_GONE,
        })
      }
    }
  }

  // === Download-root availability ===
  //
  // Every folder a download can be sent to counts: any of them can vanish on its own.
  // Level-triggered probe, edge-triggered emit: the event fires only when the set changes, so an
  // unchanged set is not re-broadcast every minute. The renderer gets its INITIAL state from
  // downloads:roots-status rather than waiting up to a full interval for the first transition.
  probeDownloadRoots() {
    const next = readUnavailableRoots()
    if (sameRootSet(next, this.unavailableRoots)) return
    this.unavailableRoots = next
    if (next.length > 0) this.log.warn('download folder unavailable:', next.join(', '))
    else this.log.info('all download folders are available again')
    this.deps.ipc.emit('event:download-roots-status', daemonPaths({ unavailable: next }))
  }
}
