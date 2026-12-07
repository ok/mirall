import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { freshPeer } from '../helpers/store.js'
import { createSpace } from '../../src/shared/spaces/space-lifecycle.js'
import { getOverlay } from '../../src/shared/transfer/overlay/overlay-instance.js'
import { createOverlayDownloadEngine } from '../../src/shared/transfer/overlay/overlay-download.js'
import { downloadChannel } from '../../src/shared/transfer/overlay/share-downloads.js'
import { flushAudit } from '../../src/shared/audit/audit-log.js'
import { queryAudit } from '../../src/shared/audit/audit-query.js'
import { scaled } from '../helpers/bare-timing.js'
import { getPendingFor } from '../../src/shared/transfer/pending-transfers.js'

// The audit row for a download is written by the ENGINE, so these drive the engine over the REAL
// channel, for both kinds. A hand-written channel double would prove nothing here.

const OWNER = 'p'.repeat(64)

async function rows(kind) {
  await flushAudit()
  const { entries } = await queryAudit({ limit: 100 })
  return kind ? entries.filter((e) => e.kind === kind) : entries
}

// start() hands the fetch to a background task, so the terminal row lands after it resolves.
async function settle(kind, { tries = 60 } = {}) {
  for (let i = 0; i < tries; i++) {
    const found = await rows(kind)
    if (found.length) return found
    await new Promise((r) => setTimeout(r, 25))
  }
  return await rows(kind)
}

const quiet = () => new Promise((r) => setTimeout(r, scaled(150)))

function folderJob(ctx, spaceId, over = {}) {
  return {
    spaceId,
    pendingKey: '/Brand Assets/logo.svg',
    path: '/Brand Assets/logo.svg',
    relPath: 'logo.svg',
    shareId: 'sh1',
    folderName: 'Brand Assets',
    catalogKey: 'cat-hex',
    transferId: spaceId + '|sh1|logo.svg',
    contentHash: 'h'.repeat(64),
    size: 4096,
    ownerKey: OWNER,
    verifyKey: 'sh1|logo.svg',
    finalPath: path.join(ctx.tmpDir('dl'), 'logo.svg'),
    ...over,
  }
}

async function setup(t, over = {}) {
  const ctx = await freshPeer(t)
  const space = await createSpace('Design Team')
  const engine = createOverlayDownloadEngine({ ...downloadChannel, isOwnerOnline: () => true })
  return { ctx, space, engine, job: folderJob(ctx, space.spaceId, over) }
}

function throwsWith(code, message) {
  return async () => {
    const err = new Error(message)
    err.code = code
    throw err
  }
}

// REGRESSION (FIX-D11-1: a folder-share download produced no audit row at all. `record(` appeared
// zero times in the folder download wrapper while the loose channel recorded from its own
// emitComplete, so "You downloaded X" existed for a space-root file and for nothing inside a folder.)
test('REGRESSION (FIX-D11-1): a completed folder-share download records transfer.completed', async (t) => {
  const { engine, job } = await setup(t)
  fs.writeFileSync(job.finalPath, 'bytes')
  getOverlay().fetchFile = async () => ({ destPath: job.finalPath, local: false, size: 5 })

  await engine.start(job)
  const found = await settle('transfer.completed')

  t.is(found.length, 1, 'exactly one row, at the terminal outcome')
  if (!found.length) return
  t.is(found[0].target.name, 'logo.svg', 'the file is named in the row — nothing is joined at render')
  t.is(found[0].subject.folder, 'Brand Assets', 'and the folder it came out of')
  t.is(found[0].subject.bytes, 4096)
  t.is(found[0].subject.shareId, 'sh1')
  t.is(found[0].outcome, 'ok')
  t.is(found[0].actor.type, 'self')
  t.is(found[0].space.name, 'Design Team', 'the space name is snapshotted, not joined')
  t.is(found[0].subject.contentHash, 'h'.repeat(64), 'the receipt Check a File matches a local copy against')
})

// The recorder and the job builders disagreed on the field's spelling, so the holder was
// null on every transfer row ever written, loose ones included.
test('REGRESSION (FIX-D11-1b): the row attributes the holder it fetched from', async (t) => {
  const { engine, job } = await setup(t)
  fs.writeFileSync(job.finalPath, 'bytes')
  getOverlay().fetchFile = async () => ({ destPath: job.finalPath, local: false, size: 5 })

  await engine.start(job)
  const [row] = await settle('transfer.completed')
  if (!row) return t.fail('no transfer.completed row to attribute')
  t.is(row.subject.ownerKey, OWNER, 'the audit row carries the owner the job names')
})

// REGRESSION (FIX-D11-2: a holder serving bytes that fail their advertised hash was logged to the
// console and dropped. security.integrity_failure exists for exactly this and had no folder-side
// producer.)
test('REGRESSION (FIX-D11-2): a hash mismatch records security.integrity_failure, not transfer.failed', async (t) => {
  const { engine, job } = await setup(t)
  getOverlay().fetchFile = throwsWith('EHASHMISMATCH', 'hash mismatch')

  await engine.start(job)
  const found = await settle('security.integrity_failure')

  t.is(found.length, 1, 'promoted out of the generic failure kind')
  if (!found.length) return
  t.is(found[0].category, 'security', "so the viewer's security filter surfaces it")
  t.is(found[0].code, 'TRANSFER_CHECKSUM')
  t.is(found[0].outcome, 'error')
  t.is(found[0].subject.folder, 'Brand Assets')
  t.is((await rows('transfer.failed')).length, 0, 'and NOT also counted as a network failure')
})

// REGRESSION (FIX-D11-3: the folder channel only ever emitted an EVENT, and only for three codes.
// A folder download failing for any other reason left no trace anywhere.)
test('REGRESSION (FIX-D11-3): a terminal failure records transfer.failed carrying its code', async (t) => {
  const { engine, job } = await setup(t)
  getOverlay().fetchFile = throwsWith('ENOSPC', 'no space left on device')

  await engine.start(job)
  const found = await settle('transfer.failed')

  t.is(found.length, 1)
  if (!found.length) return
  t.is(found[0].code, 'TRANSFER_DISK_FULL')
  t.is(found[0].outcome, 'error')
  t.is(found[0].target.name, 'logo.svg')
  t.is(found[0].subject.contentHash, null, 'a download that proved no bytes is no receipt')
})

test('a paused download records nothing — a pause is not an outcome', async (t) => {
  const { engine, job } = await setup(t)
  let rejectFetch = null
  getOverlay().fetchFile = () => new Promise((_, reject) => { rejectFetch = reject })
  getOverlay().cancelFetch = () => {
    const err = new Error('cancelled')
    err.code = 'ECANCELLED'
    rejectFetch?.(err)
    return true
  }

  await engine.start(job)
  await quiet()
  await engine.pause(job.transferId)
  await quiet()

  t.is((await rows('transfer.completed')).length, 0)
  t.is((await rows('transfer.failed')).length, 0, 'a resumable row must not read as a failure in the log')
  t.is((await rows('security.integrity_failure')).length, 0)
})

test('a completed download records how long it took', async (t) => {
  const { engine, job } = await setup(t)
  fs.writeFileSync(job.finalPath, 'bytes')
  getOverlay().fetchFile = async (_hash, opts) => {
    await new Promise((r) => setTimeout(r, 40))
    opts.onProgress(2048)
    await new Promise((r) => setTimeout(r, 40))
    opts.onProgress(4096)
    return { destPath: job.finalPath, local: false, size: 4096 }
  }

  await engine.start(job)
  const [row] = await settle('transfer.completed')
  if (!row) return t.fail('no transfer.completed row')
  t.ok(row.timing, 'the row carries its timing')
  t.is(row.timing.bytes, 4096)
  t.ok(row.timing.activeMs > 0)
  t.ok(row.timing.endedAt >= row.timing.startedAt)
  t.is(row.timing.pauses, 0)
  t.is(row.timing.curve, null, 'a transfer under a minute keeps no curve')
})

test('a paused download keeps its timing on the pending row for the resume', async (t) => {
  const { engine, job } = await setup(t)
  let rejectFetch = null
  getOverlay().fetchFile = (_hash, opts) => new Promise((_, reject) => {
    rejectFetch = reject
    setTimeout(() => opts.onProgress(1024), 30)
  })
  getOverlay().cancelFetch = () => {
    const err = new Error('cancelled')
    err.code = 'ECANCELLED'
    rejectFetch?.(err)
    return true
  }

  await engine.start(job)
  await quiet()
  await engine.pause(job.transferId)
  await quiet()

  const pending = await getPendingFor(job.spaceId, job.pendingKey)
  t.ok(pending?.timing, 'the timing is saved with the bytes')
  t.is(pending?.timing?.bytes, 1024)
  t.is((await rows('transfer.completed')).length, 0)
})

// The recorder lives in the engine, not the channel. A second copy shows up here as two rows.
test('a loose download records exactly one row, naming the loose share', async (t) => {
  const ctx = await freshPeer(t)
  const space = await createSpace('Design Team')
  const engine = createOverlayDownloadEngine({ ...downloadChannel, isOwnerOnline: () => true })
  const finalPath = path.join(ctx.tmpDir('dl'), 'notes.txt')
  const job = {
    spaceId: space.spaceId, pendingKey: '/notes.txt', path: '/notes.txt', relPath: 'notes.txt',
    shareId: '__loose__', transferId: space.spaceId + '|__loose__|notes.txt',
    contentHash: 'h'.repeat(64), size: 12, ownerKey: OWNER, verifyKey: '__loose__|notes.txt',
    finalPath,
  }
  fs.writeFileSync(finalPath, 'x')
  getOverlay().fetchFile = async () => ({ destPath: finalPath, local: false, size: 1 })

  await engine.start(job)
  const found = await settle('transfer.completed')

  t.is(found.length, 1, 'one recorder, one row')
  if (!found.length) return
  t.is(found[0].subject.folder, null, 'a loose file has no folder — the meta line must not invent one')
  t.is(found[0].subject.ownerKey, OWNER)
  t.is(found[0].subject.shareId, '__loose__', 'the loose share, as the peer-records audit names it')
})

// REGRESSION (FIX-D11-6: the guard that was missing. audit-coverage.test.js asserts every KIND has
// a call site somewhere in the data layer, which one channel satisfied for both — so a channel that
// records nothing was invisible to every suite. Recording belongs to the engine; this pins that a
// channel cannot opt out of it, which is what makes the whole class of bug unrepresentable.)
test('REGRESSION (FIX-D11-6): a channel that knows nothing about auditing still produces a row', async (t) => {
  const ctx = await freshPeer(t)
  const space = await createSpace('Design Team')
  const finalPath = path.join(ctx.tmpDir('dl'), 'third.bin')
  const bare = {
    diagLabelFor: () => 'third channel',
    isOwnerOnline: () => true,
    ownsPendingRow: (row) => row.thirdChannel === true,
    pendingExtra: () => ({ thirdChannel: true }),
    emitProgress: () => {},
    emitError: () => {},
    emitComplete: () => {},
    emitCancelled: () => {},
    emitUpdated: () => {},
    transferIdForRow: (spaceId, row) => spaceId + '|third|' + row.relPath,
    resolvePendingRow: async () => ({ removed: false, seq: undefined, job: null }),
  }
  const engine = createOverlayDownloadEngine(bare)
  const job = {
    spaceId: space.spaceId, pendingKey: '/third.bin', path: '/third.bin', relPath: 'third.bin',
    shareId: 'third', folderName: 'Third', transferId: space.spaceId + '|third|third.bin',
    contentHash: 'h'.repeat(64), size: 3, ownerKey: OWNER, verifyKey: 'third|third.bin',
    finalPath,
  }
  fs.writeFileSync(finalPath, 'abc')
  getOverlay().fetchFile = async () => ({ destPath: finalPath, local: false, size: 3 })

  await engine.start(job)
  const found = await settle('transfer.completed')
  t.is(found.length, 1, 'the engine records; the channel is not asked to')
})
