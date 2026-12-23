// What the batches of a listing asked for and how much of it has finished, whichever client asked.
// A finished file is in no row under way, so without this count a client that did not ask for the
// batch cannot tell a finished file from one that was never in it. A run takes in every batch asked
// for while it lasts, and ends once none of its files is open. Kept in memory: after a restart the
// rows still to finish are all there is to count.
//
// Imports nothing from `bare-*`, so it loads under plain Node and unit-tests directly.
import { transferIdParts } from '../transfer-id.js'

/** @typedef {{ open: Map<string, number>, files: number, bytes: number }} Run */
/** @typedef {{ files: number, bytes: number, finished: number, finishedBytes: number }} DownloadRun */

export function createDownloadRuns() {
  /** @type {Map<string, Run>} */
  const runs = new Map()
  const keyOf = (/** @type {string} */ spaceId, /** @type {string} */ shareId) => spaceId + '|' + shareId

  /** @param {string} spaceId @param {string} shareId @param {string} relPath */
  function drop(spaceId, shareId, relPath) {
    const key = keyOf(spaceId, shareId)
    const run = runs.get(key)
    if (run?.open.delete(relPath) && run.open.size === 0) runs.delete(key)
  }

  return {
    /** @param {string} spaceId @param {string} shareId @param {readonly { relPath: string, size: number }[]} files */
    ask(spaceId, shareId, files) {
      if (files.length === 0) return
      const key = keyOf(spaceId, shareId)
      const run = runs.get(key) ?? { open: new Map(), files: 0, bytes: 0 }
      for (const { relPath, size } of files) run.open.set(relPath, size)
      runs.set(key, run)
    },
    /** @param {string} spaceId @param {string} shareId @param {string} relPath */
    finish(spaceId, shareId, relPath) {
      const run = runs.get(keyOf(spaceId, shareId))
      const size = run?.open.get(relPath)
      if (!run || size === undefined) return
      run.files += 1
      run.bytes += size
      drop(spaceId, shareId, relPath)
    },
    // Failed, cancelled, removed or never started: no longer part of what the run will bring.
    drop,
    /** @param {string} spaceId @param {string} shareId */
    end(spaceId, shareId) { runs.delete(keyOf(spaceId, shareId)) },
    /** @param {string} spaceId */
    endSpace(spaceId) {
      for (const key of [...runs.keys()]) if (key.startsWith(spaceId + '|')) runs.delete(key)
    },
    clear() { runs.clear() },
    /** @param {string} spaceId @param {string} shareId @returns {DownloadRun | null} */
    read(spaceId, shareId) {
      const run = runs.get(keyOf(spaceId, shareId))
      if (!run) return null
      let openBytes = 0
      for (const size of run.open.values()) openBytes += size
      return { files: run.files + run.open.size, bytes: run.bytes + openBytes, finished: run.files, finishedBytes: run.bytes }
    },
  }
}

/**
 * The download channel with every way a file's download ends counted in `runs`, before the event
 * that makes a client read the count again.
 * @template {Record<string, any>} C
 * @param {C} channel
 * @param {ReturnType<typeof createDownloadRuns>} runs
 * @returns {C}
 */
export function countRuns(channel, runs) {
  const dropId = (/** @type {string} */ transferId) => {
    const parts = transferIdParts(transferId)
    if (parts) runs.drop(parts.spaceId, parts.shareId, parts.relPath)
  }
  return {
    ...channel,
    emitComplete: (/** @type {any} */ job, /** @type {string} */ localPath) => {
      runs.finish(job.spaceId, job.shareId, job.relPath)
      channel.emitComplete(job, localPath)
    },
    emitError: (/** @type {any} */ job, /** @type {string} */ errorCode) => {
      runs.drop(job.spaceId, job.shareId, job.relPath)
      channel.emitError(job, errorCode)
    },
    emitCancelled: (/** @type {string} */ spaceId, /** @type {string} */ transferId, /** @type {any[]} */ ...rest) => {
      dropId(transferId)
      channel.emitCancelled(spaceId, transferId, ...rest)
    },
    emitRemovedByOwner: (/** @type {string} */ spaceId, /** @type {string} */ pendingKey, /** @type {any} */ row, /** @type {string} */ transferId) => {
      dropId(transferId)
      channel.emitRemovedByOwner(spaceId, pendingKey, row, transferId)
    },
  }
}
