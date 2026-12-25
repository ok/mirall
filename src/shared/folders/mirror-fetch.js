// The per-entry fetch: everything between "the pass decided it wants this file" and "the bytes are
// at the natural name".
//
// It is separate from the pass because it owns what a pass must not: the in-flight fetches of each
// mount, the paused-stop markers left with holders, the per-(file, hash) attempt budget and the
// integrity rows. A pass can be abandoned and restarted; these survive it.

import path from 'bare-path'
import fs from 'bare-fs'
import { createPausedHolders } from '../transfer/overlay/paused-holders.js'
import { getOverlay } from '../transfer/overlay/overlay-instance.js'
import { createIntegritySeen } from './mirror-budgets.js'
import { createAttemptBudget } from './mirror-budgets.js'
import { getSpace } from '../spaces/space.js'
import { RESOLVE_OUTCOME, recordResolved } from '../audit/audit-log.js'
import { selfActor, spaceRef, targetRef } from '../audit/audit-record.js'
import { OUTCOME, TARGET_KIND } from '../contract/audit-kinds.js'
import { createLogger } from '../core/logger.js'

import { shareDecoKey } from '../contract/decoration-key.js'
import { entryRef } from '../contract/entry-ref.js'
import { CODES } from '../contract/errors.js'
import { AppError } from '../core/errors.js'
import { getForeignPollIntervalMs } from '../core/runtime-config.js'
import { claimFetch, dropFetchClaim, fetchClaimedBy, isSmallFetch } from '../transfer/overlay/fetch-gate.js'
import { classifyMiss, isTerminalFault } from '../transfer/overlay/fetch-policy.js'
import { callVendor, runGatedFetch } from '../transfer/overlay/fetch-run.js'
import { FETCH_OWNER_MIRROR } from '../transfer/overlay/fetch-gate.js'
import { copyToTarget, targetFingerprint, targetIsAs } from '../transfer/overlay/engine/transfer/target.js'
import { overlayHashFile } from '../transfer/overlay/overlay-hash.js'
import { getVerifiedHash, getVerifiedRecord, isVerifiedUnchanged, markVerified } from '../transfer/files.js'
import { fingerprintMatches } from '../transfer/verified-copy.js'
import { freeBytesFor } from '../transfer/free-space-probe.js'
import { shortfall } from '../transfer/free-space.js'
import { PARTIAL_SUFFIX } from '../transfer/partial-suffix.js'
import { pathFromMount } from './path-guard.js'
import { transferIdFor } from '../transfer/transfer-id.js'
import { memberWaits } from '../network/share-wait.js'
import { announceShareReceived } from '../network/share-received.js'
import { SHARE_WAIT_SOURCE } from '../transfer/share-wait-set.js'
import { pauseMount, pauseMountForIoError } from './foreign-pause.js'
import { emitMirrorEvent } from './mirror-signals.js'
import { MIRROR_DELETE, classifyLocalCopy, mayDeleteMirrorCopy, mayOverwriteInPlace, mirrorKey } from './mirror-policy.js'
import { STATUS_MOUNT_GONE, faultFromError, statusForFaultCode } from './mount-fault.js'
import { mountRootAvailable } from './publish-service.js'
import { shareLabel } from '../shares/share-label.js'
import { tipHint, TIP_HINT } from '../tips/tip-hints.js'

const log = createLogger('mirror-fetch')

// Injected by foreign-folders.js: the loop generation and the per-mount sync state belong to the
// module that owns the mount's life.
let state = null
let loops = null
let passWriter = null

export function initMirrorFetch(d) {
  state = d.state
  loops = d.loops
  passWriter = d.passWriter
}

const mirrorGen = (key) => loops.generationOf(key)

// The files each mirror is fetching right now, mirrorKey → relPath → record: contentHash so
// stopForeignLoop can abort the in-flight overlay download, relPath so foreignFetchActive can
// identify the row.
//
// The record is written before the first await past the slot re-check, so a stop landing while
// the pass makes a folder or moves a local edit aside finds it. `issued` turns true when the vendor
// is asked. Before that the row is not downloading, and a stop only drops the record, which tells
// the pass to ask no holder: cancelling in the vendor would cancel this caller's next fetch of
// the hash.
const activeOverlayFetches = new Map()
// The paused-stop markers this mount left with holders, so a later unmount can still tell them we
// stopped rather than leaving their "who is downloading" row paused until the 5-min sweep.
// One marker per file, by transferId, since a pause can stop several.
const pausedHolders = createPausedHolders({ notifyStopped: (hash) => getOverlay()?.notifyTransferStopped(hash) })
const pausedByMount = new Map()   // mirrorKey → Set<transferId>

function rememberPaused(key, { transferId, contentHash }) {
  pausedHolders.remember(transferId, contentHash)
  if (!pausedByMount.has(key)) pausedByMount.set(key, new Set())
  pausedByMount.get(key).add(transferId)
}

function supersedePaused(key, transferId) {
  pausedHolders.supersede(transferId)
  pausedByMount.get(key)?.delete(transferId)
}

function stopPaused(key) {
  for (const transferId of pausedByMount.get(key) ?? []) pausedHolders.stop(transferId)
  pausedByMount.delete(key)
}

// Is the mirror loop actively fetching THIS row? Consulted by the worker's share:list-files
// derivation so a materializing mirror row reports 'downloading'.
export function foreignFetchActive(spaceId, shareId, relPath) {
  return !!activeOverlayFetches.get(mirrorKey(spaceId, shareId))?.get(relPath)?.issued
}

// The paths the mirror loop is fetching right now, for a folder row that counts what is under way.
export function foreignFetchPaths(spaceId, shareId) {
  const flights = activeOverlayFetches.get(mirrorKey(spaceId, shareId))
  return flights ? [...flights.values()].filter((f) => f.issued).map((f) => f.relPath) : []
}

const integritySeen = createIntegritySeen({
  onCap: (mountKey, limit) => log.warn('mirror integrity rows capped at', limit, 'for', mountKey,
    '— further hash mismatches on this mount are logged but not audited until it is remounted'),
})

// How many times this mount has failed to land a given (file, hash), and when to stop asking.
// Budgeted, not blocked: the overlay is multi-source, and the first holder serving bad bytes must
// not condemn content a second holder can serve. In memory rather than durable — the mirror is
// catalog-driven and must not grow a row per file — so a remount forgives it.
const attempts = createAttemptBudget()

// The ONE thing a mirror audits. contract/audit-kinds.js deliberately records no per-file folder
// sync, and this is not sync bookkeeping: it is a claim about what a member of this space served.
export function recordMirrorIntegrityFailure(mount, share, entry) {
  const mountKey = mirrorKey(mount.spaceId, mount.shareId)
  if (!integritySeen.admit(mountKey, entry.relPath, entry.contentHash)) return
  recordResolved('security.integrity_failure', async () => {
    const space = await getSpace(mount.spaceId)
    return {
      actor: selfActor(),
      space: spaceRef(mount.spaceId, space?.name ?? null),
      target: targetRef(TARGET_KIND.FILE, entry.relPath ?? null, path.basename(entry.relPath || '') || null),
      subject: {
        bytes: entry.size ?? null,
        ownerKey: mount.ownerKey ?? null,
        folder: shareLabel(share),
        shareId: mount.shareId ?? null,
      },
      outcome: OUTCOME.ERROR,
      code: 'TRANSFER_CHECKSUM',
    }
  }, { context: { share: mount.shareId?.slice(0, 12) } }).then((outcome) => {
    if (outcome === RESOLVE_OUTCOME.LOST) integritySeen.release(mountKey, entry.relPath, entry.contentHash)
  })
}

// A mirror is owner-authoritative: the owner's bytes belong at the natural name (pinned by
// mirror-local-edit.test.js) — but never at the cost of the user's. Before the fetch renames over
// the local file, prove it is one we delivered: the verified record is that ancestor and `diskHash`
// is already computed, so the check costs one bee read on a file about to be overwritten anyway.
// Anything we cannot vouch for is moved aside first; the owner's version then lands at the
// canonical path. Nothing is moved once `halted` says the pass was stopped: the move is the one step
// a stop cannot take back, and the slow part before it is the ancestor read.
async function preserveLocalEdit(mount, entry, { verifyKey, diskHash, abs, localRelPath, halted }) {
  // Path-qualified: the ancestor authorises overwriting THIS file, so a record written for anywhere
  // else — a manual download of the same share path, which lands in the downloads folder and
  // rewrites the same key — must not answer for it. No record leaves the verdict UNKNOWN, which
  // fails closed into a conflict copy.
  const ancestorHash = await getVerifiedHash(mount.spaceId, verifyKey, { expectLocal: localRelPath }).catch(() => null)
  if (mayOverwriteInPlace(classifyLocalCopy({ diskHash, ownerHash: entry.contentHash, ancestorHash }))) return false
  if (halted()) return false

  const { conflictRel, release } = state.claimConflictRel(mount, entry.relPath)
  try {
    await fs.promises.rename(abs, pathFromMount(mount.mountPath, conflictRel))
    log.warn('mirror conflict on', entry.relPath, '- the local copy was not the one we delivered; kept it as', conflictRel)
    tipHint(TIP_HINT.MIRROR_EDITED, { spaceId: mount.spaceId, shareId: mount.shareId })
    return true
  } catch (err) {
    // Could not move it aside, so do not overwrite it either: leaving the mirror one file stale is
    // recoverable on the next tick, and destroying the edit is not.
    log.error('could not preserve a locally-edited mirror file — leaving it untouched:', entry.relPath, '-', err.message)
    throw new AppError(CODES.TRANSFER_PERMISSION, 'could not preserve a local edit')
  } finally {
    release()
  }
}

// The delete leg's evidence, the same ancestor preserveLocalEdit reads: is the file at `localRel`
// (lstat'ed as `onDisk`) still the copy this mirror delivered for `ownerKey`? Only a record that
// fingerprinted the landing answers without a read; otherwise a hash equal to the recorded one
// does. A non-file, or no record of a landing at this path, is not ours.
export async function mirrorDeleteDecision(mount, ownerKey, localRel, onDisk) {
  if (!onDisk.isFile()) return MIRROR_DELETE.KEEP
  let rec = null
  try { rec = await getVerifiedRecord(mount.spaceId, entryRef(mount.shareId, ownerKey)) } catch (err) {
    log.debug('could not read the landing record before deleting a mirror file:', localRel, '-', err.message)
    return MIRROR_DELETE.RETRY
  }
  if (!rec?.hash || rec.local !== localRel) return MIRROR_DELETE.KEEP
  if (typeof rec.mtime === 'number' && fingerprintMatches(rec, onDisk, undefined, { expectLocal: localRel })) return MIRROR_DELETE.DELETE
  let diskHash = null
  try {
    diskHash = await beating(mirrorKey(mount.spaceId, mount.shareId), () => overlayHashFile(pathFromMount(mount.mountPath, localRel)))
  } catch (err) {
    log.debug('could not hash a mirror file before deleting it:', localRel, '-', err.message)
    return MIRROR_DELETE.RETRY
  }
  return mayDeleteMirrorCopy(classifyLocalCopy({ diskHash, ancestorHash: rec.hash })) ? MIRROR_DELETE.DELETE : MIRROR_DELETE.KEEP
}

// Overlay share: the bytes never enter a drive, so the mirror fetches the file by
// its content hash straight to the mount path (hash-verified by the overlay). No
// ensureRemote/release handshake — the holder serves on demand, gated by the
// serve ACL. A null contentHash means the owner is still hashing; retry next tick.
// A local I/O failure pauses the mount via the shared pauseMountForIoError
// classification (full disk / permission / vanished mount); one it declines to pause for is
// charged to the file; anything else is a logged fetch miss.
async function handleOverlayMirrorFetchError(mount, share, entry, err, { diag, writer, dir }) {
  // Order matters: a local I/O fault pauses the mount and is NOT a peer act. Auditing it would
  // blame a holder for our own full disk. A pause is a deliberate stop, and its diag says so.
  if (await pauseMountForIoError(mount, err, { writer, dir })) { diag.finish('paused'); return }
  diag.finish('failed')
  if (faultFromError(err)) {
    chargeLocalFault(mount, entry, 'overlay mirror fetch hit a local fault the folder does not confirm:', err)
    return
  }
  const code = err?.code === 'EHASHMISMATCH' ? CODES.TRANSFER_CHECKSUM : null
  if (!code) {
    log.debug('overlay mirror fetch failed:', entry.relPath, '-', err.message)
    return
  }
  log.warn('overlay mirror integrity failure — holder served bytes not matching the content hash:', entry.relPath)
  recordMirrorIntegrityFailure(mount, share, entry)
  // Checksum is the only terminal fault reachable here — every local I/O fault was paused or
  // charged above, and the engine's other terminal codes describe a destination this pass either
  // preflights (mountCanTake) or pauses the mount for. Charged to a budget rather than blocked
  // outright, so another holder can still serve the same content.
  if (!isTerminalFault(code)) return
  const key = mirrorKey(mount.spaceId, mount.shareId)
  const spent = attempts.fail(key, entry.relPath, entry.contentHash)
  if (attempts.exhausted(key, entry.relPath, entry.contentHash)) {
    log.warn('mirror stopped asking for a file whose holders keep failing its hash:', entry.relPath, 'after', spent, 'attempts')
  }
}

// Why this entry will not be fetched, or null to go ahead. All three sit BELOW the caller's
// 'present' returns: an unreachable owner and a spent budget must still let a file already on disk
// be adopted, or a fully-mirrored mount can never converge.
export function fetchSkipReason(mount, entry, opts) {
  if (!entry.contentHash) return 'missing'
  if (opts.noFetch) return 'missing'
  // 'blocked', deliberately not 'no-peers': that means "nobody is out there", which ends the whole
  // pass — a corrupt file must not stop the mirror fetching the rest of the folder.
  if (attempts.exhausted(mirrorKey(mount.spaceId, mount.shareId), entry.relPath, entry.contentHash)) return 'blocked'
  return null
}

// One probe per pass, not one per file. Both questions are about the VOLUME, so asking them per
// catalog entry is thousands of blocking syscalls answering the same thing — the shape
// files.js::createDirProbe already exists for on the listing side.
export function createMountProbe(mount) {
  let root = null
  let free = null
  return {
    rootAvailable: () => (root ??= mountRootAvailable(mount.mountPath)),
    freeBytes: () => (free ??= freeBytesFor(mount.mountPath)),
  }
}

// The same two preflights the download engine runs (download-root-unavailable.test.js pins them
// there). Without the first, fetchOverlayEntry's mkdir -p silently RECREATES a mount root the user
// deleted and materializes into a resurrected empty tree.
//
// They settle differently on purpose. A missing root and an exhausted volume are mount-wide, so
// they pause. A single file that will not fit is about THAT file: pausing the mount for it would
// strand every other file in the folder, and the engine keeps the same decision per row.
async function mountCanTake(mount, entry, abs, { probe, writer }) {
  if (!probe.rootAvailable()) {
    await pauseMount(mount, STATUS_MOUNT_GONE, null, { writer })
    return false
  }
  const freeBytes = probe.freeBytes()
  // Short of the headroom with nothing requested at all: the volume is out, not this file.
  if (shortfall({ freeBytes, needBytes: 0 }) > 0) {
    await pauseMount(mount, statusForFaultCode(CODES.TRANSFER_DISK_FULL), CODES.TRANSFER_DISK_FULL, { writer })
    return false
  }
  // A resumed partial has already taken its bytes from the volume; charging for them twice would
  // refuse a transfer that is nearly done.
  let allocatedBytes = 0
  try { allocatedBytes = fs.statSync(abs + PARTIAL_SUFFIX).blocks * 512 || 0 } catch {}
  if (shortfall({ freeBytes, needBytes: entry.size || 0, allocatedBytes }) > 0) {
    log.warn('mirror skipped a file this volume cannot hold:', entry.relPath, 'needs', entry.size, 'bytes')
    return false
  }
  return true
}

// An entry with no hash is one the owner is still hashing, and every tick walks it again while it
// does — so the tick is what re-announces the wait.
function trackShareWait(mount, entry, opts) {
  const transferId = transferIdFor(mount.spaceId, mount.shareId, entry.relPath)
  if (entry.contentHash) memberWaits.resolve(transferId)
  else if (!opts.noFetch) memberWaits.wait(mount.ownerKey, transferId, SHARE_WAIT_SOURCE.MIRROR)
  return transferId
}

// ENOENT is the only stat failure that means "nothing is there, the path is free to write". Every
// other one means something IS there that we could not read — and the fetch renames over it
// regardless of whether we could stat it, since rename needs permission on the DIRECTORY, not the
// file. Swallowing them all made the preserve step fail open in exactly the case it exists for: an
// unreadable local file looked absent and was overwritten without a copy.
async function statLocal(abs, entry) {
  try {
    return { onDisk: await fs.promises.stat(abs), unreadable: false }
  } catch (err) {
    if (err?.code === 'ENOENT') return { onDisk: null, unreadable: false }
    log.debug('could not stat a mirror path before materializing:', entry.relPath, '-', err.message)
    return { onDisk: null, unreadable: true }
  }
}

export async function materializeOverlayFile(mount, share, entry, opts = {}) {
  const plan = await planOverlayFile(mount, share, entry, opts)
  return typeof plan === 'string' ? plan : await plan.fetch()
}

// The half of a materialize that judges the disk: resolves the entry's outcome when nothing has to
// be fetched, else the fetch, still to be run. A mount's entries are planned one at a time, and
// only the fetches overlap; the plan holds the entry's name until its fetch has ended, so exactly
// one of `fetch` and `release` must be called.
/** @returns {Promise<string | { small: boolean, fetch: () => Promise<string>, release: () => void }>} */
export async function planOverlayFile(mount, share, entry, opts = {}) {
  const hashOf = opts.hashOf || overlayHashFile
  const streamKey = mirrorKey(mount.spaceId, mount.shareId)
  // A pass binds its synced set and collision map when it starts; a lone call binds them here.
  if (!opts.synced) state.renamedFor(mount)
  // Overlay content hashes are leaf/size-prefixed, NOT plain blake2b — compare
  // the on-disk copy with the overlay hasher, or the skip/adopt checks never
  // match and the mirror re-fetches every file every tick.
  const { localRelPath, release } = await state.claimLocalRel(mount, entry.relPath, entry.contentHash, hashOf, opts.synced || state.syncedSetFor(mount),
    { wait: (run) => beating(streamKey, run) })
  let fetch = null
  try {
    const judged = await judgeOverlayFile(mount, share, entry, { ...opts, hashOf, streamKey, localRelPath })
    if (typeof judged === 'string') return judged
    fetch = judged
  } finally {
    if (!fetch) release()
  }
  return { small: isSmallFetch(entry.size), fetch: () => fetch().finally(release), release }
}

// Resolves an outcome, or the function that fetches the file.
async function judgeOverlayFile(mount, share, entry, opts) {
  const { hashOf, streamKey, localRelPath } = opts
  const verifyKey = entryRef(mount.shareId, entry.relPath)
  const transferId = trackShareWait(mount, entry, opts)
  // Fall back to the LIVE generation rather than undefined: loops.stopped compares against it, so
  // an absent gen would read as 'stopped' and refuse every fetch. A caller without one still gets
  // the check it needs — a stop landing during the waits below.
  const gen = opts.gen ?? mirrorGen(streamKey)
  const writer = passWriter(mount, gen)
  const abs = pathFromMount(mount.mountPath, localRelPath)
  // Before the stat and the hash, so whatever is written from here on shows as a change.
  const seen = targetFingerprint(abs)
  const { onDisk, unreadable } = await statLocal(abs, entry)
  // Retained past the checks below: it is the evidence the ancestor comparison needs, and a pass
  // hashes a file at most once (foreign-mirror-rehash.test.js).
  let diskHash = null
  if (onDisk?.isFile() && entry.contentHash) {
    // Already-mirrored file: the verified record skips the full re-hash the poll
    // would otherwise run over every file each tick; only hash on a cache miss. No `expectLocal`
    // is needed: `abs` is the path claimLocalRel just chose for these bytes, so a record
    // this mount wrote describes that same file.
    if (await isVerifiedUnchanged(mount.spaceId, verifyKey, entry.contentHash, entry.size, onDisk)) return 'present'
    try {
      diskHash = await beating(streamKey, () => hashOf(abs))
      if (diskHash === entry.contentHash) {
        // `onDisk` is the stat the hash above was taken against, so it fingerprints these bytes.
        await markVerified(mount.spaceId, verifyKey, entry.contentHash, { local: localRelPath, stat: onDisk })
        return 'present'
      }
    } catch (err) { log.debug('overlay hash skipped on disk:', err.message) }
  }
  const skip = fetchSkipReason(mount, entry, opts)
  if (skip) return skip
  // A manual download of the same file may already be in flight (mounted mid-download): fetching it
  // here too would interleave two producers on one decoration key and duplicate the bytes. A cheap
  // early-out so we do not queue for a slot to do it; the claim taken past the gate decides. Another
  // OWNER only — our own overlapping pass (a tick racing an adopted initial scan) is serialised by
  // activeOverlayFetches and must not be refused here (foreign-mirror-inflight.test.js).
  const claimedBy = fetchClaimedBy(transferId)
  if (claimedBy && claimedBy !== FETCH_OWNER_MIRROR) return 'missing'
  // Below the claim check on purpose: charging a file the download engine already owns against our
  // own free space would refuse it over bytes that engine has already reserved.
  if (!(await mountCanTake(mount, entry, abs, { probe: opts.probe || createMountProbe(mount), writer }))) return 'blocked'
  // Never express: a background materialize must not outrank a click. Tagged so the mirror's close
  // drains only its own parked passes.
  let overlay = null
  return () => runGatedFetch({
    size: entry.size,
    holder: mount.ownerKey,
    owner: FETCH_OWNER_MIRROR,
    wait: (acquire) => beating(streamKey, acquire),
    // The stop the catalog walk tests at every entry, and the overlay, which can be torn down while
    // a pass is parked; the fetch uses the overlay read here. Deliberately NOT the owner's
    // reachability, unlike the download engine past its own slot wait: this is reached from
    // materializeCatalogFile, which callers drive one entry at a time against mounts whose owner is
    // unreachable by construction. The window it would close — the owner leaving while this entry
    // is parked on the shared slot — is already bounded, because the fetch then returns 'no-peers'
    // and ends the whole pass. One peer wait, once, not a spin.
    recheck: () => {
      if (writer.stopped()) return 'stopped'
      overlay = getOverlay()
      return overlay ? null : 'no-overlay'
    },
    abandon: () => 'missing',
    holding: (ask) => fetchOverlayEntry(mount, share, entry, {
      ask, overlay, abs, verifyKey, localRelPath, streamKey, writer, diskHash, localExists: !!onDisk || unreadable, seen,
    }),
  })
}

// Heartbeat across a wait of unbounded length: a pass waiting on it is in flight as far as
// pass-liveness is concerned, and a wait longer than the stall window would read as a wedge and be
// restarted, so stamping progress either side of it is not enough. A slot wait and a hash of a
// large local file are both such waits.
async function beating(streamKey, work) {
  loops.noteProgress(streamKey)
  const beat = setInterval(() => loops.noteProgress(streamKey), getForeignPollIntervalMs())
  beat.unref?.()
  try {
    return await work()
  } finally {
    clearInterval(beat)
    loops.noteProgress(streamKey)
  }
}

// One level at a time rather than bare-fs's recursive mkdir, which reports a refused create as the
// ENOENT of its follow-up stat: that would hide a permission or full-disk fault from the
// classification. The mount root itself is the caller's to have checked.
async function mkdirUnderMount(mountPath, localRelPath) {
  let dir = mountPath
  for (const segment of localRelPath.split('/').slice(0, -1)) {
    dir = pathFromMount(dir, segment)
    try { await fs.promises.mkdir(dir) } catch (err) {
      if (err?.code !== 'EEXIST') throw err
    }
  }
}

// The gated half of a materialize, run holding the slot: everything past it owns a chunk
// scheduler, a watchdog, an fd and a ticker. `overlay` is the one the re-check past the slot wait
// found live.
async function fetchOverlayEntry(mount, share, entry, { ask, overlay, abs, verifyKey, localRelPath, streamKey, writer, diskHash = null, localExists = false, seen }) {
  const transferId = transferIdFor(mount.spaceId, mount.shareId, entry.relPath)
  // The in-flight record, written now and issued at the vendor call (activeOverlayFetches says why).
  const inflight = { contentHash: entry.contentHash, relPath: entry.relPath, transferId, issued: false }
  const flights = activeOverlayFetches.get(streamKey) ?? new Map()
  activeOverlayFetches.set(streamKey, flights.set(entry.relPath, inflight))
  const stopped = () => flights.get(entry.relPath) !== inflight
  // A pause or relocate invalidates the generation before it stops the loop, so either one counts.
  const halted = () => stopped() || writer.stopped()
  // Runs BEFORE any fault policy: a pause stops the loop, whose stop path cancels whatever fetch
  // the record names. A record still set would have it cancel a fetch that already ended, which the
  // vendor keeps as a cancel for this caller's next fetch of the hash, and tell its holder we
  // paused it.
  // The claim is not part of it and stays held until the settle below.
  const dropRecord = () => {
    if (!stopped()) flights.delete(entry.relPath)
  }
  // The same local I/O classification the fetch below gets: a folder we cannot create is a full
  // disk, a permission fault or a vanished mount, and pauses the mount like one.
  try { await mkdirUnderMount(mount.mountPath, localRelPath) } catch (err) {
    dropRecord()
    if (await pauseMountForIoError(mount, err, { writer })) return 'missing'
    throw err
  }
  // Mirror download bar with speed/ETA.
  const total = entry.size || 0
  const decoKey = shareDecoKey(mount.shareId, entry.relPath)
  // Taken past the gate, not before it: holding it while queued would make the engine attach to a
  // fetch that has not started. Whoever holds it owns the decoration key until they release. Not
  // taken at all by a pass that was stopped.
  const releaseClaim = halted() ? null : claimFetch(transferId, FETCH_OWNER_MIRROR)
  if (!releaseClaim) { dropRecord(); return 'missing' }
  let res = null
  let attempted = false
  let diag = null
  let expectTarget = seen
  // Everything from here is inside the try, so no throw between the claim and the fetch can leak it,
  // and a failed fetch is settled before the finally releases the claim.
  try {
    // The wait for a slot is unbounded. A file written meanwhile was never judged, so the entry is
    // left for the next pass, which judges the file as it is then.
    if (!targetIsAs(abs, seen)) return 'missing'
    // Move a local edit aside before the fetch renames over it — here, past the gate, rather than
    // in the caller: every early-out before it (a stop landing during the unbounded slot wait, the
    // overlay torn down, a claim the engine holds) would otherwise have moved the user's file and
    // then not replaced it, leaving the canonical path empty until a later tick.
    if (localExists) {
      try {
        if (await preserveLocalEdit(mount, entry, { verifyKey, diskHash, abs, localRelPath, halted })) expectTarget = null
      } catch { return 'missing' }
    }
    // Again past the move: a stop that landed during the rename itself.
    if (halted()) return 'missing'
    inflight.issued = true
    supersedePaused(streamKey, transferId)
    // The row just flipped to 'downloading' (foreignFetchActive) — poke the list re-derive.
    emitMirrorEvent('event:share-files-updated', { spaceId: mount.spaceId, shareId: mount.shareId, cause: 'transfer' })
    // The overlay scheduler reports CUMULATIVE bytes; the ticker diffs them into speed/ETA.
    let err
    ;({ res, err, attempted, diag } = await callVendor(overlay, entry.contentHash, {
      label: 'overlay mirror',
      relPath: entry.relPath,
      size: total,
      ownerKey: mount.ownerKey,
      destPath: abs,
      // mkdirUnderMount made the parent: a parent gone by the time the receive starts is a mount
      // root the user deleted, which the receive must not recreate.
      parentMustExist: true,
      expectTarget,
      // Its cancel then reaches this fetch alone, never a download of the same bytes it joined.
      by: transferId,
      onProgress: ({ bytes, speed, eta }) => emitMirrorEvent('event:decoration', {
        channel: 'transfer', spaceId: mount.spaceId, key: decoKey, bytes, total, speed, eta,
      }),
      // The mirror keeps no byte count across fetches, so a resumed file's bar is the intact bytes
      // the verify has recovered so far, which reach the resumed offset when it ends.
      onVerify: (fraction, recovered = 0) => emitMirrorEvent('event:decoration', {
        channel: 'transfer', spaceId: mount.spaceId, key: decoKey, phase: 'verifying', verifyFraction: fraction, bytes: recovered, total,
      }),
      onTick: () => loops.noteProgress(streamKey),
      ask,
    }))
    if (err) {
      dropRecord()
      // ECANCELLED is a deliberate pause/unmount abort (stopForeignLoop), not a
      // give-up: log it as a stop and keep whatever partial cancelFetch chose to keep.
      if (err.code === 'ECANCELLED') { diag.finish('paused'); return 'missing' }
      await handleOverlayMirrorFetchError(mount, share, entry, err, { diag, writer, dir: path.dirname(abs) })
      return 'missing'
    }
  } finally {
    dropRecord()
    releaseClaim()
    // Every settle (done/miss/error/pause) re-derives the row off the now-cleared fetch slot and
    // terminally clears the row's decoration. No probe: the claim above means no other producer
    // could have taken the key while we held it, so the decoration is ours to clear. A landing
    // re-derives only once its record is written, below: listed before, the landed file would be
    // judged against the replaced file's fingerprint.
    if (!res) emitMirrorEvent('event:share-files-updated', { spaceId: mount.spaceId, shareId: mount.shareId, cause: 'transfer' })
    emitMirrorEvent('event:decoration', { channel: 'transfer', spaceId: mount.spaceId, key: decoKey, done: true })
  }
  // null = nothing fetched: a stall after a holder was asked is a give-up (WARN);
  // never reaching a holder is a benign retry-next-tick (debug).
  if (!res) {
    const miss = classifyMiss({ attempted })
    diag.finish(miss)
    // 'no-holder' means the overlay had zero peers, which is a process-global fact rather than a
    // property of this file: every remaining entry would pay the same peer wait for the same
    // answer. 'failed' IS per-file — a holder was asked and died — so the walk must carry on.
    return miss === 'no-holder' ? 'no-peers' : 'missing'
  }
  diag.finish('done')
  try {
    return await finishLandedFetch(mount, entry, res, { abs, verifyKey, localRelPath, writer, expectTarget })
  } finally {
    emitMirrorEvent('event:share-files-updated', { spaceId: mount.spaceId, shareId: mount.shareId, cause: 'transfer' })
  }
}

// A local hit whose copy into the mount failed is settled like a fetch that failed writing: a
// local I/O fault pauses the mount, and anything else is charged to the file's attempt budget, so a
// copy that keeps failing stops being asked for.
async function settleFailedCopy(mount, entry, err, { writer, dir }) {
  if (await pauseMountForIoError(mount, err, { writer, dir })) return 'missing'
  chargeLocalFault(mount, entry, 'overlay mirror local-copy failed:', err)
  return 'missing'
}

// A local failure that did not pause the mount is about this file: it is charged to the file's
// attempt budget, so a file that keeps failing stops being asked for while the rest carries on.
function chargeLocalFault(mount, entry, what, err) {
  log.warn(what, entry.relPath, '-', err?.message)
  attempts.fail(mirrorKey(mount.spaceId, mount.shareId), entry.relPath, entry.contentHash)
}

// The transfer verified the content hash on landing — record it so the row can surface a
// "verified" indicator without re-hashing. Stat the file we just landed, so the record
// fingerprints the bytes the transfer proved; a stat we cannot take costs the record its
// fingerprint, never its hash.
async function finishLandedFetch(mount, entry, res, { abs, verifyKey, localRelPath, writer, expectTarget }) {
  // a local hit returns the source path without writing abs — copy the bytes by
  // path (never buffering a possibly multi-GB file in memory).
  if (res.local && res.destPath !== abs) {
    try { copyToTarget(res.destPath, abs, expectTarget) } catch (err) {
      if (err.code === 'ETARGETCHANGED') return 'missing'
      return await settleFailedCopy(mount, entry, err, { writer, dir: path.dirname(abs) })
    }
  }
  let landed = null
  try {
    landed = await fs.promises.stat(abs)
  } catch (err) {
    log.debug('could not fingerprint a landed mirror file:', entry.relPath, '-', err.message)
  }
  // The bytes are ours from the rename on, so the sibling is claimed before the record write: a
  // record that fails leaves a file the delete leg keeps and the next pass re-adopts by hash, never
  // a landed sibling nothing points at.
  state.recordRenamed(mount, entry.relPath, localRelPath)
  try {
    await markVerified(mount.spaceId, verifyKey, entry.contentHash, { local: localRelPath, stat: landed })
  } catch (err) {
    log.warn('could not record a landed mirror file — it stays until the next pass re-adopts it:', entry.relPath, '-', err.message)
  }
  attempts.succeed(mirrorKey(mount.spaceId, mount.shareId), entry.relPath, entry.contentHash)
  // The owner counts a mirror among a file's holders exactly as it counts a download.
  if (mount.ownerKey) {
    announceShareReceived(mount.ownerKey, {
      spaceId: mount.spaceId, shareId: mount.shareId, relPath: entry.relPath, contentHash: entry.contentHash,
    })
  }
  return 'present'
}

// Abort the files this mount is fetching right now. discardPartial:false (pause) keeps the partial
// + journal so the next tick resumes; true (unmount) unlinks it. cancelFetch also tells the holder
// we paused/stopped, so its "who is downloading" indicator clears now rather than on the idle
// sweep. A pause releases the fetch slot while the holder still shows us paused, so the hash is
// remembered and a later unmount with no live fetch tells the holder we stopped.
export function cancelInflightFetch(key, discardPartial) {
  const flights = activeOverlayFetches.get(key)
  const inflight = [...flights?.values() ?? []]
  flights?.clear()
  activeOverlayFetches.delete(key)
  state.dropNames(key)
  for (const fetch of inflight) {
    // A cancelled pass may never settle at all — a wedged fetch is exactly what restartForeignLoop
    // exists to recover — so the claim cannot wait for its finally, or the restart is refused by
    // the dead claim of the pass it just gave up on. A pass stopped before its claim has none.
    dropFetchClaim(fetch.transferId)
    // Only an issued fetch has anything in the vendor or with a holder (activeOverlayFetches).
    if (!fetch.issued) continue
    try { getOverlay()?.cancelFetch(fetch.contentHash, { discardPartial, by: fetch.transferId }) } catch {}
    if (discardPartial) supersedePaused(key, fetch.transferId)
    else rememberPaused(key, fetch)
  }
  if (discardPartial) stopPaused(key)
}

// Subsystem teardown: the markers left with holders, the integrity ledger and the attempt budget
// all die with the process that made the claims.
export function resetMirrorFetch() {
  pausedHolders.clear()
  pausedByMount.clear()
  integritySeen.clear()
  attempts.clear()
}

// A mount is gone for good — forget what we learned about its files. Not called on pause or on a
// health restart: those re-run, and re-arming there would re-record the same mismatch every resume.
export function forgetMirrorFetch(key) {
  integritySeen.forget(key)
  attempts.forget(key)
}

// The user asked for the files this mount gave up on to be tried again. The integrity rows stay:
// a holder that fails the same hash again is the same fact, not a new one.
export function forgetMirrorAttempts(key) {
  attempts.forget(key)
}
