// The display listing for one folder share: catalog entries in, renderable rows out. The property
// this module holds is "reads do not scale with rows"; data-layer calls arrive as an injected
// bundle with production defaults so a test can count them with doubles.
import { createLogger } from '../core/logger.js'
import { getListFilesCap } from '../core/runtime-config.js'
import { throwIfAborted } from '../core/cancellation.js'
import { pathFromMount } from '../folders/path-guard.js'
import { consumerRowStatusFor } from '../transfer/transfer-status.js'
import { transferIdFor } from '../transfer/transfer-id.js'
import { listingTruncated } from '../folders/share-limits.js'
import { getOwnedMount, getForeignMount, ownedMountAwaitsFiles } from '../folders/mount-store.js'
import { listPendingForSpace } from '../transfer/pending-transfers.js'
import { isOwnerOnline } from '../network/presence-leases.js'
import { ownerFolderMissing } from '../network/source-availability.js'
import { getLocalPublicKeyHex } from '../spaces/profile.js'
import { foreignFetchActive, foreignFetchPath } from '../folders/mirror-fetch.js'
import { requestMirrorWalk } from '../folders/foreign-verbs.js'
import { localRelOf } from '../folders/mirror-state.js'
import { shareDownloadPhase, activeShareDownloads, downloadRun, downloadsNotStarted } from '../transfer/overlay/share-downloads.js'
import { markListIncomplete } from '../transfer/list-deficits.js'
import {
  claimedPathFor,
  getDownloadedPath,
  verdictForClaim,
  createDirProbe,
  statOrNull,
  listVerifiedRecordsForShare,
  listDownloadClaimsForShare,
  downloadRecordsVersion,
  listHoldMarks,
  diffHoldMarks,
  holdMarksAt,
  pruneDownloadClaims,
} from '../transfer/files.js'
import { COPY_VERDICT, verifiedCopyVerdict } from '../transfer/verified-copy.js'
import { isDetachedCopy } from '../transfer/download-claim.js'
import { FOLDER_PAGE_MAX } from '../contract/limits.js'
import { FILE_STATUS } from '../contract/statuses.js'
import { createFolderSummary, filterNeedle, parentDir } from './folder-summary.js'
import { createListingJournal } from './listing-journal.js'
import { compareCatalogOrder, compareListingOrder } from '../contract/listing-order.js'
import { keptFolderSummary, keepFolderSummary, dropFolderSummary, inSummaryTurn, takeFolderNames, keepFolderNames, moveFolderNames } from './folder-summary-cache.js'
/** @import { CancellationSignal } from '../core/cancellation.js' */
/** @import { StoredShare } from './shares.js' */
/** @import { ShareFileListing, ShareFolderListing, ShareFolderRow } from '../contract/responses.js' */
/** @import { FolderRecord, FolderSummary } from './folder-summary.js' */

const log = createLogger('share-listing')

// What production passes for `deps`; a test passes doubles instead.
export const listingDeps = {
  getOwnedMount,
  getForeignMount,
  listPendingForSpace,
  isOwnerOnline,
  ownerFolderMissing,
  getLocalPublicKeyHex,
  foreignFetchActive,
  requestMirrorWalk,
  transferPhase: shareDownloadPhase,
  claimedPathFor,
  verdictForClaim,
  listVerifiedRecordsForShare,
  listDownloadClaimsForShare,
  downloadRecordsVersion,
  listHoldMarks,
  diffHoldMarks,
  holdMarksAt,
  foreignFetchPath,
  activeShareDownloads,
  downloadsNotStarted,
  downloadRun,
  pruneDownloadClaims,
}

// Consumer-side status for a catalog-backed overlay share row. A null contentHash means the owner
// is still hashing → `preparing` while the owner is online, else `unavailable` (entries are
// advertised before hashing completes). A file counts as downloaded iff the downloaded registry
// still claims it AND the disk agrees — and the claim comes from the listing's prefetched map, so
// no row reads the bee.
//
// Synchronous by design: every fact it needs is in a prefetched map, an in-memory engine map, or a
// stat. The row loop therefore never yields, which is what removes the worker-side stall.
//
// `verified` holds whole records, and a row is judged by the rule the mirror's fast path uses
// (verified-copy.js), so the row never vouches for a file the next pass would re-hash. Each writer
// records `local` in its own form — mount-relative for the mirror, absolute for a download — and a
// row asks for its own, so one writer's record never vouches for the other's file.
function overlayConsumerRow(spaceId, share, entry, { ownerOnline, sourceMissing, foreignMount, pending, verified, claims, prune, dirProbe, deps }) {
  const rec = verified.get(entry.relPath)
  const copyVerdict = (stat, expectLocal, rehashed) => verifiedCopyVerdict(rec, stat, { contentHash: entry.contentHash, expectedSize: entry.size, expectLocal, rehashed })
  const hashed = Boolean(entry.contentHash)

  if (foreignMount && foreignMount.enabled) {
    // Not entry.relPath: a pre-existing user file at the natural name forces the mirror to
    // materialize at a collision-free sibling, and stat'ing the natural name then reports a
    // fully-mirrored file as 'remote'.
    const localRel = localRelOf(foreignMount, entry.relPath)
    const abs = pathFromMount(foreignMount.mountPath, localRel)
    const stat = statOrNull(abs)
    const verdict = copyVerdict(stat, localRel, true)
    // The record decides when it describes this file; without one, a file of the advertised size is
    // taken as the mirror's, unverified. A copy that drifted from its record asks for the walk that
    // re-hashes it.
    const onDevice = verdict !== COPY_VERDICT.UNPROVEN || stat?.size === entry.size
    const row = consumerRowStatusFor({
      copyVerdict: onDevice ? verdict : null,
      onDeviceStatus: FILE_STATUS.SYNCED,
      hashed,
      // Gated on reachability, like the strip and the folder tile: a fetch parked on the overlay's
      // peer wait pulls nothing, and a downloading row with no bytes paints as "Preparing…" beside a
      // banner saying the owner is offline.
      isActive: ownerOnline && deps.foreignFetchActive(spaceId, share.id, entry.relPath),
      pendingRow: null,
      ownerOnline,
      sourceMissing,
    })
    const wantsWalk = onDevice && (verdict === COPY_VERDICT.MODIFIED || verdict === COPY_VERDICT.DRIFTED)
    return { ...row, localPath: onDevice ? abs : null, mirrored: true, wantsWalk }
  }

  const drivePath = '/' + share.name + '/' + entry.relPath
  const claim = claims.get(drivePath) || null
  const verdict = deps.verdictForClaim(spaceId, drivePath, claim, entry.contentHash, dirProbe)
  // Collected, never acted on here: a del is a write, and taking a write turn per stale row is the
  // cost this batching exists to remove. The listing flushes them once, after the rows.
  if (verdict.prune) prune.push(drivePath)
  const detached = isDetachedCopy(verdict, claim, entry.contentHash)
  const localPath = verdict.downloaded || detached ? deps.claimedPathFor(drivePath, claim) : null
  // Keyed by the share's NAME, which two owners can share: the row counts only for the share it names.
  const pendingRow = pending?.get(drivePath)
  // A browse row asks the download engine, whose slot is either parked or fetching; a mirror's
  // fetch (above) is never parked behind its own producer, so it keeps reading as syncing.
  const phase = deps.transferPhase(transferIdFor(spaceId, share.id, entry.relPath))
  const row = consumerRowStatusFor({
    copyVerdict: verdict.downloaded ? copyVerdict(verdict.stat ?? null, localPath, false) : null,
    onDeviceStatus: FILE_STATUS.DOWNLOADED,
    hashed,
    isActive: phase !== null,
    isWaiting: phase === 'waiting',
    pendingRow: pendingRow?.shareId === share.id ? pendingRow : undefined,
    ownerOnline,
    sourceMissing,
    detached,
  })
  return { ...row, localPath }
}

// Two range scans replace up to three point reads PER ROW. Scoped to the rows this listing can
// render, and to the branch it will take: an owner listing reads neither namespace (its rows are
// pure path arithmetic), and a mounted mirror reads only the verified namespace (its rows never
// consult a download claim). Every row then sees ONE consistent snapshot instead of its own
// moment, so a listing can no longer render two of its rows against different states of the world.
//
// `paged` entries are one page of a folder: their records sit between the page's lowest and highest
// path in catalog order, so the scans cover that span instead of the share.
export async function prefetchRowState(spaceId, share, entries, { isOwn, foreignMount, deps, paged = false }) {
  if (isOwn || entries.length === 0) return { verified: new Map(), claims: new Map() }
  const relPaths = new Set(entries.map((entry) => entry.relPath))
  const byCatalog = paged ? entries.map((entry) => entry.relPath).sort(compareCatalogOrder) : []
  const span = paged ? { first: byCatalog[0], last: byCatalog[byCatalog.length - 1] } : null
  const verified = await deps.listVerifiedRecordsForShare(spaceId, share.id, { keep: relPaths, span })
  if (foreignMount && foreignMount.enabled) return { verified, claims: new Map() }
  const keep = new Set([...relPaths].map((relPath) => '/' + share.name + '/' + relPath))
  return { verified, claims: await deps.listDownloadClaimsForShare(spaceId, share.name, { keep, span }) }
}

// `awaitsFiles`: the folder came back with a backup and not all of its files are in it yet, so the
// disk says which are missing. Otherwise a missing one is withdrawn, and no row has to look.
function ownerRow(entry, ownedMount, awaitsFiles) {
  const localPath = ownedMount ? pathFromMount(ownedMount.mountPath, entry.relPath) : null
  if (awaitsFiles && localPath && !statOrNull(localPath)) return { status: FILE_STATUS.SOURCE_MISSING, localPath: null }
  return {
    status: entry.contentHash ? FILE_STATUS.SYNCED : FILE_STATUS.PUBLISHING,
    localPath,
  }
}

// An owner listing needs only its mount; a consumer listing needs the owner's presence and word on
// its folder, its own mount and the pending claims, none of which the owner side reads.
export async function loadListingContext(spaceId, share, isOwn, deps) {
  if (isOwn) return { ownerOnline: true, sourceMissing: false, ownedMount: await deps.getOwnedMount(spaceId, share.id), foreignMount: null, pending: null }
  return {
    ownerOnline: deps.isOwnerOnline(share.owner),
    sourceMissing: deps.ownerFolderMissing(share.owner, spaceId, share.id),
    ownedMount: null,
    foreignMount: await deps.getForeignMount(spaceId, share.id),
    pending: new Map((await deps.listPendingForSpace(spaceId)).map((p) => [p.filePath, p])),
  }
}

// One share's catalog read for an interactive reader. A peer read that stalled or threw flags the
// space as a list deficit (list-deficits.js), so the convergence tick re-pokes it; a cancelled read
// flags nothing. `onEach` observes every counted entry regardless of `limit`.
/**
 * @param {{ spaceId: string, share: StoredShare, isOwn: boolean, backend: typeof import('../transfer/overlay/index.js').overlayBackend, limit?: number, onEach?: ((entry: { relPath: string, size: number, contentHash: string | null }) => void) | null, signal?: CancellationSignal | null, timeoutMs?: number }} opts
 */
export async function readShareCatalog({ spaceId, share, isOwn, backend, limit = Infinity, onEach = null, signal = null, timeoutMs }) {
  let read
  try {
    // A local read never waits on a peer, so it is never stalled.
    read = isOwn ? { ...await backend.listOwn(spaceId, share.id, limit, onEach), stalled: false } : await backend.listPeerWithMeta(spaceId, share, { limit, onEach, timeoutMs })
  } catch (err) {
    if (!isOwn && !signal?.aborted) markListIncomplete(spaceId)
    throw err
  }
  throwIfAborted(signal)
  if (!isOwn && read.stalled) markListIncomplete(spaceId)
  return read
}

// The display rows for a set of catalog entries, against one snapshot of the row state. Synchronous
// until the prune: the row loop never yields, so an abort cannot land inside it.
export async function buildRows(spaceId, share, entries, { isOwn, ownerOnline, sourceMissing = false, ownedMount, foreignMount, pending, verified, claims, deps }) {
  const prune = []
  // One probe for the whole pass: a detached download folder is one question, not one per row. A
  // memo this pass makes for itself, so it stays out of `deps` and every test double.
  const dirProbe = createDirProbe()
  const awaitsFiles = !!ownedMount && ownedMountAwaitsFiles(ownedMount)
  const out = []
  let wantsWalk = false
  for (const entry of entries) {
    let row
    try {
      // pathFromMount throws on an unsafe peer-supplied relPath — skip that one
      // entry rather than aborting the whole listing (a malicious owner catalog
      // must not make the share un-browsable).
      row = isOwn
        ? ownerRow(entry, ownedMount, awaitsFiles)
        : overlayConsumerRow(spaceId, share, entry, { ownerOnline, sourceMissing, foreignMount, pending, verified, claims, prune, dirProbe, deps })
    } catch (err) {
      log.warn('skipping overlay file row with an unsafe path:', entry.relPath, '-', err.message)
      continue
    }
    if (row.wantsWalk) wantsWalk = true
    out.push({ relPath: entry.relPath, size: entry.size, hash: entry.contentHash || '', mtime: entry.mtime, status: row.status, localPath: row.localPath, verified: row.verified || false, mirrored: row.mirrored || false, pendingBytes: row.pendingBytes, errorCode: row.errorCode, transferId: isOwn ? undefined : transferIdFor(spaceId, share.id, entry.relPath) })
  }

  // Awaited so a caller can observe the flush, caught so a failed cache cleanup can never fail the
  // listing the rows are already built for.
  if (prune.length) await deps.pruneDownloadClaims(spaceId, prune).catch((err) => log.debug('claim prune failed:', err.message))
  // The next mirror pass is what settles a mirrored file that drifted from its record — an edit
  // kept as a conflicted copy and the owner's version restored, or unchanged bytes re-fingerprinted
  // — so the listing asks for that pass now rather than leaving it to the full-walk backstop.
  if (wantsWalk) deps.requestMirrorWalk(spaceId, share.id)

  return out
}

// `signal` is the router's cancellation token. The checkpoints sit at the await boundaries, not in
// the row loop: that loop is synchronous, so `aborted` cannot change mid-pass. The one that pays is
// the catalog read above it, network-bound for a peer share and carrying its own timeout.
/**
 * @param {string} spaceId
 * @param {StoredShare} share
 * @param {typeof import('../transfer/overlay/index.js').overlayBackend} backend
 * @param {typeof listingDeps} [deps]
 * @param {{ signal?: CancellationSignal | null }} [opts]
 * @returns {Promise<ShareFileListing>}
 */
export async function listOverlayShareFiles(spaceId, share, backend, deps = listingDeps, { signal = null } = {}) {
  throwIfAborted(signal)
  const isOwn = share.owner === deps.getLocalPublicKeyHex()
  // One bounded pass returns the first `cap` catalog entries AND the true {total, totalBytes}
  // for the whole share, so a huge folder never materialises a 150k-row array and the count is
  // always consistent with the rows (total >= entries.length). The rich display rows below are
  // built only for the capped entries.
  const cap = getListFilesCap()
  const { entries, total, totalBytes, complete = true } = await readShareCatalog({ spaceId, share, isOwn, backend, limit: cap, signal })
  const { ownerOnline, sourceMissing, ownedMount, foreignMount, pending } = await loadListingContext(spaceId, share, isOwn, deps)
  const { verified, claims } = await prefetchRowState(spaceId, share, entries, { isOwn, foreignMount, deps })
  // The last point an abort can land: the rows are built without yielding.
  throwIfAborted(signal)
  const out = await buildRows(spaceId, share, entries, { isOwn, ownerOnline, sourceMissing, ownedMount, foreignMount, pending, verified, claims, deps })

  // Truncation is a FACT the worker reports, never something the renderer infers from
  // (total > rows): on an incomplete read `total` is itself partial, so that inference collapses
  // to false exactly when the rows were capped — and the truncation goes silent.
  const truncated = listingTruncated({ rowCount: entries.length, total, cap, complete })
  if (truncated) log.debug(`share:list-files showing ${out.length} of ${total} rows for share ${share.id} (capped at ${cap})`)
  return { entries: out, complete, total, totalBytes, truncated, fileLimit: truncated ? cap : null }
}

// Whose records say this device holds a file: an owner holds what it has finished preparing; a
// mirror, what it verified; a browser, what it downloaded. By record, not by looking at the disk.
const holdModeOf = (isOwn, mirrored) => (isOwn ? 'own' : mirrored ? 'mirror' : 'browse')

// `mark` is the entry's record read down to the hash it names (files.js): a mirror's must name the
// entry's current content; a download's may name none.
function holdsEntry(mode, entry, mark) {
  if (!entry.contentHash) return false
  if (mode === 'own') return true
  if (mark === undefined) return false
  return mark === entry.contentHash || (mode === 'browse' && mark === '')
}

// Whether this device holds an entry's content, answered from one read of its records. The map
// lives for one pass over the catalog.
export async function heldBy(spaceId, share, { isOwn, mirrored, deps }) {
  const mode = holdModeOf(isOwn, mirrored)
  const marks = isOwn ? new Map() : (await deps.listHoldMarks(spaceId, share, { mirrored })).marks
  return (entry) => holdsEntry(mode, entry, marks.get(entry.relPath))
}

// Past this many changed paths a kept summary is read whole again: the comparison would hold them
// all at once, and a whole read holds none.
const FOLLOW_MAX = 5000

// What the catalog and this device's records changed in a share since the versions `at` counts, or
// null when it cannot say: the caller reads the share whole. A path either one changed is listed as
// it was and as it is, each side read at one version, so counting the one out and the other in
// gives what a whole read at the returned versions gives. `at.mode` is holdModeOf's, or 'unheld'
// for a member's share whose reader does not ask what this device holds. It cannot say past `limit`
// changed paths.
/** @param {{ mode: string, catalog: number, records: number }} at */
export async function changesSince(at, { spaceId, share, backend, deps, limit = FOLLOW_MAX, timeoutMs }) {
  const own = at.mode === 'own'
  const mirrored = at.mode === 'mirror'
  const counted = mirrored || at.mode === 'browse'
  const marks = counted ? await deps.diffHoldMarks(spaceId, share, { mirrored, since: at.records, limit }) : null
  if (counted && !marks) return null
  const opts = { since: at.catalog, also: marks ? [...marks.changes.keys()] : [], limit, timeoutMs }
  const entries = own ? await backend.ownChanges(spaceId, share.id, opts) : await backend.peerChanges(spaceId, share, opts)
  if (!entries) return null
  const unmarked = marks ? [...entries.changes.keys()].filter((relPath) => !marks.changes.has(relPath)) : []
  const steady = unmarked.length ? await deps.holdMarksAt(spaceId, share, { mirrored, version: marks.version, relPaths: unmarked }) : new Map()
  const markOf = (relPath) => marks?.changes.get(relPath) ?? { before: steady.get(relPath), after: steady.get(relPath) }
  const changes = [...entries.changes].map(([relPath, { before, after }]) => {
    const mark = markOf(relPath)
    return {
      relPath,
      before,
      heldBefore: before !== null && holdsEntry(at.mode, before, mark.before),
      after,
      heldAfter: after !== null && holdsEntry(at.mode, after, mark.after),
    }
  })
  return { catalog: entries.version, records: marks ? marks.version : 0, changes }
}

// Counts each changed path out of a kept summary as it was and in as it is, and names it in the
// summary's journal. Returns the files that came and went, for the kept names.
function countChanges(kept, changes) {
  const added = []
  const removed = []
  for (const { relPath, before, heldBefore, after, heldAfter } of changes) {
    const was = before !== null && kept.build.remove(before, heldBefore)
    const is = after !== null && kept.build.add(after, heldAfter)
    if (was && !is) removed.push(relPath)
    if (is && !was) added.push(relPath)
    if (was !== is) kept.journal.relist(parentDir(relPath))
    if (was || is) kept.journal.touch(relPath)
  }
  return { added, removed }
}

// Brings a kept summary from the versions it counts to the live ones, by what changed in between.
// False when it could not: the caller reads the share whole.
async function followChanges(kept, { spaceId, share, needle, backend, deps }) {
  const since = await changesSince(kept, { spaceId, share, backend, deps })
  if (!since) return false
  // Nothing below yields: the summary moves from one version to the next in one step.
  const { added, removed } = countChanges(kept, since.changes)
  moveFolderNames(spaceId, share, needle, { from: kept.catalog, to: since.catalog, added, removed })
  kept.catalog = since.catalog
  kept.records = since.records
  return true
}

// One pass over the catalog that keeps no rows. Only a whole read at a known version is kept: a
// partial summary describes a moment that the next read must not inherit.
async function readSummary({ spaceId, share, isOwn, mode, backend, filter, needle, signal, deps }) {
  const held = isOwn ? { version: 0, marks: new Map() } : await deps.listHoldMarks(spaceId, share, { mirrored: mode === 'mirror' })
  // Its id tells this summary's journal from the one a later whole read starts.
  const journal = createListingJournal({ id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) })
  const build = createFolderSummary({ term: filter, onFolders: journal.relist })
  const onEach = (entry) => { build.add(entry, holdsEntry(mode, entry, held.marks.get(entry.relPath))) }
  const read = await readShareCatalog({ spaceId, share, isOwn, backend, limit: 0, onEach, signal })
  const complete = read.complete !== false
  const keep = complete && typeof read.version === 'number'
  if (keep) keepFolderSummary(spaceId, share, needle, { spaceId, shareId: share.id, mode, catalog: read.version, records: held.version, build, journal, transfers: null })
  return { summary: build.result(), complete, version: keep ? read.version : null }
}

// The summary of a share's folders at its catalog's live version and under one filter term. A
// member's summary counts what the device holds, so it follows the download history too. One kept
// at these versions is the answer; one kept at earlier versions is brought up to date from what
// changed; anything else is read whole. `version` is the catalog's alone, for what depends on
// nothing else, and null for a summary that was not kept.
//
// The summary is one object that later reads move on: a caller takes what it needs from it before
// it yields.
export async function folderSummaryFor({ spaceId, share, isOwn, mirrored, backend, filter, signal, deps }) {
  const needle = filterNeedle(filter)
  const mode = holdModeOf(isOwn, mirrored)
  return await inSummaryTurn(spaceId, share, needle, async () => {
    throwIfAborted(signal)
    const version = isOwn ? await backend.ownVersion(spaceId) : await backend.watchedPeerVersion(spaceId, share)
    const kept = version === null ? null : keptFolderSummary(spaceId, share, needle)
    if (kept && kept.mode === mode) {
      const current = kept.catalog === version && kept.records === (isOwn ? 0 : deps.downloadRecordsVersion())
      const followed = current || await followChanges(kept, { spaceId, share, needle, backend, deps }).catch((err) => {
        log.debug('folder summary could not follow its catalog, reading it whole:', err.message)
        return false
      })
      if (followed) return { summary: kept.build.result(), complete: true, version: kept.catalog }
    }
    // A summary that stopped partway through a change counts neither version.
    dropFolderSummary(spaceId, share, needle)
    return await readSummary({ spaceId, share, isOwn, mode, backend, filter, needle, signal, deps })
  })
}

// The sorted names of the files directly in a folder, at the version its summary was read at. Kept
// only when read whole at a known version.
async function folderNamesFor({ spaceId, share, isOwn, backend, summary, version, dir, signal }) {
  const at = { version, needle: summary.needle, dir }
  const known = version === null ? null : takeFolderNames(spaceId, share, at)
  if (known) return { names: known, complete: true }
  let read
  try {
    read = isOwn ? await backend.listOwnNames(spaceId, share.id, { dir, keeps: summary.keeps }) : await backend.listPeerNames(spaceId, share, { dir, keeps: summary.keeps })
  } catch (err) {
    if (!isOwn && !signal?.aborted) markListIncomplete(spaceId)
    throw err
  }
  if (!isOwn && read.stalled) markListIncomplete(spaceId)
  const names = read.names.sort(compareListingOrder)
  if (read.complete && version !== null) keepFolderNames(spaceId, share, at, names)
  return { names, complete: read.complete }
}

// How many files below each subfolder of `dir` are being fetched: by the mirror loop, which an
// offline owner stops, or by the download engine.
export function fetchingBelow(spaceId, share, summary, dir, { isOwn, ownerOnline, mirrored, deps }) {
  const counts = new Map()
  if (isOwn) return counts
  const fetching = mirrored ? (ownerOnline ? [deps.foreignFetchPath(spaceId, share.id)] : []) : deps.activeShareDownloads(share)
  const base = dir ? dir + '/' : ''
  for (const relPath of fetching) {
    if (relPath === null || !relPath.startsWith(base)) continue
    const below = relPath.slice(base.length)
    const cut = below.indexOf('/')
    const inside = relPath.slice(0, relPath.lastIndexOf('/'))
    if (cut < 0 || !summary.keeps(inside, relPath.slice(inside.length + 1))) continue
    counts.set(below.slice(0, cut), (counts.get(below.slice(0, cut)) ?? 0) + 1)
  }
  return counts
}

/** @param {FolderSummary} summary @param {string} dir @param {Map<string, number>} fetching @returns {ShareFolderRow[]} */
function folderRows(summary, dir, fetching) {
  const record = /** @type {FolderRecord} */ (summary.dirs.get(dir))
  return record.folders.map((name) => {
    const { path, fileCount, totalBytes, folderCount, preparing, onDevice } = /** @type {FolderRecord} */ (summary.dirs.get(dir ? dir + '/' + name : name))
    return { name, path, fileCount, totalBytes, folderCount, preparing, onDevice, downloading: fetching.get(name) ?? 0 }
  })
}

// One page of one folder of a share: its subfolders with their numbers (with the page at offset 0
// only), then `limit` of the files directly in it from `offset` on, both in listing order. `count`
// is how many files the folder holds directly, so a reader can ask for any page of it. No read here
// holds more rows than the page; what is held beyond it is the names of the folder's files.
// `total` and `totalBytes` describe what the filter keeps in the whole share.
/**
 * @param {string} spaceId
 * @param {StoredShare} share
 * @param {typeof import('../transfer/overlay/index.js').overlayBackend} backend
 * @param {{ dir?: string, offset?: number, limit?: number, filter?: string, signal?: CancellationSignal | null }} [page]
 * @param {typeof listingDeps} [deps]
 * @returns {Promise<ShareFolderListing>}
 */
export async function listShareFolder(spaceId, share, backend, { dir = '', offset = 0, limit = FOLDER_PAGE_MAX, filter = '', signal = null } = {}, deps = listingDeps) {
  throwIfAborted(signal)
  const isOwn = share.owner === deps.getLocalPublicKeyHex()
  const { ownerOnline, sourceMissing, ownedMount, foreignMount, pending } = await loadListingContext(spaceId, share, isOwn, deps)
  const mirrored = !!foreignMount && foreignMount.enabled
  // A paused mirror fetches nothing and still holds what it verified: pausing removes no file.
  const { summary, complete: summarised, version } = await folderSummaryFor({ spaceId, share, isOwn, mirrored: !!foreignMount, backend, filter, signal, deps })
  const root = /** @type {FolderRecord} */ (summary.dirs.get(''))
  const totals = { total: root.fileCount, totalBytes: root.totalBytes, onDevice: root.onDevice, onDeviceBytes: root.onDeviceBytes }
  // A folder the summary does not hold has nothing the filter keeps, or is gone.
  if (!summary.dirs.has(dir)) return { dir, folders: [], entries: [], offset: 0, count: 0, complete: summarised, ...totals }
  // Taken now: the summary moves on with the next read (folderSummaryFor).
  const folders = folderRows(summary, dir, fetchingBelow(spaceId, share, summary, dir, { isOwn, ownerOnline, mirrored, deps }))

  const folder = await folderNamesFor({ spaceId, share, isOwn, backend, summary, version, dir, signal })
  throwIfAborted(signal)
  const count = folder.names.length
  const start = Math.min(Math.max(0, Math.floor(offset)), count)
  const names = folder.names.slice(start, start + Math.min(Math.max(0, Math.floor(limit)), FOLDER_PAGE_MAX))
  const relPaths = names.map((name) => (dir ? dir + '/' + name : name))
  const read = { entries: isOwn ? await backend.ownEntries(spaceId, share.id, relPaths) : await backend.peerEntries(spaceId, share, relPaths) }
  throwIfAborted(signal)
  const paged = read.entries !== null
  if (!paged) {
    markListIncomplete(spaceId)
    read.entries = []
  }

  const { verified, claims } = await prefetchRowState(spaceId, share, read.entries, { isOwn, foreignMount, deps, paged: true })
  throwIfAborted(signal)
  const entries = await buildRows(spaceId, share, read.entries, { isOwn, ownerOnline, sourceMissing, ownedMount, foreignMount, pending, verified, claims, deps })
  return {
    dir,
    folders: start === 0 ? folders : [],
    entries,
    offset: start,
    count,
    complete: summarised && folder.complete && paged,
    ...totals,
  }
}

/** @type {import('../contract/responses.js').ShareUnderWay} */
export const NOTHING_UNDER_WAY = Object.freeze({ entries: [], notStarted: Object.freeze({ files: 0, bytes: 0 }), run: null })

// The rows of a member's share whose download is under way: fetching, waiting, paused or failed. It
// is what the strip above a windowed list counts, since the window holds only the rows in view.
// Read by path, from the download engine's slots and the downloads kept across a restart. With
// them, what a batch has not handed to the engine yet, and what of a batch has
// finished: those files have no row to read.
/**
 * @param {string} spaceId
 * @param {StoredShare} share
 * @param {typeof import('../transfer/overlay/index.js').overlayBackend} backend
 * @param {{ signal?: CancellationSignal | null }} [opts]
 * @param {typeof listingDeps} [deps]
 * @returns {Promise<import('../contract/responses.js').ShareUnderWay>}
 */
export async function listShareUnderWay(spaceId, share, backend, { signal = null } = {}, deps = listingDeps) {
  if (share.owner === deps.getLocalPublicKeyHex()) return NOTHING_UNDER_WAY
  // Read before the first await, with the engine's slots: a file a batch starts while the rows
  // are being built would otherwise be in neither count.
  const notStarted = deps.downloadsNotStarted(spaceId, share.id)
  const run = deps.downloadRun(spaceId, share.id)
  const relPaths = new Set(deps.activeShareDownloads(share))
  const { ownerOnline, sourceMissing, ownedMount, foreignMount, pending } = await loadListingContext(spaceId, share, false, deps)
  const prefix = '/' + share.name + '/'
  for (const drivePath of /** @type {Map<string, unknown>} */ (pending).keys()) if (drivePath.startsWith(prefix)) relPaths.add(drivePath.slice(prefix.length))
  if (relPaths.size === 0) return { entries: [], notStarted, run }
  const found = await backend.peerEntries(spaceId, share, [...relPaths])
  throwIfAborted(signal)
  if (found === null) return { entries: [], notStarted, run }
  const { verified, claims } = await prefetchRowState(spaceId, share, found, { isOwn: false, foreignMount, deps, paged: true })
  return { entries: await buildRows(spaceId, share, found, { isOwn: false, ownerOnline, sourceMissing, ownedMount, foreignMount, pending, verified, claims, deps }), notStarted, run }
}

// Where a consumer's copy of a share file sits, by the rule its row's localPath follows: an enabled
// mirror's path for it — the collision sibling when the mirror renamed it — else the download claim.
export async function consumerFilePath(spaceId, share, relPath) {
  const foreignMount = await getForeignMount(spaceId, share.id)
  if (foreignMount && foreignMount.enabled) return pathFromMount(foreignMount.mountPath, localRelOf(foreignMount, relPath))
  const drivePath = '/' + share.name + '/' + relPath
  return (await getDownloadedPath(spaceId, drivePath)) || claimedPathFor(drivePath, null)
}
