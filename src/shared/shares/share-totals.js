// How many bytes a share holds, and how many of them this device has: read whole once, then moved by
// what changed in the catalog and in this device's records, so an answer after a change costs the
// change and not the share. The two numbers count what a whole read counts (catalog-tally.js).
//
// Kept totals are replaced and never edited, each a whole answer at the versions it names. So a
// follow that fails leaves nothing half counted, and readers that overlap need no turns.
import { createLogger } from '../core/logger.js'
import { peerReadTimeoutMs, remainingMs } from '../core/with-timeout.js'
import { relKeyEscapes } from '../folders/path-keys.js'
import { readCatalogKey } from './catalog-keys.js'
import { listingDeps, changesSince, readShareCatalog } from './share-listing.js'
import { keptShareTotals, keepShareTotals } from './folder-summary-cache.js'
/** @import { StoredShare } from './shares.js' */
/** @import { KeptTotals } from './folder-summary-cache.js' */

const log = createLogger('share-totals')

// Finding a changed path costs about as much as reading this many files in passing, so past one
// change in as many files a whole read is the cheaper answer.
const FILES_PER_CHANGE = 50
const FOLLOW_MIN = 20

const followLimit = (files) => Math.max(FOLLOW_MIN, Math.floor(files / FILES_PER_CHANGE))

const counts = (entry) => entry !== null && !relKeyEscapes(entry.relPath)
const bytesOf = (entry) => (counts(entry) && Number.isFinite(entry.size) ? entry.size : 0)

// A size is the owner's word, and taking one out of a sum gives back what was there before only
// while all of them are exact.
const exact = (...sums) => sums.every(Number.isSafeInteger)

/** @param {KeptTotals} kept @returns {Promise<KeptTotals | null>} */
async function followTotals(kept, { spaceId, share, mode, backend, deps, timeoutMs }) {
  const since = await changesSince({ ...kept, mode }, { spaceId, share, backend, deps, limit: followLimit(kept.files), timeoutMs })
  if (!since) return null
  let { files, totalBytes, heldBytes } = kept
  for (const { before, heldBefore, after, heldAfter } of since.changes) {
    const was = bytesOf(before)
    const is = bytesOf(after)
    files += Number(counts(after)) - Number(counts(before))
    totalBytes += is - was
    heldBytes += (heldAfter ? is : 0) - (heldBefore ? was : 0)
    if (!exact(was, is, totalBytes, heldBytes)) return null
  }
  return { catalog: since.catalog, records: since.records, files, totalBytes, heldBytes }
}

async function readTotals({ spaceId, share, isOwn, mode, backend, deps, timeoutMs }) {
  const held = mode === 'mirror' ? await deps.listHoldMarks(spaceId, share, { mirrored: true }) : { version: 0, marks: new Map() }
  let heldBytes = 0
  const onEach = (entry) => {
    if (entry.contentHash && held.marks.get(entry.relPath) === entry.contentHash) heldBytes += bytesOf(entry)
  }
  const { total, totalBytes, stalled, version } = await readShareCatalog({ spaceId, share, isOwn, backend, limit: 0, onEach: mode === 'mirror' ? onEach : null, timeoutMs })
  return { totals: { catalog: version, records: held.version, files: total, totalBytes, heldBytes }, stalled }
}

// `heldBytes` counts what a mirror verified at the owner's current content; it is 0 for a share that
// is not `mirrored`. `stalled` says a member's catalog could not be read to its end, so the numbers
// count part of the share. Kept totals answer from what this device has been told of the catalog,
// without asking the owner for more: an append pokes the reader again.
/**
 * @param {{ spaceId: string, share: StoredShare, isOwn: boolean, mirrored: boolean, backend: typeof import('../transfer/overlay/index.js').overlayBackend, deps?: typeof listingDeps }} opts
 * @returns {Promise<{ totalBytes: number, heldBytes: number, stalled: boolean }>}
 */
export async function shareTotalsFor({ spaceId, share, isOwn, mirrored, backend, deps = listingDeps }) {
  // One budget for the follow and the whole read behind it: a member out of reach costs it once.
  const deadlineAt = Date.now() + peerReadTimeoutMs()
  const mode = isOwn ? 'own' : mirrored ? 'mirror' : 'unheld'
  const of = { spaceId, shareId: share.id, catalogKey: readCatalogKey(share).keyHex, mode }
  const version = isOwn ? await backend.ownVersion(spaceId) : await backend.watchedPeerVersion(spaceId, share)
  const kept = version === null ? null : keptShareTotals(of)
  if (kept) {
    const current = kept.catalog === version && kept.records === (mirrored ? deps.downloadRecordsVersion() : 0)
    const followed = current ? kept : await followTotals(kept, { spaceId, share, mode, backend, deps, timeoutMs: remainingMs(deadlineAt) }).catch((err) => {
      log.debug('share totals could not follow their catalog, reading it whole:', err.message)
      return null
    })
    if (followed) {
      keepShareTotals(of, followed)
      return { totalBytes: followed.totalBytes, heldBytes: followed.heldBytes, stalled: false }
    }
  }
  const { totals, stalled } = await readTotals({ spaceId, share, isOwn, mode, backend, deps, timeoutMs: remainingMs(deadlineAt) })
  // Only a whole read has a version: a partial one describes a moment the next read must not inherit.
  if (typeof totals.catalog === 'number' && exact(totals.totalBytes, totals.heldBytes)) keepShareTotals(of, totals)
  return { totalBytes: totals.totalBytes, heldBytes: totals.heldBytes, stalled }
}
