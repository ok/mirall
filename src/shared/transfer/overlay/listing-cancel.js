// Cancel All: every download of one listing, however many wait. The answer is owed once the cancel is
// durable, which is one write; the partials and the per-file frames follow it.
import fs from 'bare-fs'
import { createLoopBudget } from '../../core/loop-budget.js'
import { memberWaits } from '../../network/share-wait.js'
import { clearPendingRows, getPendingFor } from '../pending-transfers.js'
import { partialPathFor } from '../partial-suffix.js'

export function createListingCancel({ registry, pausedHashes, retries, channel, log, abortFetch, discardPartial, forgetIntent }) {
  const holds = (finalPath) => [...registry.values()].some((slot) => !slot.cancelled && slot.finalPath === finalPath)

  // Discard many transfers of one listing: `pendingKeys` is transferId -> pending key. Every slot is
  // marked before anything awaits, so the place an aborted fetch frees goes to none of them. Resolves
  // once the rows are gone, which is what makes the cancel durable; what is left of each file is
  // cleaned up after that.
  async function cancelMany(spaceId, shareId, pendingKeys) {
    for (const transferId of pendingKeys.keys()) {
      memberWaits.cancel(transferId)
      retries.cancel(transferId)
      const slot = registry.get(transferId)
      if (!slot) { pausedHashes.notify(transferId); continue }
      slot.cancelled = true
      abortFetch(slot, { discardPartial: true })
      if (slot.waiting) registry.delete(transferId)
    }
    let rows
    try {
      rows = await clearPendingRows(spaceId, pendingKeys.values())
    } catch (err) {
      log.warn('could not clear the pending rows of a cancelled listing:', shareId, '-', err.message)
      channel.emitUpdated(spaceId, shareId)
      throw err
    }
    for (const transferId of pendingKeys.keys()) forgetIntent(transferId)
    channel.emitUpdated(spaceId, shareId)
    cleanUpCancelled(spaceId, pendingKeys, rows)
      .catch((err) => log.warn('cleaning up after a cancelled listing failed:', shareId, '-', err.message))
  }

  // The rows with bytes on disk first: a crash in here leaves their partials behind. A file asked for
  // again meanwhile is that download's: its partial and its progress stay.
  async function cleanUpCancelled(spaceId, pendingKeys, rows) {
    const budget = createLoopBudget()
    const started = (row) => (row?.bytesTransferred > 0 ? 0 : 1)
    const files = [...pendingKeys].map(([transferId, pendingKey]) => ({ transferId, pendingKey, row: rows.get(pendingKey) ?? null }))
    files.sort((a, b) => started(a.row) - started(b.row))
    for (const { transferId, pendingKey, row } of files) {
      if (budget.spent()) await budget.cede()
      const partial = row?.finalPath && fs.existsSync(partialPathFor(row.finalPath))
      // The row is read before the slot, which is what a new download takes first.
      const askedAgain = partial && await getPendingFor(spaceId, pendingKey)
      const slot = registry.get(transferId)
      if (askedAgain || (slot && !slot.cancelled)) continue
      if (partial && !holds(row.finalPath)) discardPartial(row.finalPath)
      channel.emitCancelled(spaceId, transferId, pendingKey, row)
    }
  }

  return cancelMany
}
