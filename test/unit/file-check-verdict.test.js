import test from 'brittle'
import { fileCheckVerdict, receiptHash, MAX_CHECK_MATCHES } from '../../src/shared/audit/file-check-verdict.js'
import { FILE_CHECK_VERDICT } from '../../src/shared/contract/audit-kinds.js'

const H = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)

const served = (hash, name = 'report.pdf') => ({ kind: 'serve.completed', target: { id: hash, name }, subject: {} })
const downloaded = (hash, name = 'report.pdf') => ({ kind: 'transfer.completed', target: { id: '/' + name, name }, subject: { contentHash: hash } })

test('a served file and a completed download are receipts; nothing else is', (t) => {
  t.is(receiptHash(served(H)), H, 'serve.completed names the hash as its target')
  t.is(receiptHash(downloaded(H)), H, 'a completed download carries it in its subject')
  t.is(receiptHash({ kind: 'transfer.failed', target: { id: H }, subject: { contentHash: H } }), null)
  t.is(receiptHash({ kind: 'file.shared', target: { id: H, name: 'report.pdf' }, subject: {} }), null)
})

test('the hash decides IDENTICAL, under any name', async (t) => {
  const r = await fileCheckVerdict({ contentHash: H, fileName: 'renamed.pdf', records: [downloaded(OTHER), served(H, 'report.pdf')] })
  t.is(r.verdict, FILE_CHECK_VERDICT.IDENTICAL)
  t.is(r.matches.length, 1, 'only the row with this hash')
  t.is(r.matches[0].kind, 'serve.completed')
})

test('a same-named receipt with another hash is DIFFERENT', async (t) => {
  const r = await fileCheckVerdict({ contentHash: H, fileName: 'report.pdf', records: [downloaded(OTHER)] })
  t.is(r.verdict, FILE_CHECK_VERDICT.DIFFERENT)
  t.is(r.matches.length, 1)
})

test('a hash match outranks a same-named mismatch', async (t) => {
  const r = await fileCheckVerdict({ contentHash: H, fileName: 'report.pdf', records: [downloaded(OTHER), downloaded(H)] })
  t.is(r.verdict, FILE_CHECK_VERDICT.IDENTICAL)
  t.alike(r.matches.map((m) => m.subject.contentHash), [H])
})

test('a download row without a hash takes no part, so it can never make a check DIFFERENT', async (t) => {
  const old = { kind: 'transfer.completed', target: { id: '/report.pdf', name: 'report.pdf' }, subject: { contentHash: null } }
  const r = await fileCheckVerdict({ contentHash: H, fileName: 'report.pdf', records: [old] })
  t.is(r.verdict, FILE_CHECK_VERDICT.NOT_FOUND)
  t.is(r.matches.length, 0)
})

test('matches are capped and keep the newest-first order they arrive in', async (t) => {
  const rows = Array.from({ length: MAX_CHECK_MATCHES + 5 }, (_, i) => ({ ...served(H), seq: 100 - i }))
  async function* stream() { yield* rows }
  const r = await fileCheckVerdict({ contentHash: H, fileName: 'x', records: stream() })
  t.is(r.matches.length, MAX_CHECK_MATCHES)
  t.is(r.matches[0].seq, 100)
})

const summarised = (kind, count = 40) => ({ kind: 'audit.suppressed', subject: { kind, count, windowMs: 60000 } })

test('REGRESSION (FIX-805: a file from a summarised burst read as changed): with receipts left out of the log, no hash match is UNCONFIRMED, never DIFFERENT', async (t) => {
  for (const kind of ['transfer.completed', 'serve.completed']) {
    const r = await fileCheckVerdict({ contentHash: H, fileName: 'report.pdf', records: [summarised(kind), downloaded(OTHER)] })
    t.is(r.verdict, FILE_CHECK_VERDICT.UNCONFIRMED, kind + ' rows were summarised')
    t.alike(r.matches.map((m) => m.subject.contentHash), [OTHER], 'the same-named rows are still shown')
  }
  const bare = await fileCheckVerdict({ contentHash: H, fileName: 'report.pdf', records: [summarised('transfer.completed')] })
  t.is(bare.verdict, FILE_CHECK_VERDICT.UNCONFIRMED, 'nor is it NOT_FOUND: its row may be one of those left out')
  t.alike(bare.matches, [])
})

test('a summary of another kind of row leaves the verdict alone, and a hash match still decides', async (t) => {
  const other = await fileCheckVerdict({ contentHash: H, fileName: 'report.pdf', records: [summarised('peer.connected'), downloaded(OTHER)] })
  t.is(other.verdict, FILE_CHECK_VERDICT.DIFFERENT)
  const none = await fileCheckVerdict({ contentHash: H, fileName: 'report.pdf', records: [summarised('peer.connected')] })
  t.is(none.verdict, FILE_CHECK_VERDICT.NOT_FOUND)
  const hit = await fileCheckVerdict({ contentHash: H, fileName: 'report.pdf', records: [summarised('transfer.completed'), downloaded(H)] })
  t.is(hit.verdict, FILE_CHECK_VERDICT.IDENTICAL)
})

test('receipts refused in the minute still open count as left out, before their summary row is written', async (t) => {
  const r = await fileCheckVerdict({ contentHash: H, fileName: 'report.pdf', records: [downloaded(OTHER)], summarisedNow: true })
  t.is(r.verdict, FILE_CHECK_VERDICT.UNCONFIRMED)
})
