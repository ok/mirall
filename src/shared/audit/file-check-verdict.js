// Which Activity Log rows a local file matches, and what that says about it. Pure, so the decision
// is driven under plain Node; the worker hashes the file and walks the log.
//
// Only a transfer row that proved its bytes is a receipt: `serve.completed` names the content hash
// as its target, and a completed download carries it in its subject. A row without a hash (written
// before downloads recorded one) takes no part at all, so it can never turn a check into DIFFERENT.
import { FILE_CHECK_VERDICT } from '../contract/audit-kinds.js'

const RECEIPT_KINDS = new Set(['serve.completed', 'transfer.completed'])

// Enough rows to show where a file went without turning the dialog into a second log.
export const MAX_CHECK_MATCHES = 20

/** @param {{ kind: string, target?: { id?: string | null } | null, subject?: Record<string, unknown> | null }} rec @returns {string | null} */
export function receiptHash(rec) {
  if (!RECEIPT_KINDS.has(rec.kind)) return null
  const hash = rec.kind === 'serve.completed' ? rec.target?.id : rec.subject?.contentHash
  return typeof hash === 'string' && hash ? hash : null
}

/**
 * @template {{ kind: string, target?: { id?: string | null, name?: string | null } | null, subject?: Record<string, unknown> | null }} R
 * @param {{ contentHash: string, fileName: string, records: Iterable<R> | AsyncIterable<R> }} input records newest first
 * @returns {Promise<{ verdict: import('../contract/audit-kinds.js').FileCheckVerdict, matches: R[] }>}
 */
export async function fileCheckVerdict({ contentHash, fileName, records }) {
  const same = []
  const sameName = []
  for await (const rec of records) {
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
  if (sameName.length) return { verdict: FILE_CHECK_VERDICT.DIFFERENT, matches: sameName.slice(0, MAX_CHECK_MATCHES) }
  return { verdict: FILE_CHECK_VERDICT.NOT_FOUND, matches: [] }
}
