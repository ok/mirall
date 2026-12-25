// One overlay consumer download engine for every share download — a loose file is the
// LOOSE_SHARE_ID share of its owner. What differs per kind (event names, decoration keys, the
// pending-row marker and its resolve) is injected through the `channel` (overlay-channel.js). The
// engine owns: single-flight, real pause/resume (continue a partial), stop/cancel + discard, and
// auto-resume on owner reconnect.
//
// This file is the root: the registry, the memories that outlive a slot, the user verbs and the
// wiring. How a download begins is download-start.js; what a finished fetch means is
// fetch-settle.js; what an inactive row does on a reconnect or an append is reconcile-scan.js;
// which ErrorCode a refusal gets is download-faults.js; the precedence rules are
// settle-verdict.js. The last two are pure.
import fs from 'bare-fs'
import path from 'bare-path'
import { getDownloadDir, isInsideDownloadDir } from '../../core/paths.js'
import { getOverlay } from './overlay-instance.js'
import { fetchSlotsDrained } from './fetch-gate.js'
import { discardResumeJournal } from './overlay-journals.js'
import { partialPathFor } from '../partial-suffix.js'
import { partialAllocatedBytes } from '../download-dest.js'
import { isOwnerOnline } from '../../network/presence-leases.js'
import { ownerSourceMissing } from '../../network/source-availability.js'
import { clearPending, recordPendingError, getPendingFor, listPendingForSpace } from '../pending-transfers.js'
import { createPausedHolders } from './paused-holders.js'
import { recordTransferOutcome } from '../../audit/transfer-audit.js'
import { pauseReasonFor as ownerPauseReason } from '../transfer-status.js'
import { createStallRetry } from './stall-retry.js'
import { createLogger } from '../../core/logger.js'
import { isTerminalFault } from './fetch-policy.js'
import { freeBytesFor } from '../free-space-probe.js'
import { folderAcceptsWrite, folderWritable } from '../folder-write-probe.js'
import { createStart } from './download-start.js'
import { createListingCancel } from './listing-cancel.js'
import { createFetchSettle } from './fetch-settle.js'
import { createReconcile } from './reconcile-scan.js'
import { memberWaits } from '../../network/share-wait.js'
import { transferIdParts } from '../transfer-id.js'
import { faultAwaitsOwner, faultCleared } from './download-faults.js'
import { traceEvent } from '../trace/trace-sink.js'
import { TRACE_EVENTS } from '../trace/trace-record.js'
import { LAYOUT, landingRoot } from './download-job.js'
import { copyToTarget } from './engine/transfer/target.js'
import { tipHint, TIP_HINT } from '../../tips/tip-hints.js'

const log = createLogger('overlay-download')

// The engine's default fetch: pull by content hash from the file's owner to finalPath, no second
// copy, integrity-verified during the transfer. A local hit returns the source path → copy it to
// finalPath so the download is real. Returns { ok:true } | { ok:false, code, cause? } (EHASHMISMATCH
// or an error message, cause = the underlying Error for classification) | { ok:false } (no holder).
// finalPath was free when the job took it, and the wait for a slot and a holder is unbounded: a file
// saved there since is the user's (`expectTarget` null: nothing may be there).
export async function fetchContentToFile(contentHash, { finalPath, by, ownerKey, size, parentMustExist, expectTarget = null, timeout, onProgress, onVerify, onEnd }) {
  const overlay = getOverlay()
  if (!overlay) return { ok: false }
  let res
  traceEvent(TRACE_EVENTS.FETCH_START, { key: finalPath })
  try {
    res = await overlay.fetchFile(contentHash, { destPath: finalPath, by, ownerKey, size, parentMustExist, expectTarget, timeout, onProgress, onVerify, onEnd })
  } catch (err) {
    traceEvent(TRACE_EVENTS.FETCH_END, { key: finalPath, ok: false })
    if (err?.code === 'EHASHMISMATCH') return { ok: false, code: 'EHASHMISMATCH' }
    if (err?.code === 'ECANCELLED') return { ok: false, code: 'ECANCELLED' }
    return { ok: false, code: err?.message || 'fetch-failed', cause: err }
  }
  traceEvent(TRACE_EVENTS.FETCH_END, { key: finalPath, ok: !!res })
  if (!res) return { ok: false }
  if (res.local && res.destPath !== finalPath) {
    try { copyToTarget(res.destPath, finalPath, expectTarget) } catch (err) {
      // The engine's own answer for a changed target: no code, so the retry picks a fresh name.
      if (err.code === 'ETARGETCHANGED') return { ok: false }
      return { ok: false, code: err?.message || 'copy-failed', cause: err }
    }
  }
  return { ok: true }
}

// Anything other than a live directory — missing, or a plain file sitting where the folder
// belongs — reads as unavailable.
function defaultDirExists(dir) {
  try { return fs.statSync(dir).isDirectory() } catch { return false }
}

// The convergence tick asks about every pending row, and a permission row's reading is a real
// create/delete in the user's folder, so a destination answers at most this often however many rows
// point at it.
const DEST_VERDICT_TTL_MS = 60_000

// Where a re-driven row would actually be written: its own folder, or the space's while its own
// cannot be reached (landingRoot), so a fault is judged against the folder the next attempt uses. A
// row that moved gives up the partial it left behind, so it has nothing allocated. A TREE row is
// judged against the root, which is what its start probes: its own folder is created under the
// root on the attempt.
/**
 * @param {{ spaceId: string, finalPath?: string, layout?: string, destDir?: string, bytesTransferred?: number }} row
 * @returns {{ dir: string, partialFor: string | null }}
 */
function rowDest(row, dirExists) {
  const localDir = landingRoot({ row, spaceFolder: getDownloadDir(row.spaceId), dirExists })
  const pinned = !!row.finalPath && isInsideDownloadDir(row.finalPath, localDir)
  const dir = pinned && row.layout !== LAYOUT.TREE ? path.dirname(row.finalPath) : localDir
  return { dir, partialFor: pinned ? row.finalPath : null }
}

// What a pending row's verdict is judged as. `size` is null for a row that carries no byte count:
// the start gate asks the volume for the job's real size, and nothing on the row stands in for it.
/**
 * @param {{ total?: number, refusedByPreflight?: boolean }} row
 * @param {string | undefined} code
 * @returns {import('./download-faults.js').RowFault}
 */
function rowFault(row, code) {
  const total = Number(row.total)
  return { code, size: Number.isFinite(total) ? total : null, refusedByPreflight: row.refusedByPreflight === true }
}

// The two questions the convergence tick asks about a row, both answered from the kept destination
// verdict: whether the stalled-owner rescue should keep reaching for its owner (a manual pause and
// a fault only the user can clear wait on the user, not the owner), and whether the user has since
// cleared that fault, which is the tick's cue to re-drive the row through the reconcile. A cleared
// row is handed out once: a re-drive the reconcile could not start (a member gone from the roster,
// a catalog it cannot read) is not repeated every tick, and the reconnect and catalog-append paths
// still reach the row. The owner gate is the one start() reads, so a re-drive cannot rewrite the
// row only to park it as owner-offline. The reconcile's own faultCleared reads the destination
// afresh.
function createOwnerWait({ channel, registry, pausedHashes, terminalCodes, ownerOnline, makeDestProbe, dirExists, now }) {
  // dir -> { at, exists?, writable?, acceptsWrite?, freeBytes? }. The raw readings, not a verdict:
  // two rows on one folder need different amounts of room, so a cached "it is full" would answer
  // the second row with the first row's size. Each field is filled only when a code asks for it.
  const destVerdicts = new Map()
  function keptReader(dir) {
    return (field, probe) => {
      let kept = destVerdicts.get(dir)
      if (!kept || now() - kept.at >= DEST_VERDICT_TTL_MS) { kept = { at: now() }; destVerdicts.set(dir, kept) }
      if (kept[field] === undefined) kept[field] = probe()
      return kept[field]
    }
  }
  // The entry is replaced only once a field is actually read, so a code that answers without
  // probing leaves the kept readings the tick relies on in place.
  function freshReader(dir) {
    let kept = null
    return (field, probe) => {
      if (!kept) { kept = { at: now() }; destVerdicts.set(dir, kept) }
      return (kept[field] = probe())
    }
  }
  // A row's probe finds its folder on the first reading a rule takes, so a code no rule judges by
  // the destination reads nothing. The tick's probe also takes whether the row's own folder exists
  // from the kept readings, so one folder is stat'ed at most once per TTL however many rows land in it.
  function rowProbe(row, exists, readerFor) {
    let probe = null
    const at = () => {
      if (!probe) {
        const { dir, partialFor } = rowDest(row, exists)
        probe = makeDestProbe(dir, partialFor, readerFor(dir))
      }
      return probe
    }
    return {
      dirExists: () => at().dirExists(),
      dirWritable: () => at().dirWritable(),
      dirAcceptsWrite: () => at().dirAcceptsWrite(),
      freeBytes: () => at().freeBytes(),
      allocatedBytes: () => at().allocatedBytes(),
    }
  }
  const keptExists = (dir) => !!keptReader(dir)('exists', () => dirExists(dir))
  const keptProbe = (row) => rowProbe(row, keptExists, keptReader)
  const freshProbe = (row) => rowProbe(row, dirExists, freshReader)
  function faultOf(row) {
    if (!channel.ownsPendingRow(row)) return null
    const transferId = channel.transferIdForRow(row.spaceId, row)
    if (pausedHashes.has(transferId)) return null
    return { transferId, code: row.errorCode ?? terminalCodes.get(transferId) }
  }
  function awaitsOwner(row) {
    const fault = faultOf(row)
    return !!fault && faultAwaitsOwner(rowFault(row, fault.code), keptProbe(row))
  }
  const redriven = new Set() // transferIds handed to the tick, until their fault is no longer cleared
  // The fault going away is the ONLY thing that returns a transferId to the tick. An active row is
  // refused without forgetting it: the fetch a re-drive started outlives a tick, so releasing the
  // memory here would make the row eligible again the moment that fetch failed.
  function takeUnblocked(row) {
    const fault = faultOf(row)
    if (!fault) return false
    if (!faultCleared(rowFault(row, fault.code), keptProbe(row))) {
      redriven.delete(fault.transferId)
      return false
    }
    if (registry.has(fault.transferId)) return false
    if (!ownerOnline(row) || redriven.has(fault.transferId)) return false
    redriven.add(fault.transferId)
    return true
  }
  return { awaitsOwner, takeUnblocked, faultCleared: (code, row) => faultCleared(rowFault(row, code), freshProbe(row)) }
}

// One shape for every destination question, so the preflight that refuses a download and the rule
// that says its fault cleared ask the same things of the same folder. `read` lets a caller answer
// from a kept verdict; without one each call is a fresh syscall.
/**
 * @param {{ dirExists: (dir: string) => boolean, dirWritable: (dir: string) => boolean, dirAcceptsWrite: (dir: string) => boolean, freeBytes: (dir: string) => number }} probes
 * @returns {(dir: string, partialFor: string | null, read?: (field: string, probe: () => boolean | number) => boolean | number) => import('./download-faults.js').DestProbe}
 */
function destProbeFactory({ dirExists, dirWritable, dirAcceptsWrite, freeBytes }) {
  return (dir, partialFor, read = (_field, probe) => probe()) => ({
    dirExists: () => !!read('exists', () => dirExists(dir)),
    dirWritable: () => !!read('writable', () => dirWritable(dir)),
    dirAcceptsWrite: () => !!read('acceptsWrite', () => dirAcceptsWrite(dir)),
    freeBytes: () => Number(read('freeBytes', () => freeBytes(dir))),
    allocatedBytes: () => (partialFor ? partialAllocatedBytes(partialFor) : 0),
  })
}

// Remove a partial + its app-private journal by destination path, independent of whether the
// overlay singleton is currently live (cancel/discard can race startup or teardown).
function discardPartial(finalPath) {
  try { fs.unlinkSync(partialPathFor(finalPath)) } catch {}
  discardResumeJournal(finalPath)
}

// A slot parked behind the gate has no fetch to abort, and the gate may hold it for as long as
// the files ahead of it take. Its entry goes at once, so the row re-derives from the pause or
// cancel now; the waiter finds the slot stale when the gate admits it and abandons quietly.
function releaseParkedSlot(registry, channel, slot) {
  if (!slot.waiting || registry.get(slot.job.transferId) !== slot) return
  registry.delete(slot.job.transferId)
  channel.emitUpdated(slot.spaceId, slot.job.shareId)
}

// The one place an abort reaches the engine, and only once a fetch is in flight there. It names the
// download's transferId, so a mirror fetching the same bytes keeps its own fetch.
function abortFetch(slot, opts) {
  if (slot.fetching) getOverlay()?.cancelFetch(slot.contentHash, { ...opts, by: slot.job.transferId })
}

// The pending row this engine wrote for a transfer: the bee also holds rows it never wrote.
async function ownedPendingRow(channel, transferId) {
  const spaceId = transferId.split('|')[0]
  for (const row of await listPendingForSpace(spaceId)) {
    if (channel.ownsPendingRow(row) && channel.transferIdForRow(spaceId, row) === transferId) return { spaceId, row }
  }
  return null
}

function noteCancelWhileOwnerAway(ownerKey) {
  if (ownerKey && !isOwnerOnline(ownerKey)) tipHint(TIP_HINT.CANCELLED_WAITING)
}

// job: { spaceId, pendingKey, path, relPath, shareId, transferId, contentHash, size, sourceSeq,
//        ownerKey, verifyKey, finalPath, prevBytes, ... } — built by download-job.js.
//
// Three memories deliberately outlive the slot: pausedHashes (the user's pause), terminalCodes
// (a terminal verdict whose durable write failed) and the stall retries (a retry in flight); the
// fourth is the durable pending row. The durable-write policy is not uniform — the table is in
// solution-architecture.md under pause / resume transfers.
//
// `hasOverlay` asks whether the overlay takes fetches: present, and its gate not drained
// (drainFetchSlots in fetch-gate.js).
export function createOverlayDownloadEngine(channel, { fetchImpl = fetchContentToFile, hasOverlay = () => !!getOverlay() && !fetchSlotsDrained(), freeBytes = freeBytesFor, stallRetry = {}, dirExists = defaultDirExists, dirWritable = folderWritable, dirAcceptsWrite = folderAcceptsWrite, now = Date.now } = {}) {
  const registry = new Map() // transferId -> slot (download-start.js makeSlot)
  // Every destination a slot holds: a name a running transfer writes is taken whether or not its
  // partial exists yet.
  const activeDests = () => [...registry.values()].map((slot) => slot.finalPath)
  // The marker is the user's intent — it outranks every automatic resume — and its hash lets a
  // later discard still tell the holder we stopped.
  const pausedHashes = createPausedHolders({ notifyStopped: (hash) => getOverlay()?.notifyTransferStopped(hash) })
  // transferId -> ErrorCode for a terminal failure (isTerminalFault) whose durable write FAILED.
  // The row is the only thing that keeps a terminal row out of the next re-drive; when it cannot
  // be written, this keeps the verdict for the life of the process. Cleared by the same three
  // things that clear a durable errorCode: the user's Resume click, a discard, and a restart on
  // republished content.
  const terminalCodes = new Map()

  // Whether the owner can serve this transfer: online, and not saying its source is out of reach.
  // Every "wait for the owner" rule asks this, so a missing source holds a download as an offline
  // owner does and the source's return resumes it as the owner's return would.
  const ownerOnline = (t) => (channel.isOwnerOnline ?? isOwnerOnline)(t.ownerKey) &&
    !ownerSourceMissing(t.ownerKey, t.spaceId, t.shareId ?? t.job?.shareId, t.relPath ?? t.job?.relPath)
  const pauseReasonFor = (job) => ownerPauseReason(ownerOnline(job))
  const makeDestProbe = destProbeFactory({ dirExists, dirWritable, dirAcceptsWrite, freeBytes })
  // A TREE job is probed at its root: the folders below it are the job's own to create.
  const destProbeFor = (job) => makeDestProbe(job.layout === LAYOUT.TREE && job.destRoot ? job.destRoot : path.dirname(job.finalPath), job.finalPath)

  // Never throws: the caller still emits the error (the transfer DID fail); the warn adds that the
  // failure is not durable. Only the codes isTerminalFault names are remembered — anything else
  // would grow the map for the life of the worker without ever being read.
  async function recordTerminal(job, code, { refusedByPreflight = false } = {}) {
    try {
      await recordPendingError(job.spaceId, job.pendingKey, code, { refusedByPreflight })
      terminalCodes.delete(job.transferId)
    } catch (err) {
      if (isTerminalFault(code)) terminalCodes.set(job.transferId, code)
      log.warn('could not persist the transfer error — auto-resume is suppressed only until restart:', job.relPath, code, '-', err.message)
    }
  }

  // The single terminal-failure exit, so the audit row cannot depend on which channel is driving.
  // recordTerminal stays at its call sites: the supersede-restart deliberately does not await it.
  function failTerminal(job, code) {
    recordTransferOutcome(job, 'error', code)
    channel.emitError(job, code)
    channel.emitUpdated(job.spaceId, job.shareId)
  }

  // One timer per stalled transfer, cleared on pause, cancel, supersede and teardown. pokeResume
  // is taken by reference because the reconcile is built below this.
  const retries = createStallRetry({
    registry,
    pausedHashes,
    ownerOnline,
    channel,
    pokeResume: (ownerKey, spaceId) => reconcile.resumeForOwner(ownerKey, spaceId),
    getPendingFor,
    pauseReasonFor,
    log,
    opts: stallRetry,
  })

  // A deliberate Resume/download click, or a discard, ends every automatic memory of the transfer:
  // an inherited dry counter would park the click after one try, a kept marker would suppress
  // every later auto-resume.
  function forgetIntent(transferId) {
    pausedHashes.supersede(transferId)
    terminalCodes.delete(transferId)
    retries.cancel(transferId)
  }

  const settle = createFetchSettle({
    registry, terminalCodes, retries, channel, log,
    fetchImpl, hasOverlay, ownerOnline, destProbeFor, discardPartial, pauseReasonFor,
    recordTerminal, failTerminal, restartAfterSupersede: (job) => starter.restartAfterSupersede(job),
  })
  const starter = createStart({
    registry, pausedHashes, channel, log, hasOverlay, ownerOnline, destProbeFor,
    pauseReasonFor, recordTerminal, failTerminal, runFetch: settle.run,
  })
  const ownerWait = createOwnerWait({ channel, registry, pausedHashes, terminalCodes, ownerOnline, makeDestProbe, dirExists, now })
  const reconcile = createReconcile({
    registry, pausedHashes, terminalCodes, retries, channel, log, hasOverlay, start: starter.start, cancelByKey, discardPartial, activeDests, faultCleared: ownerWait.faultCleared,
  })

  // The owner re-published this source (advertise with a null hash → hash → setMaterializedHash)
  // and cannot serve the OLD content in between, so the in-flight fetch is doomed: abort it
  // WITHOUT a terminal event and release the slot to the pending row — files.js derives
  // 'preparing' / 'unavailable' from the null-hash head, and the materialized-hash append restarts
  // the download via the reconcile, however long the re-hash takes. A user pause/cancel or a
  // supersede that already claimed the slot outranks this.
  function releaseForRepublish(transferId) {
    const slot = registry.get(transferId)
    if (!slot || slot.cancelled || slot.paused || slot.restartJob || slot.republishing) return false
    slot.republishing = true
    log.debug('overlay download parked — owner is re-hashing the source:', slot.job.relPath)
    if (slot.fetching) abortFetch(slot, { discardPartial: true, signal: false })
    else settle.releasePark(transferId, slot) // no fetch to settle it → release now
    return true
  }

  // Stop the fetch but KEEP the partial + pending row so a later start() resumes it. With no
  // slot the fetch already settled (a dropped connection beat the click) — the row is still
  // pending, so record the intent anyway: without the marker the next reconnect auto-resumes a
  // download the user just paused.
  function pause(transferId) {
    const slot = registry.get(transferId)
    retries.cancel(transferId)
    memberWaits.cancel(transferId)
    if (!slot) { pausedHashes.remember(transferId, null); return true }
    slot.paused = true
    pausedHashes.remember(transferId, slot.contentHash) // so a later discard can signal STOPPED
    abortFetch(slot, { discardPartial: false })
    releaseParkedSlot(registry, channel, slot)
    return true
  }

  // A user's explicit download/resume click outranks a manual-pause marker. Cleared HERE rather
  // than only in start(), because an attempt that dies before start() (an unreadable catalog, an
  // owner that just went offline) would otherwise leave the marker set — and a set marker makes
  // the reconcile skip the row as "manually paused" forever.
  function clearPauseMarker(transferId) {
    forgetIntent(transferId)
  }

  // Discard: stop + drop the partial + pending row. Works in-flight (the slot is left for the
  // fetch task to honor `cancelled`) and on a paused/restart-orphaned row (no slot; partial
  // resolved from the pending finalPath).
  async function cancelByKey(spaceId, pendingKey, transferId) {
    memberWaits.cancel(transferId)
    const slot = registry.get(transferId)
    const pending = await getPendingFor(spaceId, pendingKey)
    if (slot) {
      slot.cancelled = true
      abortFetch(slot, { discardPartial: true })
      releaseParkedSlot(registry, channel, slot)
    } else {
      // The slot is gone but the holder still shows us paused: tell it we stopped.
      pausedHashes.notify(transferId)
    }
    retries.cancel(transferId)
    // The durable row FIRST. Everything after it is destructive and in-memory-only, so a failed
    // clear must not leave the row alive with its partial deleted and its manual-pause marker
    // dropped — that combination auto-resumes from zero a transfer the user paused and discarded.
    try {
      await clearPending(spaceId, pendingKey)
    } catch (err) {
      log.warn('could not clear the pending row on discard:', pendingKey, '-', err.message)
      channel.emitUpdated(spaceId, transferIdParts(transferId)?.shareId)
      throw err
    }
    forgetIntent(transferId)
    const finalPath = pending?.finalPath
    if (finalPath) discardPartial(finalPath)
    channel.emitCancelled(spaceId, transferId, pendingKey, pending)
    channel.emitUpdated(spaceId, transferIdParts(transferId)?.shareId)
    return pending
  }

  // Stop + discard a transfer addressed by its id alone. A live slot carries the spaceId +
  // pending key; with none the fetch already settled, so resolve them from the pending ROW — the
  // id names the row but cannot rebuild a folder pendingKey, which embeds the share NAME the id
  // does not carry. A folder click on an unhashed file leaves only a wait; false when none exist.
  async function cancel(transferId) {
    const slot = registry.get(transferId)
    if (slot) {
      noteCancelWhileOwnerAway(slot.job.ownerKey)
      await cancelByKey(slot.spaceId, slot.pendingKey, transferId)
      return true
    }
    if (typeof transferId !== 'string') return false
    const found = await ownedPendingRow(channel, transferId)
    if (!found) return memberWaits.cancel(transferId)
    noteCancelWhileOwnerAway(found.row.ownerKey)
    await cancelByKey(found.spaceId, found.row.filePath, transferId)
    return true
  }

  // The source file changed under an in-flight transfer. Abort the stale fetch + discard the
  // partial, then restart against the new contentHash from byte 0 — WITHOUT a terminal event, so
  // the UI shows a continuous "restarting". The restart runs from the aborted fetch's settle (or
  // start()'s pre-fetch guard), so the stable transferId is never reused while the old fetch is
  // still settling. expectedHash guards the read-decide-supersede gap: if the slot completed or
  // was replaced during the caller's awaits, the supersede is a no-op.
  function supersede(transferId, newJob, expectedHash) {
    const slot = registry.get(transferId)
    if (!slot || !newJob) return false
    if (expectedHash !== undefined && slot.contentHash !== expectedHash) return false
    // restartJob outranks a republish-park (settle-verdict.js), so a supersede that lands while
    // the slot is parking still restarts on the new hash.
    slot.cancelled = true
    // The new job is rebuilt from the catalog, so carry the lane the original was admitted on: a
    // supersede is not the user changing their mind about how urgent this download is.
    slot.restartJob = { ...newJob, express: newJob.express ?? slot.job?.express }
    // signal:false — a system-initiated restart on a new hash, not a user stop. The restart's
    // content-request re-establishes the holder's serve row on the same path, so STOPPED would
    // only blink the downloader's avatar off.
    abortFetch(slot, { discardPartial: true, signal: false })
    channel.emitSuperseded?.(newJob)
    return true
  }

  return {
    start: starter.start,
    pause,
    isPaused: (transferId) => pausedHashes.has(transferId),
    clearPauseMarker,
    cancel, cancelByKey,
    cancelMany: createListingCancel({ registry, pausedHashes, retries, channel, log, abortFetch, discardPartial, forgetIntent }),
    resumeForOwner: reconcile.resumeForOwner,
    reconcileOnAppend: reconcile.reconcileOnAppend,
    dropRemoved: reconcile.dropRemoved,
    supersede,
    releaseForRepublish,
    has: (transferId) => registry.has(transferId),
    // Null for no slot; a held slot is either parked behind the gate or fetching.
    phase: (transferId) => { const slot = registry.get(transferId); return !slot ? null : slot.waiting ? 'waiting' : 'active' },
    hasLanded: (transferId) => settle.landed.has(transferId),
    // For a batch that must not resolve a name a sibling batch already took.
    activeDests,
    // The destination questions about a folder, for a batch judged before any job exists.
    destProbe: (dir) => makeDestProbe(dir, null),
    awaitsOwner: ownerWait.awaitsOwner,
    takeUnblocked: ownerWait.takeUnblocked,
    activeSlots: () => registry.entries(),
    // test seam
    _registry: registry,
    _stallRetries: retries.records,
  }
}
