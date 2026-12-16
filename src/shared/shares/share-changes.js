// What changed in a folder share's listing since a reader last asked: the answer to share:changes.
// The summary's journal (folder-summary-cache.js) names what the catalog and this device's records
// changed; what a member's transfers changed is found here, by comparing their state between asks.
import { throwIfAborted } from '../core/cancellation.js'
import { transferIdFor } from '../transfer/transfer-id.js'
import { markListIncomplete } from '../transfer/list-deficits.js'
import { parentDir } from './folder-summary.js'
import { keptFolderSummary } from './folder-summary-cache.js'
import { listingDeps, loadListingContext, folderSummaryFor, fetchingBelow, prefetchRowState, buildRows } from './share-listing.js'
/** @import { CancellationSignal } from '../core/cancellation.js' */
/** @import { StoredShare } from './shares.js' */
/** @import { ShareFolderChanges } from '../contract/responses.js' */
/** @import { FolderRecord } from './folder-summary.js' */

// What a member's rows show of its transfers, by path: the download engine's slot and its phase,
// the file a mirror is fetching, and the download kept across a restart. Two reads that differ for
// a path are a changed row.
function transferStates(spaceId, share, { mirrored, pending, deps }) {
  const states = new Map()
  for (const relPath of deps.activeShareDownloads(share)) states.set(relPath, 'slot:' + deps.transferPhase(transferIdFor(spaceId, share.id, relPath)))
  const fetching = mirrored ? deps.foreignFetchPath(spaceId, share.id) : null
  if (fetching) states.set(fetching, 'fetch')
  const prefix = '/' + share.name + '/'
  for (const [drivePath, row] of pending) {
    if (row.shareId !== share.id || !drivePath.startsWith(prefix)) continue
    const relPath = drivePath.slice(prefix.length)
    states.set(relPath, (states.get(relPath) ?? '') + JSON.stringify(row))
  }
  return states
}

function noteTransfers(kept, now) {
  const before = kept.transfers
  kept.transfers = now
  if (!before) return
  for (const [relPath, state] of now) if (before.get(relPath) !== state) kept.journal.touch(relPath)
  for (const relPath of before.keys()) if (!now.has(relPath)) kept.journal.touch(relPath)
}

// The rows of the folders above the changed files, as they are now.
function foldersAbove(relPaths, summary, fetchingIn) {
  const rows = new Map()
  for (const relPath of relPaths) {
    for (let dir = parentDir(relPath); dir !== '' && !rows.has(dir); dir = parentDir(dir)) {
      const record = summary.dirs.get(dir)
      if (!record) continue
      const { name, path, fileCount, totalBytes, folderCount, preparing, onDevice } = record
      rows.set(dir, { name, path, fileCount, totalBytes, folderCount, preparing, onDevice, downloading: fetchingIn(parentDir(dir)).get(name) ?? 0 })
    }
  }
  return [...rows.values()]
}

// The row state of a handful of paths anywhere in a share: each is read on its own, where a page
// reads the one span its rows share.
async function prefetchRowStateAt(spaceId, share, entries, { isOwn, foreignMount, deps }) {
  const each = await Promise.all(entries.map((entry) => prefetchRowState(spaceId, share, [entry], { isOwn, foreignMount, deps, paged: true })))
  const verified = new Map()
  const claims = new Map()
  for (const state of each) {
    for (const [key, value] of state.verified) verified.set(key, value)
    for (const [key, value] of state.claims) claims.set(key, value)
  }
  return { verified, claims }
}

// How many changed files one answer lists; past it the reader is told only that many changed.
export const CHANGES_MAX_ROWS = 200

// What changed in a share's listing since `since`, a token an earlier answer gave: the rows of the
// files that changed, the rows of the folders above them, and the folders whose files or
// subfolders came or went, whose pages a reader reads again. `kind` is 'rows' for such an answer,
// 'many' when more files changed than one answer lists, and 'unknown' when the listing cannot be
// followed from the token (none given, a summary read anew, a change nothing names): for both the
// reader reads its pages again. Every answer carries the share's numbers and the token to ask
// from next. A reader takes its token before it reads the pages it will follow.
/**
 * @param {string} spaceId
 * @param {StoredShare} share
 * @param {typeof import('../transfer/overlay/index.js').overlayBackend} backend
 * @param {{ filter?: string, since?: string, signal?: CancellationSignal | null }} [at]
 * @param {typeof listingDeps} [deps]
 * @returns {Promise<ShareFolderChanges>}
 */
export async function listShareChanges(spaceId, share, backend, { filter = '', since = '', signal = null } = {}, deps = listingDeps) {
  throwIfAborted(signal)
  const isOwn = share.owner === deps.getLocalPublicKeyHex()
  const { ownerOnline, sourceMissing, ownedMount, foreignMount, pending } = await loadListingContext(spaceId, share, isOwn, deps)
  const mirrored = !!foreignMount && foreignMount.enabled
  const { summary, complete } = await folderSummaryFor({ spaceId, share, isOwn, mirrored: !!foreignMount, backend, filter, signal, deps })
  // Taken now: the summary and its journal move on with the next read (folderSummaryFor).
  const root = /** @type {FolderRecord} */ (summary.dirs.get(''))
  const none = { rows: [], folders: [], relisted: [], total: root.fileCount, totalBytes: root.totalBytes, onDevice: root.onDevice, onDeviceBytes: root.onDeviceBytes }
  const kept = keptFolderSummary(spaceId, share, summary.needle)
  if (!complete || !kept || kept.build.result() !== summary) return { token: '', kind: 'unknown', ...none }
  if (!isOwn) noteTransfers(kept, transferStates(spaceId, share, { mirrored, pending, deps }))
  const token = kept.journal.token()
  const changes = kept.journal.since(since)
  if (!changes) return { token, kind: 'unknown', ...none }
  if (changes.paths.size > CHANGES_MAX_ROWS) return { token, kind: 'many', ...none }
  const shown = [...changes.paths].filter((relPath) => summary.keeps(parentDir(relPath), relPath.slice(relPath.lastIndexOf('/') + 1)))
  const fetching = new Map()
  const fetchingIn = (dir) => {
    if (!fetching.has(dir)) fetching.set(dir, fetchingBelow(spaceId, share, summary, dir, { isOwn, ownerOnline, mirrored, deps }))
    return fetching.get(dir)
  }
  const folders = foldersAbove(shown, summary, fetchingIn)
  const relisted = [...changes.relisted]

  const found = shown.length === 0 ? [] : isOwn ? await backend.ownEntries(spaceId, share.id, shown) : await backend.peerEntries(spaceId, share, shown)
  throwIfAborted(signal)
  if (found === null) {
    markListIncomplete(spaceId)
    return { token, kind: 'unknown', ...none }
  }
  const { verified, claims } = await prefetchRowStateAt(spaceId, share, found, { isOwn, foreignMount, deps })
  throwIfAborted(signal)
  const rows = await buildRows(spaceId, share, found, { isOwn, ownerOnline, sourceMissing, ownedMount, foreignMount, pending, verified, claims, deps })
  return { ...none, token, kind: 'rows', rows, folders, relisted }
}
