import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { freshPeer } from '../helpers/store.js'
import { createFakeIpc } from '../helpers/fake-ipc.js'
import { registerFileCheck } from '../../src/worker/ipc/file-check.js'
import { record, flushAudit } from '../../src/shared/audit/audit-log.js'
import { peerActor, selfActor, spaceRef, targetRef } from '../../src/shared/audit/audit-record.js'
import { TARGET_KIND, FILE_CHECK_VERDICT } from '../../src/shared/contract/audit-kinds.js'
import { hashFileWithSha256, overlayHashFile } from '../../src/shared/transfer/overlay/overlay-hash.js'
import { CODES } from '../../src/shared/contract/errors.js'

// SHA-256("abc"), the FIPS 180-2 test vector: what `shasum -a 256` prints for a file holding it.
const ABC_SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
const PEER = 'p'.repeat(64)

const failure = (p) => p.then(() => null, (e) => e)

function write(ctx, name, bytes) {
  const file = path.join(ctx.tmpDir('check'), name)
  fs.writeFileSync(file, bytes)
  return file
}

async function setup(t) {
  const ctx = await freshPeer(t)
  const fake = createFakeIpc()
  registerFileCheck(fake.ipc)
  return { ctx, fake }
}

test('one read gives the overlay content hash and a standard SHA-256', async (t) => {
  const { ctx } = await setup(t)
  const file = write(ctx, 'abc.txt', 'abc')
  const both = await hashFileWithSha256(file)
  t.is(both.sha256, ABC_SHA256, 'the fingerprint any SHA-256 tool reproduces')
  t.is(both.contentHash, await overlayHashFile(file), 'the hash the transfer rows carry')
  t.is(both.size, 3)
})

test('a file someone downloaded from us is IDENTICAL to the served row, under any name', async (t) => {
  const { ctx, fake } = await setup(t)
  const file = write(ctx, 'renamed.txt', 'abc')
  const { contentHash } = await hashFileWithSha256(file)
  record('serve.completed', {
    actor: peerActor(PEER, 'Lena Vogt'),
    space: spaceRef('s'.repeat(64), 'Project Atlas'),
    target: targetRef(TARGET_KIND.FILE, contentHash, 'report.txt'),
    subject: { bytes: 3 },
  })
  await flushAudit()

  const result = await fake.call('audit:check-file', { checkId: 'fc-1', filePath: file })
  t.is(result.verdict, FILE_CHECK_VERDICT.IDENTICAL)
  t.is(result.sha256, ABC_SHA256)
  t.is(result.matches.length, 1)
  t.is(result.matches[0].actor.name, 'Lena Vogt', 'the matching row comes back whole, ready to render')
  t.ok(fake.emitted('event:file-check-progress').every((f) => f.to && f.payload.checkId === 'fc-1'), 'progress goes to the caller only')
})

test('a changed copy of a downloaded file is DIFFERENT; an unknown file is NOT_FOUND', async (t) => {
  const { ctx, fake } = await setup(t)
  record('transfer.completed', {
    actor: selfActor(),
    space: spaceRef('s'.repeat(64), 'Project Atlas'),
    target: targetRef(TARGET_KIND.FILE, '/report.txt', 'report.txt'),
    subject: { bytes: 3, contentHash: 'c'.repeat(64) },
  })
  await flushAudit()

  const changed = await fake.call('audit:check-file', { checkId: 'fc-1', filePath: write(ctx, 'report.txt', 'abd') })
  t.is(changed.verdict, FILE_CHECK_VERDICT.DIFFERENT)
  t.is(changed.matches[0].target.name, 'report.txt')

  const unknown = await fake.call('audit:check-file', { checkId: 'fc-2', filePath: write(ctx, 'other.txt', 'abc') })
  t.is(unknown.verdict, FILE_CHECK_VERDICT.NOT_FOUND)
  t.is(unknown.matches.length, 0)
})

test('a check is cancelled by its id while it hashes', async (t) => {
  const { ctx, fake } = await setup(t)
  const file = write(ctx, 'big.bin', Buffer.alloc(8 * 1024 * 1024, 1))
  let cancel = null
  const off = fake.onEmit((frame) => {
    if (frame.type === 'event:file-check-progress' && !cancel) cancel = fake.call('audit:cancel-check', { checkId: 'fc-1' })
  })
  const err = await failure(fake.call('audit:check-file', { checkId: 'fc-1', filePath: file }))
  off()
  t.is(err?.code, CODES.ECANCELLED, 'the hash stops instead of reading the rest of the file')
  t.alike(await cancel, { ok: true })
})
