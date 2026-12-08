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
import { getOwnedMount, getForeignMount } from '../folders/mount-store.js'
import { listPendingForSpace } from '../transfer/pending-transfers.js'
import { isOwnerOnline } from '../network/presence-leases.js'
import { getLocalPublicKeyHex } from '../spaces/profile.js'
import { foreignFetchActive, foreignFetchPath } from '../folders/mirror-fetch.js'
import { requestMirrorWalk } from '../folders/foreign-verbs.js'
import { localRelOf } from '../folders/mirror-state.js'
import { shareDownloadPhase, activeShareDownloads } from '../transfer/overlay/share-downloads.js'
import { markListIncomplete } from '../transfer/list-deficits.js'
import {
  claimedPathFor,
  getDownloadedPath,
  verdictForClaim,
  createDirProbe,
  statOrNull,
  listVerifiedRecordsForShare,
  listDownloadClaimsForShare,
  listVerifiedForShare,
  downloadRecordsVersion,
  pruneDownloadClaims,
} from '../transfer/files.js'
import { COPY_VERDICT, verifiedCopyVerdict } from '../transfer/verified-copy.js'
import { isDetachedCopy } from '../transfer/download-claim.js'
import { FILE_STATUS } from '../contract/statuses.js'
import { createFolderSummary, filterNeedle } from './folder-summary.js'
import { compareCatalogOrder, compareListingOrder } from '../contract/listing-order.js'
import { takeFolderSummary, keepFolderSummary, takeFolderNames, keepFolderNames } from './folder-summary-cache.js'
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
  getLocalPublicKeyHex,
  foreignFetchActive,
  requestMirrorWalk,
  transferPhase: shareDownloadPhase,
  claimedPathFor,
  verdictForClaim,
  listVerifiedRecordsForShare,
  listDownloadClaimsForShare,
  listVerifiedForShare,
  downloadRecordsVersion,
  foreignFetchPath,
  activeShareDownloads,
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
function overlayConsumerRow(spaceId, share, entry, { ownerOnline, foreignMount, pending, verified, claims, prune, dirProbe, deps }) {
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
async function prefetchRowState(spaceId, share, entries, { isOwn, foreignMount, deps, paged = false }) {
  if (isOwn || entries.length === 0) return { verified: new Map(), claims: new Map() }
  const relPaths = new Set(entries.map((entry) => entry.relPath))
  const byCatalog = paged ? entries.map((entry) => entry.relPath).sort(compareCatalogOrder) : []
  const span = paged ? { first: byCatalog[0], last: byCatalog[byCatalog.length - 1] } : null
  const verified = await deps.listVerifiedRecordsForShare(spaceId, share.id, { keep: relPaths, span })
  if (foreignMount && foreignMount.enabled) return { verified, claims: new Map() }
  const keep = new Set([...relPaths].map((relPath) => '/' + share.name + '/' + relPath))
  return { verified, claims: await deps.listDownloadClaimsForShare(spaceId, share.name, { keep, span }) }
}

function ownerRow(entry, ownedMount) {
  return {
    status: entry.contentHash ? FILE_STATUS.SYNCED : FILE_STATUS.PUBLISHING,
    localPath: ownedMount ? pathFromMount(ownedMount.mountPath, entry.relPath) : null,
  }
}

// An owner listing needs only its mount; a consumer listing needs the owner's presence, its own
// mount and the pending claims, none of which the owner side reads.
async function loadListingContext(spaceId, share, isOwn, deps) {
  if (isOwn) return { ownerOnline: true, ownedMount: await deps.getOwnedMount(spaceId, share.id), foreignMount: null, pending: null }
  return {
    ownerOnline: deps.isOwnerOnline(share.owner),
    ownedMount: null,
    foreignMount: await deps.getForeignMount(spaceId, share.id),
    pending: new Map((await deps.listPendingForSpace(spaceId)).map((p) => [p.filePath, p])),
  }
}

// One share's catalog read for an interactive reader. A peer read that stalled or threw flags the
// space as a list deficit (list-deficits.js), so the convergence tick re-pokes it; a cancelled read
// flags nothing. `onEach` observes every counted entry regardless of `limit`.
/**
 * @param {{ spaceId: string, share: StoredShare, isOwn: boolean, backend: typeof import('../transfer/overlay/index.js').overlayBackend, limit?: number, onEach?: ((entry: { relPath: string, size: number, contentHash: string | null }) => void) | null, signal?: CancellationSignal | null }} opts
 */
export async function readShareCatalog({ spaceId, share, isOwn, backend, limit = Infinity, onEach = null, signal = null }) {
  let read
  try {
    // A local read never waits on a peer, so it is never stalled.
    read = isOwn ? { ...await backend.listOwn(spaceId, share.id, limit, onEach), stalled: false } : await backend.listPeerWithMeta(spaceId, share, { limit, onEach })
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
async function buildRows(spaceId, share, entries, { isOwn, ownerOnline, ownedMount, foreignMount, pending, verified, claims, deps }) {
  const prune = []
  // One probe for the whole pass: a detached download folder is one question, not one per row. A
  // memo this pass makes for itself, so it stays out of `deps` and every test double.
  const dirProbe = createDirProbe()
  const out = []
  let wantsWalk = false
  for (const entry of entries) {
    let row
    try {
      // pathFromMount throws on an unsafe peer-supplied relPath — skip that one
      // entry rather than aborting the whole listing (a malicious owner catalog
      // must not make the share un-browsable).
      row = isOwn
        ? ownerRow(entry, ownedMount)
        : overlayConsumerRow(spaceId, share, entry, { ownerOnline, foreignMount, pending, verified, claims, prune, dirProbe, deps })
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
  const { ownerOnline, ownedMount, foreignMount, pending } = await loadListingContext(spaceId, share, isOwn, deps)
  const { verified, claims } = await prefetchRowState(spaceId, share, entries, { isOwn, foreignMount, deps })
  // The last point an abort can land: the rows are built without yielding.
  throwIfAborted(signal)
  const out = await buildRows(spaceId, share, entries, { isOwn, ownerOnline, ownedMount, foreignMount, pending, verified, claims, deps })

  // Truncation is a FACT the worker reports, never something the renderer infers from
  // (total > rows): on an incomplete read `total` is itself partial, so that inference collapses
  // to false exactly when the rows were capped — and the truncation goes silent.
  const truncated = listingTruncated({ rowCount: entries.length, total, cap, complete })
  if (truncated) log.debug(`share:list-files showing ${out.length} of ${total} rows for share ${share.id} (capped at ${cap})`)
  return { entries: out, complete, total, totalBytes, truncated, fileLimit: truncated ? cap : null }
}

// Whether this device holds an entry's content, answered from one read of its records: an owner
// holds what it has finished preparing; a mirror, what it verified; a browser, what it downloaded.
// By record, not by looking at the disk. The map lives for one pass over the catalog.
export async function heldBy(spaceId, share, { isOwn, mirrored, deps }) {
  if (isOwn) return (entry) => Boolean(entry.contentHash)
  if (mirrored) {
    const verified = await deps.listVerifiedForShare(spaceId, share.id)
    return (entry) => Boolean(entry.contentHash) && verified.get(entry.relPath) === entry.contentHash
  }
  const claims = await deps.listDownloadClaimsForShare(spaceId, share.name)
  return (entry) => {
    const claim = claims.get('/' + share.name + '/' + entry.relPath)
    return Boolean(claim) && Boolean(entry.contentHash) && (!claim.hash || claim.hash === entry.contentHash)
  }
}

// The summary of a share's folders at its catalog's live version and under one filter term. A
// version this device already summarised is answered from memory; anything else is one pass over the
// catalog that keeps no rows. A member's summary counts what the device holds, so it is valid for
// one version of the download history too. Only a whole read is kept: a partial summary describes a
// moment that the next read must not inherit. `version` is the catalog's alone, for what depends on
// nothing else.
async function folderSummaryFor({ spaceId, share, isOwn, mirrored, backend, filter, signal, deps }) {
  const needle = filterNeedle(filter)
  const version = isOwn ? await backend.ownVersion(spaceId) : await backend.watchedPeerVersion(spaceId, share)
  const stamp = (at) => (isOwn ? String(at) : [at, deps.downloadRecordsVersion(), mirrored ? 'mirror' : 'browse'].join(':'))
  const known = version === null ? null : takeFolderSummary(spaceId, share, stamp(version), needle)
  if (known) return { summary: known, complete: true, version }
  const heldAt = stamp('')
  const build = createFolderSummary({ term: filter, holds: await heldBy(spaceId, share, { isOwn, mirrored, deps }) })
  const read = await readShareCatalog({ spaceId, share, isOwn, backend, limit: 0, onEach: build.add, signal })
  const summary = build.result()
  const complete = read.complete !== false
  const readAt = isOwn ? version : read.version
  // A record written during the pass may or may not be counted: such a summary is not kept.
  const kept = complete && typeof readAt === 'number' && stamp('') === heldAt
  if (kept) keepFolderSummary(spaceId, share, stamp(readAt), summary)
  return { summary, complete, version: kept ? readAt : null }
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
function fetchingBelow(spaceId, share, summary, dir, { isOwn, ownerOnline, mirrored, deps }) {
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

// How many file rows one request may ask for.
export const FOLDER_PAGE_MAX = 500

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
  const { ownerOnline, ownedMount, foreignMount, pending } = await loadListingContext(spaceId, share, isOwn, deps)
  const mirrored = !!foreignMount && foreignMount.enabled
  // A paused mirror fetches nothing and still holds what it verified: pausing removes no file.
  const { summary, complete: summarised, version } = await folderSummaryFor({ spaceId, share, isOwn, mirrored: !!foreignMount, backend, filter, signal, deps })
  const root = /** @type {FolderRecord} */ (summary.dirs.get(''))
  const totals = { total: root.fileCount, totalBytes: root.totalBytes, onDevice: root.onDevice, onDeviceBytes: root.onDeviceBytes }
  // A folder the summary does not hold has nothing the filter keeps, or is gone.
  if (!summary.dirs.has(dir)) return { dir, folders: [], entries: [], offset: 0, count: 0, complete: summarised, ...totals }

  const folder = await folderNamesFor({ spaceId, share, isOwn, backend, summary, version, dir, signal })
  throwIfAborted(signal)
  const start = Math.min(Math.max(0, Math.floor(offset)), folder.names.length)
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
  const entries = await buildRows(spaceId, share, read.entries, { isOwn, ownerOnline, ownedMount, foreignMount, pending, verified, claims, deps })
  return {
    dir,
    folders: start === 0 ? folderRows(summary, dir, fetchingBelow(spaceId, share, summary, dir, { isOwn, ownerOnline, mirrored, deps })) : [],
    entries,
    offset: start,
    count: folder.names.length,
    complete: summarised && folder.complete && paged,
    ...totals,
  }
}

// The rows of a member's share whose download is under way: fetching, waiting, paused or failed. It
// is what the strip above a windowed list counts, since the window holds only the rows in view.
// Read by path, from the download engine's slots and the downloads kept across a restart.
/**
 * @param {string} spaceId
 * @param {StoredShare} share
 * @param {typeof import('../transfer/overlay/index.js').overlayBackend} backend
 * @param {{ signal?: CancellationSignal | null }} [opts]
 * @param {typeof listingDeps} [deps]
 * @returns {Promise<{ entries: ShareFileRow[] }>}
 */
export async function listShareUnderWay(spaceId, share, backend, { signal = null } = {}, deps = listingDeps) {
  if (share.owner === deps.getLocalPublicKeyHex()) return { entries: [] }
  const { ownerOnline, ownedMount, foreignMount, pending } = await loadListingContext(spaceId, share, false, deps)
  const prefix = '/' + share.name + '/'
  const relPaths = new Set(deps.activeShareDownloads(share))
  for (const drivePath of /** @type {Map<string, unknown>} */ (pending).keys()) if (drivePath.startsWith(prefix)) relPaths.add(drivePath.slice(prefix.length))
  if (relPaths.size === 0) return { entries: [] }
  const found = await backend.peerEntries(spaceId, share, [...relPaths])
  throwIfAborted(signal)
  if (found === null) return { entries: [] }
  const { verified, claims } = await prefetchRowState(spaceId, share, found, { isOwn: false, foreignMount, deps, paged: true })
  return { entries: await buildRows(spaceId, share, found, { isOwn: false, ownerOnline, ownedMount, foreignMount, pending, verified, claims, deps }) }
}

// Where a consumer's copy of a share file sits, by the rule its row's localPath follows: an enabled
// mirror's path for it — the collision sibling when the mirror renamed it — else the download claim.
export async function consumerFilePath(spaceId, share, relPath) {
  const foreignMount = await getForeignMount(spaceId, share.id)
  if (foreignMount && foreignMount.enabled) return pathFromMount(foreignMount.mountPath, localRelOf(foreignMount, relPath))
  const drivePath = '/' + share.name + '/' + relPath
  return (await getDownloadedPath(spaceId, drivePath)) || claimedPathFor(drivePath, null)
}
