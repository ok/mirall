// @ts-check
// "Check a File": hash a local file and say which transfers in the Activity Log it is identical to.
// One check per id per client, cancelled by id or by the client going away; the hashing is the
// slow part, so it reports progress and polls the token per chunk.

/** @import { WorkerIpc } from '../../shared/core/ipc.js' */
/** @import { FileCheckResult } from '../../shared/contract/responses.js' */
import fs from 'bare-fs'
import path from 'bare-path'
import { hashFileWithSha256 } from '../../shared/transfer/overlay/overlay-hash.js'
import { everyRowNewestFirst } from '../../shared/audit/audit-query.js'
import { fileCheckVerdict, RECEIPT_KINDS } from '../../shared/audit/file-check-verdict.js'
import { hasUnreportedSuppression } from '../../shared/audit/audit-log.js'
import { createCancellation } from '../../shared/core/cancellation.js'
import { AppError } from '../../shared/core/errors.js'
import { CODES } from '../../shared/contract/errors.js'
import { tipHint, TIP_HINT } from '../../shared/tips/tip-hints.js'

// A multi-gigabyte read delivers tens of thousands of chunks; the bar needs a few frames a second.
const PROGRESS_INTERVAL_MS = 150

/** @param {WorkerIpc} ipc */
export function registerFileCheck(ipc) {
  /** @type {Map<number, Map<string, ReturnType<typeof createCancellation>>>} */
  const checks = new Map()
  const cancelled = (/** @type {string} */ why) => new AppError(CODES.ECANCELLED, why)

  ipc.handle('audit:cancel-check', async (msg, ctx) => {
    checks.get(ctx.client.id)?.get(msg.checkId)?.abort(cancelled('cancelled by the caller'))
    return { ok: true }
  })

  ipc.onClientDisconnect((client) => {
    for (const token of checks.get(client.id)?.values() ?? []) token.abort(cancelled('client disconnected'))
    checks.delete(client.id)
  })

  ipc.handle('audit:check-file', async (msg, ctx) => {
    const local = createCancellation()
    const off = ctx.signal?.onAbort((reason) => local.abort(reason))
    let mine = checks.get(ctx.client.id)
    if (!mine) checks.set(ctx.client.id, (mine = new Map()))
    mine.get(msg.checkId)?.abort(cancelled('superseded by a newer check under the same id'))
    mine.set(msg.checkId, local)
    try {
      const result = await runCheck(msg.filePath, local.signal, (bytes, total) => {
        if (!local.signal.aborted) ipc.emit('event:file-check-progress', { checkId: msg.checkId, bytes, total }, { to: ctx.client })
      })
      tipHint(TIP_HINT.FILE_CHECKED)
      return result
    } finally {
      off?.()
      if (mine.get(msg.checkId) === local) mine.delete(msg.checkId)
      if (mine.size === 0) checks.delete(ctx.client.id)
    }
  })
}

/**
 * @param {string} filePath
 * @param {{ aborted: boolean }} signal
 * @param {(bytes: number, total: number) => void} report
 * @returns {Promise<FileCheckResult>}
 */
async function runCheck(filePath, signal, report) {
  const stat = fs.statSync(filePath)
  let done = 0
  let lastReport = 0
  const onProgress = (/** @type {number} */ n) => {
    done += n
    const now = Date.now()
    if (now - lastReport >= PROGRESS_INTERVAL_MS) {
      lastReport = now
      report(done, stat.size)
    }
  }
  const { contentHash, sha256, size } = await hashFileWithSha256(filePath, { onProgress, signal })
  report(size, size)
  const { verdict, matches } = await fileCheckVerdict({
    contentHash,
    fileName: path.basename(filePath),
    records: everyRowNewestFirst(),
    summarisedNow: RECEIPT_KINDS.some(hasUnreportedSuppression),
  })
  return { verdict, sha256, size, modifiedAt: stat.mtimeMs, matches }
}
