// Which Activity Log rows a local file matches, and what that says about it. Pure, so the decision
// is driven under plain Node; the worker hashes the file and walks the log.
//
// Only a transfer row that proved its bytes is a receipt: `serve.completed` names the content hash
// as its target, and a completed download carries it in its subject. A row without a hash (written
// before downloads recorded one) takes no part at all, so it can never turn a check into DIFFERENT.
//
// The log admits a bounded number of rows of one kind a minute and writes one `audit.suppressed`
// row counting the rest. Where such a row counts receipts, a file with no hash match may be one of
// the transfers left out: the check then says UNCONFIRMED, never DIFFERENT or NOT_FOUND.
import { FILE_CHECK_VERDICT } from '../contract/audit-kinds.js'

export const RECEIPT_KINDS = Object.freeze(['serve.completed', 'transfer.completed'])
const RECEIPTS = new Set(RECEIPT_KINDS)

/** @param {{ kind: string, subject?: Record<string, unknown> | null }} rec */
const summarisesReceipts = (rec) => rec.kind === 'audit.suppressed' && typeof rec.subject?.kind === 'string' && RECEIPTS.has(rec.subject.kind)

// Enough rows to show where a file went without turning the dialog into a second log.
export const MAX_CHECK_MATCHES = 20

/** @param {{ kind: string, target?: { id?: string | null } | null, subject?: Record<string, unknown> | null }} rec @returns {string | null} */
export function receiptHash(rec) {
  if (!RECEIPTS.has(rec.kind)) return null
  const hash = rec.kind === 'serve.completed' ? rec.target?.id : rec.subject?.contentHash
  return typeof hash === 'string' && hash ? hash : null
}

/**
 * @template {{ kind: string, target?: { id?: string | null, name?: string | null } | null, subject?: Record<string, unknown> | null }} R
 * @param {{ contentHash: string, fileName: string, records: Iterable<R> | AsyncIterable<R>, summarisedNow?: boolean }} input
 *   records newest first; `summarisedNow` says receipts are being left out whose count is not written yet
 * @returns {Promise<{ verdict: import('../contract/audit-kinds.js').FileCheckVerdict, matches: R[] }>}
 */
export async function fileCheckVerdict({ contentHash, fileName, records, summarisedNow = false }) {
  const same = []
  const sameName = []
  let summarised = summarisedNow
  for await (const rec of records) {
    if (summarisesReceipts(rec)) summarised = true
    const hash = receiptHash(rec)
    if (!hash) continue
    if (hash === contentHash) {
      same.push(rec)
      if (same.length >= MAX_CHECK_MATCHES) break
    } else if (sameName.length < MAX_CHECK_MATCHES && rec.target?.name === fileName) {
      sameName.push(rec)
    }
  }
  if (same.length) return { verdict: FILE_CHECK_VERDICT.IDENTICAL, matches: same.slice(0, MAX_CHECK_MATCHES) }
  if (summarised) return { verdict: FILE_CHECK_VERDICT.UNCONFIRMED, matches: sameName.slice(0, MAX_CHECK_MATCHES) }
  if (sameName.length) return { verdict: FILE_CHECK_VERDICT.DIFFERENT, matches: sameName.slice(0, MAX_CHECK_MATCHES) }
  return { verdict: FILE_CHECK_VERDICT.NOT_FOUND, matches: [] }
}
