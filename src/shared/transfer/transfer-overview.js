// Every transfer on this device as one list, grouped by space: the downloads the user asked for and
// the files other members are fetching from it. Pure: the worker's handler reads the pending rows,
// the engine and the serve ledger, and this turns them into the rows the listings already use.
//
// A download is listed while it is a transfer: moving, waiting for a slot, paused, or failed. A row
// that is still waiting for its owner to hash the file is not one yet, and a finished download has
// no pending row. A serve is listed once a member is fetching; one that only has members waiting
// while the file is hashed is not. A folder this device mirrors is one row while it is not complete
// here, never a row per file.
import { consumerRowStatusFor } from './transfer-status.js'
import { FILE_STATUS, MIRROR_STATE, TRANSFER_MIRROR_STATE } from '../contract/statuses.js'
import { isMountFault, mountFault } from '../contract/mount-fault.js'
import { LOOSE_SHARE_ID, transferIdFor } from './transfer-id.js'
/** @import { TransferDownload, TransferMirror, TransferServing, TransferSpace } from '../contract/responses.js' */
/** @import { TransferMirrorState } from '../contract/statuses.js' */

const LISTED = new Set([
  FILE_STATUS.DOWNLOADING, FILE_STATUS.WAITING, FILE_STATUS.PAUSED_INTERRUPTED, FILE_STATUS.PAUSED_OFFLINE, FILE_STATUS.ERROR,
])

// A folder row's key is '/<folder>/<relPath>', so the folder's name is what sits between.
function folderNameOf(row) {
  const tail = '/' + row.relPath
  return row.filePath.endsWith(tail) ? row.filePath.slice(1, -tail.length) : ''
}

/**
 * The listing row of one pending download, or null when it is not a transfer.
 * @param {string} spaceId
 * @param {{ filePath: string, relPath: string, shareId: string, ownerKey: string, total?: number, contentHash?: string, bytesTransferred?: number, errorCode?: string }} row
 * @param {{ phase: 'waiting' | 'active' | null, ownerOnline: boolean, sourceMissing?: boolean, ownerName: string }} facts
 * @returns {TransferDownload | null}
 */
export function downloadRowFor(spaceId, row, { phase, ownerOnline, sourceMissing = false, ownerName }) {
  const view = consumerRowStatusFor({
    hashed: Boolean(row.contentHash), isActive: phase !== null, isWaiting: phase === 'waiting', pendingRow: row, ownerOnline, sourceMissing,
  })
  if (!LISTED.has(view.status)) return null
  const content = {
    size: row.total || 0, hash: row.contentHash || '', mtime: 0, status: view.status, localPath: null,
    pendingBytes: view.pendingBytes, errorCode: view.errorCode, transferId: transferIdFor(spaceId, row.shareId, row.relPath),
  }
  if (row.shareId === LOOSE_SHARE_ID) {
    const file = { path: row.filePath, ...content, owner: { displayName: ownerName, publicKey: row.ownerKey } }
    return { kind: 'loose', shareId: row.shareId, ownerKey: row.ownerKey, folder: null, file }
  }
  return { kind: 'share', shareId: row.shareId, ownerKey: row.ownerKey, folder: folderNameOf(row), file: { relPath: row.relPath, ...content } }
}

// Read from what the mirror records, never by counting its files. A local fault outranks a pause,
// since a mirror the disk stopped is disabled too. A paused mirror is a transfer only when it was
// short of files as it was paused, and an enabled one only while its last pass left files missing.
/**
 * @param {{ mount: { enabled?: boolean, status?: string, pausedIncomplete?: boolean }, recordState: string | null, mayFetch: boolean, blocked: number }} facts
 * @returns {TransferMirrorState | null}
 */
export function mirrorTransferState({ mount, recordState, mayFetch, blocked }) {
  if (isMountFault(mount.status)) return TRANSFER_MIRROR_STATE.FAULT
  if (mount.enabled === false) return mount.pausedIncomplete ? TRANSFER_MIRROR_STATE.PAUSED : null
  if (recordState !== MIRROR_STATE.SYNCING) return null
  if (blocked > 0) return TRANSFER_MIRROR_STATE.FAULT
  return mayFetch ? TRANSFER_MIRROR_STATE.SYNCING : TRANSFER_MIRROR_STATE.WAITING
}

/**
 * The row of one mirrored folder, or null when it is complete on this device.
 * @param {{ shareId: string, ownerKey: string, enabled?: boolean, status?: string, lastError?: string | null, pausedIncomplete?: boolean }} mount
 * @param {{ name: string, ownerName: string, recordState: string | null, mayFetch: boolean, blocked: number }} facts
 * @returns {TransferMirror | null}
 */
export function mirrorRowFor(mount, { name, ownerName, recordState, mayFetch, blocked }) {
  const state = mirrorTransferState({ mount, recordState, mayFetch, blocked })
  if (!state) return null
  const fault = mountFault(mount.status, mount.lastError)
  return { shareId: mount.shareId, ownerKey: mount.ownerKey, ownerName, name, state, faultCode: fault ? fault.code : null, blocked: fault ? 0 : blocked }
}

/**
 * `limit` bounds the download rows of each status in a space, so a failed one is listed however many
 * wait; `downloadCounts` counts them all.
 * @param {{ downloads: Array<{ spaceId: string, download: TransferDownload }>, serving: TransferServing[], mirrors: Array<{ spaceId: string, mirror: TransferMirror }>, limit?: number }} input
 * @returns {TransferSpace[]}
 */
export function groupTransfers({ downloads, serving, mirrors, limit = Infinity }) {
  /** @type {Map<string, TransferSpace>} */
  const bySpace = new Map()
  const group = (spaceId) => {
    let g = bySpace.get(spaceId)
    if (!g) bySpace.set(spaceId, (g = { spaceId, downloads: [], downloadCounts: {}, serving: [], mirrors: [] }))
    return g
  }
  for (const { spaceId, download } of downloads) {
    const g = group(spaceId)
    const count = (g.downloadCounts[download.file.status] ?? 0) + 1
    g.downloadCounts[download.file.status] = count
    if (count <= limit) g.downloads.push(download)
  }
  for (const s of serving) if (s.peers.length > 0) group(s.spaceId).serving.push(s)
  for (const { spaceId, mirror } of mirrors) group(spaceId).mirrors.push(mirror)
  return [...bySpace.values()]
}
