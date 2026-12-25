// The gated half of a download: past the fetch gate a transfer owns a chunk scheduler, a watchdog,
// an fd and a ticker, which is what the limit exists to bound — and that cost is per fetch, not per
// producer, which is why the gate is process-wide (fetch-gate.js). The slot is held through
// fetch-run.js#runGatedFetch; the re-check and the body are the engine's. The engine has already
// reserved the registry slot synchronously, so a queued job reads as active while this waits.
//
// A finished fetch is settled by reading the LIVE slot: a pause, cancel, supersede or republish may
// have landed while the bytes were in flight, and settle-verdict.js ranks those against the result.
// One function per verdict below; the durable order inside `settleDone` is pinned by
// test/integration/download-completion-ordering.
import fs from 'bare-fs'
import path from 'bare-path'
import { callVendor, runGatedFetch } from './fetch-run.js'
import { FETCH_OUTCOME } from './fetch-outcome.js'
import { SETTLE, ABANDON, settleVerdict, abandonReason } from './settle-verdict.js'
import { terminalFault } from './download-faults.js'
import { CODES } from '../../contract/errors.js'
import { markDownloaded, markVerified, statOrNull } from '../files.js'
import { clearPending, updatePendingProgress } from '../pending-transfers.js'
import { progressPersistDue } from '../progress-persist.js'
import { recordTransferOutcome } from '../../audit/transfer-audit.js'
import { createTransferClock } from '../transfer-timing.js'
import { memberWaits } from '../../network/share-wait.js'
import { announceShareReceived } from '../../network/share-received.js'
import { SHARE_WAIT_SOURCE } from '../share-wait-set.js'
import { LAYOUT } from './download-job.js'

// A user-blocked fault is a WARN that names the folder; anything else is the generic debug line.
function logFailure(log, job, result, code) {
  if (code === CODES.TRANSFER_CHECKSUM) log.warn('overlay integrity failure — holder served bytes that do not match the content hash:', job.relPath)
  else if (code === CODES.TRANSFER_DISK_FULL) log.warn('overlay fetch failed — disk full:', job.relPath)
  else if (code === CODES.TRANSFER_DEST_UNAVAILABLE) log.warn('overlay fetch failed — download folder unavailable:', path.dirname(job.finalPath))
  else if (code === CODES.TRANSFER_PERMISSION) log.warn('overlay fetch failed — download folder not writable:', path.dirname(job.finalPath))
  else log.debug('overlay fetch failed:', job.relPath, '-', result.code)
}

// The timing rides with the bytes, so a resume after a restart continues the same transfer.
function persistProgress(job, bytes) {
  job.timing = job.clock?.saved ?? job.timing
  return updatePendingProgress(job.spaceId, job.pendingKey, bytes, job.timing)
}

function noteProgress(job, { bytes, total, speed, eta }, channel) {
  channel.emitProgress(job, { bytes, total, speed, eta })
  job.lastBytes = bytes
  const now = Date.now()
  job.clock.note(now, bytes)
  if (!progressPersistDue(job.progressPersistedAt ?? 0, now)) return
  job.progressPersistedAt = now
  persistProgress(job, bytes).catch(() => {})
}

// Progress reaches the row throttled; a paused row's size and the stall retry's dry counter read
// the row, so the latest bytes land before either does.
async function flushProgress(job) {
  if (job.lastBytes == null) return
  await persistProgress(job, job.lastBytes).catch(() => {})
}

// `landed` says the fetch finished and put its file at the final path. Until then a file of that
// name is not this download's: someone put it there, and stopping a download never deletes it.
function dropLanded(job, landed) {
  if (!landed) return
  try { fs.unlinkSync(job.finalPath) } catch {}
}

async function whileHeld(set, id, fn) {
  set.add(id)
  try { await fn() } finally { set.delete(id) }
}

// `landed`: the transfers whose file is in place and whose row is not yet cleared. With the slot free
// such a row would read as a paused download.
export function createFetchSettle({
  registry, terminalCodes, retries, channel, log,
  fetchImpl, hasOverlay, ownerOnline, destProbeFor, discardPartial, pauseReasonFor,
  recordTerminal, failTerminal, restartAfterSupersede, landed = new Set(),
}) {
  // The engine's vendor is its injectable fetch, which resolves every outcome as { ok, code }.
  const vendor = { fetchFile: fetchImpl }

  function setWaiting(slot, waiting) {
    if (!!slot.waiting === waiting) return
    slot.waiting = waiting
    channel.emitUpdated(slot.job.spaceId, slot.job.shareId)
  }

  function run(slot, job) {
    return runGatedFetch({
      size: job.size,
      holder: job.ownerKey,
      express: !!job.express,
      // A parked job reads Waiting; admission flips it back. Both edges re-derive the listing, so
      // the row never waits for a heartbeat to change.
      onQueued: () => setWaiting(slot, true),
      // Every reason the pre-fetch guard checked, plus the overlay itself, which a drained gate
      // also answers (drainFetchSlots in fetch-gate.js).
      recheck: () => abandonReason(slot, { ownerOnline, hasOverlay, live: () => registry.get(job.transferId) === slot }),
      abandon: (reason) => abandon(slot, job, reason),
      holding: (ask) => fetchAndSettle(slot, job, ask),
    })
  }

  async function fetchAndSettle(slot, job, ask) {
    // Set past the gate so it keeps meaning "a fetch is in flight in the engine", which is what
    // gates every abortFetch.
    slot.fetching = true
    setWaiting(slot, false)
    // A resumed fetch first reports the bytes already on disk, which this run did not move.
    job.clock = createTransferClock(job.timing)
    job.clock.begin(Date.now(), job.prevBytes > 0 ? null : 0)
    // The overlay scheduler reports CUMULATIVE bytes already seeded with the resumed on-disk
    // bytes, so the ticker needs no resume offset.
    const { res: result, err, diag } = await callVendor(vendor, job.contentHash, {
      label: channel.diagLabelFor?.(job),
      relPath: job.relPath,
      finalPath: job.finalPath,
      by: job.transferId,
      ownerKey: job.ownerKey,
      size: job.size,
      // A tree job's folder was created under the root at start; a drive pulled mid-batch then
      // fails the file instead of recreating the mount point on the boot disk.
      parentMustExist: job.layout === LAYOUT.TREE,
      onProgress: (progress) => noteProgress(job, progress, channel),
      onVerify: (fraction) => channel.emitVerifying?.(job, fraction),
      ask,
    })
    // A fetch that rejects instead of resolving its outcome is a bug in it, and reaches the caller.
    if (err) throw err
    await settle(slot, job, result, diag)
  }

  // Only this slot's own registry entry is ever released: a slot released while parked may have
  // been replaced by a newer attempt under the same id, which is that attempt's to settle.
  function release(slot) {
    if (registry.get(slot.job.transferId) === slot) registry.delete(slot.job.transferId)
  }

  function abandon(slot, job, reason) {
    if (reason === ABANDON.STALE) return
    release(slot)
    if (reason === ABANDON.RESTART) { restartAfterSupersede(slot.restartJob); return }
    channel.emitUpdated(job.spaceId, job.shareId)
  }

  async function settle(slot, job, result, diag) {
    const { transferId } = job
    const verdict = settleVerdict(slot, result)
    if (verdict === SETTLE.PARK) {
      diag.finish(FETCH_OUTCOME.AWAITING_REPUBLISH)
      retries.cancel(transferId)
      releasePark(transferId, slot, { landed: result.ok })
      return
    }
    release(slot)
    // Only a code-less stall keeps its retry history; every other outcome ends the intent this
    // record belongs to.
    if (result.ok || result.code) retries.cancel(transferId)
    switch (verdict) {
      case SETTLE.RESTART:
        // The stable transferId's slot is free now, and start() re-reserves it synchronously, so
        // has() never observes a gap.
        diag.finish(FETCH_OUTCOME.SUPERSEDED)
        dropLanded(job, result.ok) // the restart takes the same name, which has to be free
        return void restartAfterSupersede(slot.restartJob)
      case SETTLE.CANCELLED:
        settleCancelled(job, diag, { landed: result.ok })
        return
      case SETTLE.DISCARDED:
        diag.finish(FETCH_OUTCOME.CANCELLED)
        return
      case SETTLE.PAUSED:
        diag.finish(FETCH_OUTCOME.PAUSED)
        // The slot is gone, so the row already reads as paused: its decoration ends before anything
        // awaits, or a reader that saw the pause would see the transfer's events after it.
        channel.emitDecorationDone?.(job)
        await flushProgress(job)
        channel.emitUpdated(job.spaceId, job.shareId)
        return
      case SETTLE.STALLED:
        await settleStalled(job, diag)
        return
      case SETTLE.FAILED:
        await settleFailed(job, result, diag)
        return
      default:
        await whileHeld(landed, transferId, () => settleDone(job, diag))
    }
  }

  // The republish park's release: drop every trace of the OLD content (partial, journal, a file
  // the fetch completed before the abort) but keep the pending ROW, so status
  // derives 'preparing' and the materialized-hash append restarts it. The owner is re-hashing, so
  // from here we are waiting on it.
  function releasePark(transferId, slot, { landed = false } = {}) {
    release(slot)
    memberWaits.wait(slot.ownerKey, transferId, SHARE_WAIT_SOURCE.ROW)
    discardPartial(slot.finalPath)
    dropLanded(slot, landed)
    updatePendingProgress(slot.spaceId, slot.pendingKey, 0).catch(() => {})
    channel.emitDecorationDone?.(slot.job)
    channel.emitUpdated(slot.spaceId, slot.job.shareId)
  }

  // A cancel raced the fetch to completion. cancelByKey already cleared the row and emitted, so
  // drop any bytes that landed — never re-mark a cancelled file as downloaded — and re-emit: the
  // earlier emit fired while the slot was still registered, so a list read racing the abort could
  // re-derive 'downloading'.
  function settleCancelled(job, diag, { landed }) {
    diag.finish(FETCH_OUTCOME.CANCELLED)
    dropLanded(job, landed)
    discardPartial(job.finalPath)
    channel.emitUpdated(job.spaceId, job.shareId)
  }

  // The holder went away or was throttled past the watchdog: keep the partial and the row so the
  // status derives paused and a reconnect or the stall retry re-fetches. `retrying` withholds the
  // OS notification only — the paused emit still fires, because it also terminates the decoration.
  async function settleStalled(job, diag) {
    diag.finish(FETCH_OUTCOME.NO_HOLDER)
    log.debug('overlay fetch interrupted — holder gone or throttled:', job.relPath, 'at', job.prevBytes || 0, 'bytes')
    await flushProgress(job)
    const retrying = await retries.schedule(job)
    channel.emitPaused?.(job, pauseReasonFor(job), { retrying })
    channel.emitUpdated(job.spaceId, job.shareId)
  }

  async function settleFailed(job, result, diag) {
    diag.finish(FETCH_OUTCOME.FAILED)
    const code = terminalFault(result, destProbeFor(job))
    logFailure(log, job, result, code)
    await recordTerminal(job, code)
    failTerminal(job, code)
  }

  // Durable positive fact FIRST: a crash inside this window must re-derive 'downloaded', never
  // 'remote' — which would re-download and duplicate the file. The claim decides the status; the
  // row only matters to the resume scan, which drops a claimed row itself, so a failed clear
  // degrades to one extra read at the next reconcile — but it has to be visible.
  async function settleDone(job, diag) {
    diag.finish(FETCH_OUTCOME.DONE)
    job.clock?.note(Date.now(), job.size)
    terminalCodes.delete(job.transferId)
    await markDownloaded(job.spaceId, job.pendingKey, job.finalPath, { hash: job.contentHash, destDir: job.destRoot, destDev: job.destRoot && statOrNull(job.destRoot)?.dev })
    // The verified record fingerprints the bytes the transfer proved rather than whatever sits at
    // the path later; a stat we cannot take costs the record its fingerprint, never its hash.
    let landed = null
    try {
      landed = fs.statSync(job.finalPath)
    } catch (err) {
      log.debug('could not fingerprint a landed download:', job.relPath, '-', err.message)
    }
    await markVerified(job.spaceId, job.verifyKey, job.contentHash, { local: job.finalPath, stat: landed })
    try {
      await clearPending(job.spaceId, job.pendingKey)
    } catch (err) {
      log.warn('could not clear the pending row of a completed download:', job.relPath, '-', err.message)
    }
    channel.emitUpdated(job.spaceId, job.shareId)
    recordTransferOutcome(job, 'ok', null)
    if (job.ownerKey) {
      announceShareReceived(job.ownerKey, {
        spaceId: job.spaceId,
        shareId: job.shareId,
        relPath: job.relPath,
        contentHash: job.contentHash,
      })
    }
    channel.emitComplete(job, job.finalPath)
  }

  return { run, releasePark, landed }
}
