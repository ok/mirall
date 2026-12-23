// One line for the downloads under way in a listing: how many files, how many are done, bytes left
// and the overall percentage, plus the transfers Cancel All stops. It reads the rows, not a record of
// what the user clicked, so the strip and its Cancel All last as long as any download does: across
// a restart, an owner who went offline, and files started one click at a time. A batch the user
// started here adds its finished files while it runs. Pure, so test/unit drives it under plain Node.
import { isOnDeviceStatus } from '../../shared/contract/statuses.js'

/** @typedef {{ files: number, done: number, bytesLeft: number, pct: number, moving: boolean, batchLive: boolean, transferIds: string[] }} BatchProgress */
/** @typedef {{ status: string, size: number, transferId?: string }} ProgressRow */
/** @typedef {import('../../shared/contract/responses.js').DownloadRun} DownloadRun */

const MOVING = new Set(['downloading', 'verifying', 'waiting'])
const HELD = new Set(['paused-interrupted', 'paused-offline'])

// One file under way already shows its progress on its own row; the strip is for a set.
const MIN_UNBATCHED = 2

/**
 * `recent` is the window right after a batch request returned, before the listing has re-derived
 * the rows the engine started: an available batch row then still counts, so the strip shows at once.
 * @template {ProgressRow} T
 * @param {{ rows: readonly T[], keyOf: (row: T) => string, bytesOf: (row: T) => number, batchKeys?: readonly string[], recent?: boolean }} args
 * @returns {BatchProgress | null}
 */
export function deriveDownloadProgress({ rows, keyOf, bytesOf, batchKeys = [], recent = false }) {
  const batch = new Set(batchKeys)
  let total = 0
  let got = 0
  let done = 0
  let files = 0
  let moving = false
  let batchLive = false
  /** @type {string[]} */
  const transferIds = []
  for (const row of rows) {
    const inBatch = batch.has(keyOf(row))
    const underWay = MOVING.has(row.status) || HELD.has(row.status) || (inBatch && recent && row.status === 'remote')
    if (inBatch && isOnDeviceStatus(row.status)) {
      files += 1
      done += 1
      total += row.size
      got += row.size
      continue
    }
    if (!underWay) continue
    files += 1
    total += row.size
    got += bytesOf(row)
    if (!HELD.has(row.status)) moving = true
    if (inBatch) batchLive = true
    if (row.transferId) transferIds.push(row.transferId)
  }
  const underWay = files - done
  if (underWay === 0 || (underWay < MIN_UNBATCHED && !batchLive)) return null
  return { files, done, bytesLeft: Math.max(0, total - got), pct: total > 0 ? Math.floor((got / total) * 100) : 0, moving, batchLive, transferIds }
}

// Of a batch's files in no row, the ones not started yet, with their bytes; the rest finished.
// The worker's count decides where it has one. A batch it has not counted has started none while
// its start window is open, and all of them after. `bytes` is null while the worker still reads.
/** @param {{ absent: number, absentBytes: number, recent: boolean, notStarted: { files: number, bytes: number | null } | null }} args */
function unstartedOf({ absent, absentBytes, recent, notStarted }) {
  if (notStarted === null || notStarted.files === 0) return recent ? { files: absent, bytes: absentBytes } : { files: 0, bytes: 0 }
  if (notStarted.files >= absent) return { files: absent, bytes: absentBytes }
  return { files: notStarted.files, bytes: Math.min(absentBytes, notStarted.bytes ?? absentBytes) }
}

// The strip of a batch this window did not ask for: another window, the command line, or this one
// before it was reloaded. The worker's count of the run stands in for the batch's own files. A row
// that was started beside the run counts on top of it.
/**
 * @template {ProgressRow} T
 * @param {{ live: readonly T[], bytesOf: (row: T) => number, run: DownloadRun, unstarted: number }} args
 * @returns {BatchProgress | null}
 */
function deriveRunProgress({ live, bytesOf, run, unstarted }) {
  if (live.length === 0 && unstarted === 0) return null
  const files = Math.max(run.files, run.finished + live.length + unstarted)
  const total = Math.max(run.bytes, run.finishedBytes + live.reduce((n, row) => n + row.size, 0))
  const got = run.finishedBytes + live.reduce((n, row) => n + bytesOf(row), 0)
  return {
    files,
    done: run.finished,
    bytesLeft: Math.max(0, total - got),
    pct: total > 0 ? Math.floor((got / total) * 100) : 0,
    moving: live.some((row) => !HELD.has(row.status)) || unstarted > 0,
    batchLive: true,
    transferIds: live.flatMap((row) => (row.transferId ? [row.transferId] : [])),
  }
}

/**
 * The same strip for a listing that holds only the rows in view: `rows` are the share's rows under
 * way, read from the worker, so a batch file that is in none of them has finished or has not
 * started. `notStarted` is the worker's count of the second kind, read with the rows: a large
 * batch starts its files one after the other, and the strip covers all of them from the press.
 * Where that count is nothing, a batch inside its start window (`recent`) has started none yet.
 * `batch.bytes` is the size of what the batch asked for, which is what a file counts with while it
 * is in no row. Without a batch of this window's own, `run` is the worker's count of what was asked
 * for and what finished.
 * @template {ProgressRow & { relPath: string }} T
 * @param {{ rows: readonly T[], bytesOf: (row: T) => number, batch?: { keys: readonly string[], bytes: number } | null, recent?: boolean, notStarted?: { files: number, bytes: number | null } | null, run?: DownloadRun | null }} args
 * @returns {BatchProgress | null}
 */
export function deriveShareProgress({ rows, bytesOf, batch = null, recent = false, notStarted = null, run = null }) {
  const live = rows.filter((row) => MOVING.has(row.status) || HELD.has(row.status))
  if (!batch && run) return deriveRunProgress({ live, bytesOf, run, unstarted: notStarted?.files ?? 0 })
  const batchKeys = new Set(batch?.keys ?? [])
  const liveInBatch = live.filter((row) => batchKeys.has(row.relPath))
  const absent = batchKeys.size - liveInBatch.length
  const sum = (/** @type {readonly T[]} */ list, /** @type {(row: T) => number} */ of) => list.reduce((n, row) => n + of(row), 0)
  // What the batch asked for beyond the rows still under way: finished, or not started yet.
  const absentBytes = Math.max(0, (batch?.bytes ?? 0) - sum(liveInBatch, (row) => row.size))
  const { files: unstarted, bytes: unstartedBytes } = unstartedOf({ absent, absentBytes, recent, notStarted })
  const done = absent - unstarted
  const files = live.length + absent
  const batchLive = liveInBatch.length > 0 || unstarted > 0
  const underWay = files - done
  if (underWay === 0 || (underWay < MIN_UNBATCHED && !batchLive)) return null
  const total = sum(live, (row) => row.size) + absentBytes
  const got = sum(live, bytesOf) + absentBytes - unstartedBytes
  return {
    files,
    done,
    bytesLeft: Math.max(0, total - got),
    pct: total > 0 ? Math.floor((got / total) * 100) : 0,
    moving: live.some((row) => !HELD.has(row.status)) || unstarted > 0,
    batchLive,
    transferIds: live.flatMap((row) => (row.transferId ? [row.transferId] : [])),
  }
}

/**
 * What the batch's live region says: one sentence when downloads start, one when they end. A set
 * the user cancelled did not finish, and is not said to have.
 * @param {{ live: boolean, ended: boolean, cancelled: boolean }} state
 * @returns {'batch.progressAnnounce' | 'batch.progressCancelled' | 'batch.progressEnded' | null}
 */
export function batchAnnouncementKey({ live, ended, cancelled }) {
  if (live) return 'batch.progressAnnounce'
  if (!ended) return null
  return cancelled ? 'batch.progressCancelled' : 'batch.progressEnded'
}
