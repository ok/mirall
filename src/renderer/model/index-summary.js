// What the owner's folder-scan notice says, given the worker's index status
// (owned-folder:index-status / event:owned-folder-index-progress).
//
// This counts the SCAN — the publish scheduler's queue depth — not the rows on screen. FolderTree's
// "N adding" badge counts rows whose status is publishing/preparing, and the two legitimately
// disagree: a queued file has no catalog entry yet, so it has no row to count. That gap is the whole
// reason this notice exists, so the numbers must never be presented as the same measurement.
//
// `adding` and `bytesQueued` are PUBLISH work only: the queue carries retires too (a delete is
// enqueued with the departing file's size), and a retire is not an addition.

/**
 * @typedef {object} IndexStatus
 * @property {number} [adding]
 * @property {number} [queued]
 * @property {number} [running]
 * @property {number} [done]
 * @property {number} [failed]
 * @property {number | null} [totalOnDisk]
 * @property {number} [bytesQueued]
 * @property {number} [waiting]
 * @property {number | null} [fileLimit]
 * @property {number} [missing]
 */

/** @typedef {{ active: boolean, scanning: boolean, paused: boolean, files: number, bytesQueued: number, waiting: number, fileLimit: number, missing: number }} IndexSummary */

/** @param {number | null | undefined} n */
const count = (n) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0)

// A paused index has an EMPTY queue — pausing drops it, and rebuilding it costs one walk because a
// published file is never re-hashed — so `paused` is deliberately independent of `active`: a paused
// folder reports the same zero a finished one does, and only the mount tells them apart.
/**
 * @param {IndexStatus | null | undefined} status
 * @param {{ paused?: boolean, scanning?: boolean } | null} [mount]
 * @returns {IndexSummary}
 */
export function deriveIndexSummary(status, mount) {
  const files = count(status?.adding)
  const paused = !!mount?.paused
  // The scan's first phase walks the disk and fills no queue, so `adding` is 0 for the whole of it
  // — minutes on a large folder, during which the notice would otherwise show nothing and offer no
  // way to stop. That is exactly when a user reaches for one, so the phase counts as active.
  const scanning = !paused && !!mount?.scanning
  return {
    active: files > 0 || scanning,
    scanning: scanning && files === 0,
    paused,
    files,
    // Already publish-only and already dropped when an item starts, so this is what is still
    // WAITING to be read; the running file's own bytes are on its row's bar.
    bytesQueued: files > 0 ? count(status?.bytesQueued) : 0,
    // Files held back because the folder is at its file limit. Nothing waits without a limit.
    waiting: count(status?.fileLimit) > 0 ? count(status?.waiting) : 0,
    fileLimit: count(status?.fileLimit),
    missing: count(status?.missing),
  }
}
