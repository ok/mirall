// @ts-check
// The app-wide transfer surface: everything moving between this device and its spaces in one list,
// and the two verbs that act on all of it at once. Downloads come from the download engine's own
// pending rows and serves from the serve ledger, never from progress frames. A folder this device
// mirrors is one row, read from the records its mirror keeps: the list is read on every screen, so
// nothing here walks a catalog.

/** @import { WorkerIpc } from '../../shared/core/ipc.js' */
/** @import { Logger } from '../../shared/core/logger.js' */
/** @import { TransferDownload, TransferMirror } from '../../shared/contract/responses.js' */
import { errorMessage } from '../../shared/core/errors.js'
import { FILE_STATUS, TRANSFER_MIRROR_STATE } from '../../shared/contract/statuses.js'
import { getSpace } from '../../shared/spaces/space.js'
import { getForeignMount, listForeignMounts } from '../../shared/folders/mount-store.js'
import { mirrorBlockedFiles } from '../../shared/folders/foreign-folders.js'
import { setForeignEnabled } from '../../shared/folders/foreign-verbs.js'
import { mirrorMayFetch } from '../../shared/folders/mirror-policy.js'
import { readOwnMirror } from '../../shared/folders/mirror-records.js'
import { getLocalPublicKeyHex } from '../../shared/spaces/profile.js'
import { profileWritesPaused } from '../../shared/core/restore-guard.js'
import { isOwnerOnline } from '../../shared/network/presence-leases.js'
import { ownerSourceMissing } from '../../shared/network/source-availability.js'
import { listSharesForSpace } from '../../shared/shares/share-registry.js'
import { listPending } from '../../shared/transfer/pending-transfers.js'
import { listServing } from '../../shared/transfer/serve-ledger.js'
import { LOOSE_SHARE_ID, transferIdFor } from '../../shared/transfer/transfer-id.js'
import { downloadRowFor, groupTransfers, mirrorRowFor } from '../../shared/transfer/transfer-overview.js'
import { rateSamples } from '../../shared/transfer/transfer-meter.js'
import { overlayBackend } from '../../shared/transfer/overlay/index.js'
import { downloadChannel, looseShareOfOwner, pauseHandovers, pauseShareDownload, resumeHandovers, shareDownloadLanded, shareDownloadPhase } from '../../shared/transfer/overlay/share-downloads.js'
import { rosterEntryOf } from '../../shared/spaces/membership/read.js'

/** @typedef {{ spaceId: string, shareId: string, relPath: string, ownerKey: string, download: TransferDownload }} ListedDownload */

// One read per space or folder however many rows name it.
/** @template T @param {(key: string) => Promise<T>} read */
function memo(read) {
  /** @type {Map<string, Promise<T>>} */
  const seen = new Map()
  return (/** @type {string} */ key) => {
    let hit = seen.get(key)
    if (!hit) seen.set(key, (hit = read(key)))
    return hit
  }
}

// A folder this device mirrors is listed as one row (listedMirrors), so a download asked for before
// the mirror was set up is the mirror's from then on. A space that is gone has no rows to show.
/** @returns {Promise<ListedDownload[]>} */
async function listedDownloads() {
  const spaceOf = memo((spaceId) => getSpace(spaceId))
  const mirrored = memo(async (key) => Boolean(await getForeignMount(...(/** @type {[string, string]} */ (key.split('|'))))))
  /** @type {ListedDownload[]} */
  const out = []
  for (const row of await listPending()) {
    if (!downloadChannel.ownsPendingRow(row)) continue
    const { spaceId, shareId, relPath, ownerKey } = row
    if (shareId !== LOOSE_SHARE_ID && await mirrored(spaceId + '|' + shareId)) continue
    const space = await spaceOf(spaceId)
    const transferId = transferIdFor(spaceId, shareId, relPath)
    if (!space || shareDownloadLanded(transferId)) continue
    const owner = rosterEntryOf(space, ownerKey)
    const download = downloadRowFor(spaceId, row, {
      phase: shareDownloadPhase(transferId),
      ownerOnline: isOwnerOnline(ownerKey),
      sourceMissing: ownerSourceMissing(ownerKey, spaceId, shareId, relPath),
      ownerName: owner?.displayName || '',
    })
    if (download) out.push({ spaceId, shareId, relPath, ownerKey, download })
  }
  return out
}

// One row per mirrored folder that is not complete here. A folder whose share cannot be read has no
// name to show and is left out until it can.
/** @returns {Promise<Array<{ spaceId: string, mirror: TransferMirror }>>} */
async function listedMirrors() {
  const spaceOf = memo((spaceId) => getSpace(spaceId))
  const sharesOf = memo((spaceId) => listSharesForSpace(spaceId))
  const localKey = getLocalPublicKeyHex()
  /** @type {Array<{ spaceId: string, mirror: TransferMirror }>} */
  const out = []
  for (const mount of await listForeignMounts()) {
    const { spaceId, shareId, ownerKey } = mount
    const space = await spaceOf(spaceId)
    if (!space || space.leaving) continue
    const share = (await sharesOf(spaceId)).find((s) => s.id === shareId && s.owner === ownerKey)
    if (!share) continue
    const mirror = mirrorRowFor(mount, {
      name: share.name,
      ownerName: rosterEntryOf(space, ownerKey)?.displayName || '',
      recordState: (await readOwnMirror(spaceId, shareId))?.state ?? null,
      mayFetch: mirrorMayFetch({ ownerKey, localKey, ownerOnline: isOwnerOnline(ownerKey) }),
      blocked: mirrorBlockedFiles(spaceId, shareId),
    })
    if (mirror) out.push({ spaceId, mirror })
  }
  return out
}

// The bulk verbs reach folders as they reach files. A profile a restore holds refuses a mirror's
// record write, so the folders are skipped then and the downloads still go.
/** @param {(state: TransferMirror['state']) => boolean} wanted @param {boolean} enabled @param {Logger} log */
async function setMirrorsEnabled(wanted, enabled, log) {
  if (profileWritesPaused()) return 0
  let count = 0
  for (const { spaceId, mirror } of await listedMirrors()) {
    if (!wanted(mirror.state)) continue
    try {
      await setForeignEnabled(spaceId, mirror.shareId, enabled)
      count++
    } catch (err) {
      log.warn('a mirrored folder was not', enabled ? 'resumed:' : 'paused:', errorMessage(err))
    }
  }
  return count
}

/** @param {TransferMirror['state']} state */
const mirrorMoves = (state) => state === TRANSFER_MIRROR_STATE.SYNCING || state === TRANSFER_MIRROR_STATE.WAITING
/** @param {TransferMirror['state']} state */
const mirrorPaused = (state) => state === TRANSFER_MIRROR_STATE.PAUSED

// The share a paused row is resumed through: the owner's loose share, or the folder as the space
// lists it now. A folder that is gone resumes nothing.
/** @param {ListedDownload} d */
async function shareOf(d) {
  if (d.shareId === LOOSE_SHARE_ID) return (await looseShareOfOwner(d.spaceId, d.ownerKey)).share
  const shares = await listSharesForSpace(d.spaceId)
  return shares.find((s) => s.id === d.shareId && s.owner === d.ownerKey) ?? null
}

// What Pause All reaches: everything that is moving or would start moving by itself. A row the
// owner's absence holds is marked too, so it stays paused when they return.
/** @type {ReadonlySet<string>} */
const PAUSABLE = new Set([FILE_STATUS.DOWNLOADING, FILE_STATUS.WAITING, FILE_STATUS.PAUSED_OFFLINE])

/** @param {WorkerIpc} ipc @param {{ log: Logger }} deps */
export function registerTransfers(ipc, { log }) {
  ipc.handle('transfers:list', async (msg) => groupTransfers({ downloads: await listedDownloads(), serving: listServing(), mirrors: await listedMirrors(), limit: msg.limit ?? undefined }))

  ipc.handle('transfers:rates', async (msg) => rateSamples(msg.window))

  // The batches first: a file they start while the list is read is then already paused.
  ipc.handle('transfers:pause-all', async () => {
    let count = pauseHandovers()
    for (const { download } of await listedDownloads()) {
      const { status, transferId } = download.file
      if (!transferId || !PAUSABLE.has(status)) continue
      pauseShareDownload(transferId)
      count++
    }
    return { count: count + await setMirrorsEnabled(mirrorMoves, false, log) }
  })

  // Each row resumes into the folder it was going to, as its own Resume does, but on the bulk lane:
  // the concurrency limit holds for all of them, and a file clicked meanwhile starts ahead of them.
  ipc.handle('transfers:resume-all', async () => {
    resumeHandovers()
    let count = 0
    for (const d of await listedDownloads()) {
      if (d.download.file.status !== FILE_STATUS.PAUSED_INTERRUPTED) continue
      try {
        const share = await shareOf(d)
        if (!share) continue
        await overlayBackend.requestDownload(d.spaceId, share, d.relPath, { express: false })
        count++
      } catch (err) {
        log.warn('resume all: a download did not resume:', errorMessage(err))
      }
    }
    return { count: count + await setMirrorsEnabled(mirrorPaused, true, log) }
  })
}
