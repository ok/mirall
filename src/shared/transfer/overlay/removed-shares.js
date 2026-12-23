// The downloads of folders their owner no longer shares. An owner who stops sharing writes a
// tombstone into their profile bee and leaves the folder's catalog as it was, so nothing in the
// catalog ends a download that is under way. Only a tombstone does: a record that cannot be read is
// an owner who is away.
import { getForeignMount } from '../../folders/mount-store.js'
import { readPeerShareEntry } from '../../shares/shares.js'
import { createLogger } from '../../core/logger.js'
import { listPending } from '../pending-transfers.js'
import { LOOSE_SHARE_ID } from '../transfer-id.js'
import { cancelListingDownloads, downloadChannel } from './share-downloads.js'

const log = createLogger('removed-shares')

/**
 * Ends every download of `ownerKey`'s removed folders as Cancel All does: the partial and the row
 * go. A failed row goes too, since there is nothing left to retry. A mirrored folder is left to its
 * mirror (folders/foreign-orphan.js).
 * @param {{ activeSlots: () => Iterable<[string, { spaceId: string, ownerKey: string, job?: { shareId: string } }]>, cancelByKey: (spaceId: string, pendingKey: string, transferId: string) => Promise<object | null> }} engine
 * @param {string} ownerKey
 */
export async function endRemovedShareDownloads(engine, ownerKey) {
  const rows = (await listPending()).filter((row) => row.ownerKey === ownerKey && row.shareId !== LOOSE_SHARE_ID && downloadChannel.ownsPendingRow(row))
  /** @type {Map<string, { spaceId: string, shareId: string }>} */
  const shares = new Map()
  const note = (spaceId, shareId) => shares.set(spaceId + '|' + shareId, { spaceId, shareId })
  for (const { spaceId, shareId } of rows) note(spaceId, shareId)
  for (const [, slot] of engine.activeSlots()) {
    if (slot.ownerKey === ownerKey && slot.job && slot.job.shareId !== LOOSE_SHARE_ID) note(slot.spaceId, slot.job.shareId)
  }
  for (const { spaceId, shareId } of shares.values()) {
    if (await getForeignMount(spaceId, shareId)) continue
    const record = await readPeerShareEntry(ownerKey, spaceId, shareId)
    if (!record?.deletedAt) continue
    log.info('owner removed share', shareId, '— ending its downloads')
    await cancelListingDownloads(spaceId, shareId)
    for (const row of rows) {
      if (row.spaceId !== spaceId || row.shareId !== shareId || !row.errorCode) continue
      await engine.cancelByKey(spaceId, row.filePath, downloadChannel.transferIdForRow(spaceId, row))
        .catch((err) => log.warn('could not end a failed download of a removed share:', row.filePath, '-', err.message))
    }
  }
}
