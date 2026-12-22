import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { setupOwnedShare } from '../helpers/owned.js'
import { stopOwnedFolder } from '../../src/shared/folders/owned-folders.js'
import { runPublishPass } from '../../src/shared/folders/owned-pass.js'
import { getOverlay } from '../../src/shared/transfer/overlay/overlay-instance.js'
import { initDownloads, getOwnedSourcePath, markOwnedSource, clearOwnedSource } from '../../src/shared/transfer/files.js'
import { initPendingTransfers } from '../../src/shared/transfer/pending-transfers.js'
import { looseShareFile, looseCancelPublish, looseSourceFor, looseSources, handleLooseFsEvent, looseUnshareFile } from '../../src/shared/transfer/overlay/loose-publish.js'
import { sweepOwnedPresence, rehydrateOwnedContent } from '../../src/shared/transfer/overlay/overlay-maintenance.js'
import { LOOSE_SHARE_ID } from '../../src/shared/transfer/transfer-id.js'
import { listFiles } from '../../src/shared/transfer/file-listing.js'
import { initLooseIpc } from '../helpers/overlay-ipc.js'
import { getPublishScheduler } from '../../src/shared/folders/publish-service.js'
import { publishSlotKey } from '../../src/shared/folders/publish-scheduler.js'
import { CODES } from '../../src/shared/contract/errors.js'
import { setAuditConfig, flushAudit } from '../../src/shared/audit/audit-log.js'
import { queryAudit } from '../../src/shared/audit/audit-query.js'
import { registerFiles } from '../../src/worker/ipc/files.js'
import { createFolderChooser } from '../../src/worker/download-folder-push.js'
import { getOwnEntry, advertise } from '../../src/shared/shares/own-catalog.js'
import { setRuntimeConfig, getRuntimeConfig } from '../../src/shared/core/runtime-config.js'
import { scaled } from '../helpers/bare-timing.js'
import { until as pollUntil } from '../helpers/bare-poll.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = (pred, ms = 10000) => pollUntil(pred, ms, { interval: 10 })

// prepareForServe is the single choke point for the streaming read every publish performs — loose
// or folder — so counting it counts real work on the shared lane.
function slowHash(t, ms, { only = null } = {}) {
  const overlay = getOverlay()
  const orig = overlay.prepareForServe.bind(overlay)
  const calls = []
  let live = 0
  let peak = 0
  overlay.prepareForServe = async (diskPath, opts) => {
    const name = path.basename(diskPath)
    calls.push(name)
    live += 1
    peak = Math.max(peak, live)
    try { if (!only || only.includes(name)) await sleep(ms); return await orig(diskPath, opts) } finally { live -= 1 }
  }
  t.teardown(() => { overlay.prepareForServe = orig })
  return { calls, peak: () => peak }
}

// A folder share and loose files in the SAME space, so both producers feed one lane.
async function setup(t, { concurrency = 2 } = {}) {
  const ctx = await setupOwnedShare(t)
  const cfg = getRuntimeConfig()
  setRuntimeConfig({ ...cfg, publishConcurrency: concurrency })
  await initDownloads()
  await initPendingTransfers()
  looseSources.clear()
  initLooseIpc(ctx.fake.ipc)
  t.teardown(() => { stopOwnedFolder(ctx.spaceId, ctx.share.id); setRuntimeConfig(cfg) })
  return ctx
}

// Adds are admitted one at a time under the space lock, so two busy slots say nothing about the
// later ones: wait for the last name to be admitted before reading what a waiting add looks like.
const admitted = (ctx, name) => getPublishScheduler().isPending(ctx.spaceId, LOOSE_SHARE_ID, name)

const fill = (dir, names) => { for (const n of names) fs.writeFileSync(path.join(dir, n), 'x'.repeat(4096)) }
function writeSource(ctx, name, contents) {
  const abs = path.join(ctx.tmpDir('src'), name)
  fs.writeFileSync(abs, contents)
  return abs
}

// The point of the shared lane: a file the user drops in is INTERACTIVE and takes the express
// lane, while the folder backfill's BULK items hold every bulk slot. Before, the two were
// uncoordinated CPU consumers with no priority between them.
test('a loose drop starts at once while a folder backfill holds every bulk slot', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t, { concurrency: 1 })
  const seeds = ['s1.bin', 's2.bin', 's3.bin', 's4.bin']
  fill(ctx.mountPath, seeds)
  const probe = slowHash(t, 600, { only: seeds })

  const backfill = runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [])
  await sleep(150)
  const abs = writeSource(ctx, 'drop.txt', 'dropped in')
  const t0 = Date.now()
  await looseShareFile(ctx.spaceId, abs, 'drop.txt')
  const took = Date.now() - t0
  t.ok(took < 500, 'published on the express lane, not after the backfill (' + took + 'ms)')
  t.ok(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'drop.txt'), 'and it is advertised')
  t.is(probe.calls.indexOf('drop.txt'), 1, 'the second read to start, right behind the file already in flight')
  await backfill
})

// withSpaceLock used to hold the whole hash, so three adds in one space ran one after another.
test('three files:add in one space no longer serialize behind each other\'s hash', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t, { concurrency: 2 })
  const probe = slowHash(t, 500)
  const names = ['a.txt', 'b.txt', 'c.txt']
  const files = names.map((n) => writeSource(ctx, n, n))
  const t0 = Date.now()
  await Promise.all(files.map((abs, i) => looseShareFile(ctx.spaceId, abs, names[i])))
  const took = Date.now() - t0
  t.ok(probe.peak() >= 2, 'at least two hashes overlapped — peak ' + probe.peak())
  t.ok(took < 1200, 'three 500 ms hashes finished well inside 1500 ms (' + took + 'ms)')
  for (const n of names) t.ok(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, n), n + ' advertised')
})

// A cancel of an item that never started runs no executor: the admission-time source link and
// tracking must still be dropped, or an unshared file keeps a dangling link forever.
test('cancelling a queued loose publish leaves no entry, no link and no tracking', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t, { concurrency: 1 })
  fill(ctx.mountPath, ['bulk.bin'])
  const probe = slowHash(t, 800, { only: ['bulk.bin', 'hold.txt'] })
  const backfill = runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [])   // the bulk slot
  t.ok(await until(() => probe.calls.includes('bulk.bin')), 'precondition: the bulk slot is held')
  const hold = writeSource(ctx, 'hold.txt', 'h'.repeat(4096))
  const holding = looseShareFile(ctx.spaceId, hold, 'hold.txt')                       // the express lane
  t.ok(await until(() => probe.calls.includes('hold.txt')), 'precondition: the express lane is held')
  const second = writeSource(ctx, 'second.txt', 'queued behind both')
  const queued = looseShareFile(ctx.spaceId, second, 'second.txt')
  await sleep(30)
  t.ok(looseSourceFor(second, ctx.spaceId), 'precondition: admitted and tracked while queued')

  await looseCancelPublish(ctx.spaceId, '/second.txt')
  const outcome = await queued
  t.is(outcome.outcome, 'cancelled')
  t.absent(probe.calls.includes('second.txt'), 'never read')
  t.absent(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'second.txt'), 'no entry')
  t.is(await getOwnedSourcePath(ctx.spaceId, '/second.txt'), null, 'no dangling source link')
  t.absent(looseSourceFor(second, ctx.spaceId), 'no tracking')
  await Promise.all([holding, backfill])
})

// A retire that is queued behind held slots is left to the queue: the sweep neither races it nor
// duplicates it, and the entry goes exactly once, when the slot frees.
test('the sweep leaves a path with a queued retire alone; the retire runs once the slot frees', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t, { concurrency: 1 })
  const abs = writeSource(ctx, 'gone.txt', 'bye')
  await looseShareFile(ctx.spaceId, abs, 'gone.txt')
  t.ok(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'gone.txt'), 'precondition: published')

  fill(ctx.mountPath, ['bulk.bin'])
  const probe = slowHash(t, 900, { only: ['bulk.bin', 'hold.txt'] })
  const backfill = runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [])
  t.ok(await until(() => probe.calls.includes('bulk.bin')), 'precondition: the bulk slot is held')
  const hold = writeSource(ctx, 'hold.txt', 'h'.repeat(4096))
  const holding = looseShareFile(ctx.spaceId, hold, 'hold.txt')
  t.ok(await until(() => probe.calls.includes('hold.txt')), 'precondition: the express lane is held')
  fs.unlinkSync(abs)
  const retire = handleLooseFsEvent({ spaceId: ctx.spaceId, absPath: abs, action: 'unlink' })
  await sleep(30)
  await sweepOwnedPresence()
  await sweepOwnedPresence()
  t.ok(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'gone.txt'), 'two sweeps did not act on a path whose retire is queued')

  await retire
  t.absent(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'gone.txt'), 'the queued retire removed it once it ran')
  t.is(await getOwnedSourcePath(ctx.spaceId, '/gone.txt'), null)
  await Promise.all([holding, backfill])
})

// Does this volume fold case (APFS default, NTFS)? Decides whether the case-rename scenario runs.
function caseFolds(dir) {
  const probe = path.join(dir, 'CaseProbe.tmp')
  fs.writeFileSync(probe, 'x')
  const folded = fs.existsSync(path.join(dir, 'caseprobe.tmp'))
  fs.unlinkSync(probe)
  return folded
}

// REGRESSION (FIX-LOOSE-QUEUED-CANCEL: cancelling an item that was still queued dropped the item
// but left the null-hash placeholder a boot resume had re-enqueued, so the first cancel click was
// a no-op and the row stayed "Adding".)
test('REGRESSION (FIX-LOOSE-QUEUED-CANCEL): cancelling a queued boot resume reverts its placeholder', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t, { concurrency: 1 })
  const abs = writeSource(ctx, 'big.bin', 'b'.repeat(4096))
  const st = fs.statSync(abs)
  await advertise(ctx.spaceId, LOOSE_SHARE_ID, 'big.bin', { size: st.size, mtime: st.mtimeMs, contentHash: null })
  await markOwnedSource(ctx.spaceId, '/big.bin', abs)

  fill(ctx.mountPath, ['bulk.bin'])
  const probe = slowHash(t, 900, { only: ['bulk.bin', 'hold.txt'] })
  const backfill = runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [])
  t.ok(await until(() => probe.calls.includes('bulk.bin')), 'precondition: the bulk slot is held')
  const hold = writeSource(ctx, 'hold.txt', 'h'.repeat(4096))
  const holding = looseShareFile(ctx.spaceId, hold, 'hold.txt')
  t.ok(await until(() => probe.calls.includes('hold.txt')), 'precondition: the express lane is held')

  const resume = rehydrateOwnedContent()
  t.ok(await until(() => getPublishScheduler().isPending(ctx.spaceId, LOOSE_SHARE_ID, 'big.bin')), 'precondition: the boot resume queued it')
  t.ok(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'big.bin'), 'precondition: the placeholder waits behind both lanes')
  await looseCancelPublish(ctx.spaceId, '/big.bin')
  t.absent(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'big.bin'), 'one cancel removes the placeholder')
  t.is(await getOwnedSourcePath(ctx.spaceId, '/big.bin'), null, 'and its link')
  t.absent(probe.calls.includes('big.bin'), 'it was never read')
  await Promise.all([holding, backfill, resume])
})

// REGRESSION (FIX-LOOSE-CANCEL-READD: a cancelled executor's cleanup deleted the source link a
// re-add of the same file had just written, the rerun resolved no path, and files:add returned
// ok with nothing shared.)
test('REGRESSION (FIX-LOOSE-CANCEL-READD): re-adding a file while its cancelled hash unwinds shares it', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t, { concurrency: 2 })
  const abs = writeSource(ctx, 'again.bin', 'a'.repeat(4096))
  const probe = slowHash(t, 700)
  const first = looseShareFile(ctx.spaceId, abs, 'again.bin')
  t.ok(await until(() => probe.calls.includes('again.bin')), 'precondition: the first hash is running')
  const cancel = looseCancelPublish(ctx.spaceId, '/again.bin')
  const second = looseShareFile(ctx.spaceId, abs, 'again.bin')
  const [, , outcome] = await Promise.all([first, cancel, second])
  t.is(outcome.result?.outcome, 'published', 'the re-add published')
  t.ok((await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'again.bin'))?.contentHash, 'entry carries a hash')
  t.is(await getOwnedSourcePath(ctx.spaceId, '/again.bin'), abs, 'the re-add kept its link')
  t.is(looseSourceFor(abs, ctx.spaceId), 'again.bin', 'and its tracking')
})

// REGRESSION (FIX-LOOSE-UNSHARE-RACE: the unshare cancelled before taking the lock, so an add
// admitted under the lock ran concurrently with the tombstone: an entry with its link deleted.)
test('REGRESSION (FIX-LOOSE-UNSHARE-RACE): an add racing an unshare leaves a consistent state', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t, { concurrency: 2 })
  slowHash(t, 200)
  for (let i = 0; i < 4; i++) {
    const abs = writeSource(ctx, 'race' + i + '.txt', 'r'.repeat(2048))
    const results = await Promise.allSettled([looseShareFile(ctx.spaceId, abs, 'race' + i + '.txt'), looseUnshareFile(ctx.spaceId, '/race' + i + '.txt')])
    for (const r of results) if (r.status === 'rejected') t.fail('unexpected rejection: ' + r.reason?.message)
    const entry = await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'race' + i + '.txt')
    const link = await getOwnedSourcePath(ctx.spaceId, '/race' + i + '.txt')
    if (entry) t.is(link, abs, 'round ' + i + ': a surviving entry keeps its link')
    else t.is(link, null, 'round ' + i + ': a gone entry leaves no link')
    t.is(!!looseSourceFor(abs, ctx.spaceId), !!entry, 'round ' + i + ': tracking agrees with the entry')
  }
})

// REGRESSION (FIX-LOOSE-CASE-RENAME: an exact-name presence check retired a loose share whose
// source was only renamed by case; a loose file's identity is its recorded path, which the
// volume still resolves.)
test('REGRESSION (FIX-LOOSE-CASE-RENAME): a case-only rename keeps a loose share', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t, { concurrency: 2 })
  const dir = ctx.tmpDir('src')
  if (!caseFolds(dir)) { t.comment('case-sensitive volume — scenario not applicable'); t.pass(); return }
  const abs = path.join(dir, 'Report.PDF')
  fs.writeFileSync(abs, 'r'.repeat(2048))
  slowHash(t, 10)
  await looseShareFile(ctx.spaceId, abs, 'Report.PDF')
  fs.renameSync(abs, path.join(dir, 'report.pdf'))
  await handleLooseFsEvent({ spaceId: ctx.spaceId, absPath: abs, action: 'unlink' })
  await sweepOwnedPresence()
  await sweepOwnedPresence()
  t.ok(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'Report.PDF'), 'still shared: the recorded path still opens')
})

// REGRESSION (FIX-LOOSE-UNSHARE-TAIL: the wait for a cancelled hash was a silent 5 s deadline;
// past it the unshare tombstoned while the executor was still running, and its later revert
// resurrected the entry. The unshare now waits for the executor's exit event.)
test('REGRESSION (FIX-LOOSE-UNSHARE-TAIL): an unshare during a slow hash waits for the executor', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t, { concurrency: 2 })
  const abs = writeSource(ctx, 'slow.bin', 's'.repeat(4096))
  slowHash(t, 10)
  await looseShareFile(ctx.spaceId, abs, 'slow.bin')
  fs.writeFileSync(abs, 's'.repeat(8192))
  const probe = slowHash(t, 1500)
  const republish = handleLooseFsEvent({ spaceId: ctx.spaceId, absPath: abs, action: 'change' })
  t.ok(await until(() => probe.calls.includes('slow.bin')), 'precondition: the re-hash is running')
  const t0 = Date.now()
  await looseUnshareFile(ctx.spaceId, '/slow.bin')
  t.ok(Date.now() - t0 >= 1000, 'the unshare waited for the executor to exit (' + (Date.now() - t0) + 'ms)')
  await republish
  await sleep(500)
  t.absent(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'slow.bin'), 'no resurrection by the cancelled publish\'s revert')
  t.is(await getOwnedSourcePath(ctx.spaceId, '/slow.bin'), null)
  t.absent(looseSourceFor(abs, ctx.spaceId))
})

// REGRESSION (FIX-LOOSE-STALL-SILENT: a loose add whose slot the supervisor reclaimed settled as an
// ordinary cancel, so files:add answered ok, the file vanished, and the user was told nothing.)
test('REGRESSION (FIX-LOOSE-STALL-SILENT): a stalled loose add fails with its code, without waiting for the executor', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t, { concurrency: 2 })
  const abs = writeSource(ctx, 'wedged.bin', 'w'.repeat(4096))
  const probe = slowHash(t, 1500, { only: ['wedged.bin'] })
  const adding = looseShareFile(ctx.spaceId, abs, 'wedged.bin')
  t.ok(await until(() => probe.calls.includes('wedged.bin')), 'precondition: the hash is running')

  const t0 = Date.now()
  t.is(getPublishScheduler().evict(publishSlotKey(ctx.spaceId, LOOSE_SHARE_ID, 'wedged.bin')), true)
  try {
    await adding
    t.fail('the add did not fail')
  } catch (err) {
    t.is(err.code, CODES.PUBLISH_STALLED, 'the add fails with the stalled code')
  }
  t.ok(Date.now() - t0 < 1000, 'at once, not when the executor returns (' + (Date.now() - t0) + 'ms)')

  // REGRESSION (FIX-LOOSE-STALL-LISTED: the file stayed listed as being added until the executor returned)
  t.ok(await until(async () => !(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'wedged.bin'))), 'no entry')
  t.ok(Date.now() - t0 < 1000, 'while the executor is still running (' + (Date.now() - t0) + 'ms)')
  t.ok(await until(async () => (await getOwnedSourcePath(ctx.spaceId, '/wedged.bin')) === null), 'no source link')
  t.absent(looseSourceFor(abs, ctx.spaceId), 'no tracking')
})

test('REGRESSION (FIX-LOOSE-STALL-SILENT): a stalled files:add is told to the user and kept in the Activity Log', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t, { concurrency: 2 })
  await setAuditConfig({ enabled: true, retentionDays: 90, maxEntries: 200000 })
  const quiet = { info() {}, warn() {}, debug() {}, error() {} }
  registerFiles(ctx.fake.ipc, { log: quiet, chooseFolder: createFolderChooser({ ipc: ctx.fake.ipc, publishRevealRoots: () => {} }) })
  const abs = writeSource(ctx, 'stuck.mov', 'm'.repeat(4096))
  const probe = slowHash(t, 1500, { only: ['stuck.mov'] })
  const adding = ctx.fake.call('files:add', { spaceId: ctx.spaceId, filePath: abs, fileName: 'stuck.mov', fileSize: 4096 })
  t.ok(await until(() => probe.calls.includes('stuck.mov')), 'precondition: the hash is running')
  getPublishScheduler().evict(publishSlotKey(ctx.spaceId, LOOSE_SHARE_ID, 'stuck.mov'))
  try {
    await adding
    t.fail('files:add answered ok')
  } catch (err) {
    t.is(err.code, CODES.PUBLISH_STALLED, 'files:add rejects, which the renderer shows as a toast')
  }
  await flushAudit()
  const { entries } = await queryAudit({})
  const row = entries.find((e) => e.kind === 'file.share_failed')
  t.ok(row, 'the failure is in the Activity Log')
  t.is(row?.target?.name, 'stuck.mov')
  t.is(row?.outcome, 'error')
  t.is(row?.code, CODES.PUBLISH_STALLED)
  t.absent(entries.some((e) => e.kind === 'file.shared'), 'and is not logged as shared')
})

// REGRESSION (FIX-LOOSE-LINK-HEAL: a watcher change no longer re-recorded the source link, so a
// link lost to an earlier fault left every later change publishing nothing.)
test('REGRESSION (FIX-LOOSE-LINK-HEAL): a watcher change re-records a lost source link', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t, { concurrency: 2 })
  const abs = writeSource(ctx, 'heal.txt', 'v1')
  slowHash(t, 10)
  await looseShareFile(ctx.spaceId, abs, 'heal.txt')
  await clearOwnedSource(ctx.spaceId, '/heal.txt')
  fs.writeFileSync(abs, 'v2 is longer')
  await handleLooseFsEvent({ spaceId: ctx.spaceId, absPath: abs, action: 'change' })
  t.is(await getOwnedSourcePath(ctx.spaceId, '/heal.txt'), abs, 'link healed from the event\'s path')
  const entry = await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'heal.txt')
  t.is(entry?.size, fs.statSync(abs).size, 'and the new version is advertised')
})

// REGRESSION (FIX-LOOSE-QUEUED-ROWS: files added together were invisible until their hash
// started, so a drop of several large files showed one row and silently queued the rest.)
test('REGRESSION (FIX-LOOSE-QUEUED-ROWS): adds waiting for a slot are listed as queued', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t, { concurrency: 1 })
  const names = ['a.txt', 'b.txt', 'c.txt', 'd.txt']
  const probe = slowHash(t, 800, { only: names })
  const files = names.map((n) => writeSource(ctx, n, n.repeat(1024)))
  const adds = Promise.all(files.map((abs, i) => looseShareFile(ctx.spaceId, abs, names[i])))
  t.ok(await until(() => probe.calls.length === 2), 'precondition: the bulk slot and the express lane are held')
  t.ok(await until(() => admitted(ctx, 'd.txt')), 'precondition: every add is admitted')

  const rows = (await listFiles(ctx.spaceId, [])).entries
  const row = (n) => rows.find((r) => r.path === '/' + n)
  t.alike(names.map((n) => row(n)?.status), ['publishing', 'publishing', 'queued', 'queued'], 'the waiting adds are listed, as queued')
  t.is(row('c.txt').size, 5 * 1024, 'a queued row carries the file size')
  t.is(row('c.txt').owner.publicKey, row('a.txt').owner.publicKey, 'and is our own')

  await adds
  const done = (await listFiles(ctx.spaceId, [])).entries
  t.alike(names.map((n) => done.find((r) => r.path === '/' + n)?.status), ['synced', 'synced', 'synced', 'synced'], 'all four end up shared')
})

// REGRESSION (FIX-LOOSE-QUEUED-MEMBERS: a queued add had no catalog entry until its hash started,
// so members of the space did not see it while it waited, and boot, which walks entries, never
// resumed one still queued at quit.) Entry plus link is the state boot's re-hash resumes from.
test('REGRESSION (FIX-LOOSE-QUEUED-MEMBERS): a queued add is advertised at admission, unhashed', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t, { concurrency: 1 })
  const names = ['a.txt', 'b.txt', 'c.txt']
  const probe = slowHash(t, 800, { only: names })
  const files = names.map((n) => writeSource(ctx, n, n.repeat(1024)))
  const adds = Promise.all(files.map((abs, i) => looseShareFile(ctx.spaceId, abs, names[i])))
  t.ok(await until(() => probe.calls.length === 2), 'precondition: the bulk slot and the express lane are held')
  t.ok(await until(() => admitted(ctx, 'c.txt')), 'precondition: every add is admitted')

  const entry = await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'c.txt')
  t.ok(entry, 'the waiting add is in the catalog members read')
  t.is(entry?.contentHash, null, 'unhashed, so members see it as preparing')
  t.is(entry?.size, 5 * 1024)
  t.is(await getOwnedSourcePath(ctx.spaceId, '/c.txt'), files[2], 'its source link is already durable')
  const row = (await listFiles(ctx.spaceId, [])).entries.find((r) => r.path === '/c.txt')
  t.is(row?.status, 'queued', 'the owner still reads it as queued, not adding')

  await adds
  t.ok((await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'c.txt'))?.contentHash, 'and it is hashed in its turn')
})

test('a queued add whose source is deleted before its turn leaves no entry and no link', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t, { concurrency: 1 })
  const names = ['a.txt', 'b.txt', 'gone.txt']
  const probe = slowHash(t, 800, { only: ['a.txt', 'b.txt'] })
  const files = names.map((n) => writeSource(ctx, n, n.repeat(1024)))
  const adds = Promise.all(files.map((abs, i) => looseShareFile(ctx.spaceId, abs, names[i])))
  t.ok(await until(() => probe.calls.length === 2), 'precondition: gone.txt waits behind both lanes')
  t.ok(await until(() => admitted(ctx, 'gone.txt')), 'precondition: gone.txt is admitted')
  fs.unlinkSync(files[2])

  await adds
  t.absent(probe.calls.includes('gone.txt'), 'never read')
  t.absent(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'gone.txt'), 'no placeholder left for members')
  t.is(await getOwnedSourcePath(ctx.spaceId, '/gone.txt'), null, 'no dangling source link')
})

test('a queued add whose hash fails leaves no entry and no link', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t, { concurrency: 1 })
  const names = ['a.txt', 'b.txt', 'bad.txt']
  const probe = slowHash(t, 800, { only: ['a.txt', 'b.txt'] })
  const overlay = getOverlay()
  const slow = overlay.prepareForServe
  overlay.prepareForServe = async (diskPath, opts) => {
    if (path.basename(diskPath) === 'bad.txt') throw new Error('read failed')
    return slow(diskPath, opts)
  }
  t.teardown(() => { overlay.prepareForServe = slow })
  const files = names.map((n) => writeSource(ctx, n, n.repeat(1024)))
  const adds = Promise.allSettled(files.map((abs, i) => looseShareFile(ctx.spaceId, abs, names[i])))
  t.ok(await until(() => probe.calls.length === 2), 'precondition: bad.txt waits behind both lanes')
  t.ok(await until(() => admitted(ctx, 'bad.txt')), 'precondition: bad.txt is admitted')
  t.ok(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'bad.txt'), 'precondition: advertised while queued')

  const outcomes = await adds
  t.is(outcomes[2].status, 'rejected', 'the add reports the failure')
  t.absent(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'bad.txt'), 'no placeholder left for members')
  t.is(await getOwnedSourcePath(ctx.spaceId, '/bad.txt'), null, 'no dangling source link')
})

test('a queued add whose source link is gone by its turn fails and leaves no entry', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t, { concurrency: 1 })
  const names = ['a.txt', 'b.txt', 'lost.txt']
  const probe = slowHash(t, 800, { only: ['a.txt', 'b.txt'] })
  const files = names.map((n) => writeSource(ctx, n, n.repeat(1024)))
  const adds = Promise.allSettled(files.map((abs, i) => looseShareFile(ctx.spaceId, abs, names[i])))
  t.ok(await until(() => probe.calls.length === 2), 'precondition: lost.txt waits behind both lanes')
  t.ok(await until(() => admitted(ctx, 'lost.txt')), 'precondition: lost.txt is admitted')
  t.ok(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'lost.txt'), 'precondition: advertised while queued')
  await clearOwnedSource(ctx.spaceId, '/lost.txt')

  const outcomes = await adds
  t.is(outcomes[2].reason?.code, 'FILE_SOURCE_MISSING', 'the add reports the missing link')
  t.absent(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'lost.txt'), 'no placeholder left for members')
})

// REGRESSION (FIX-LOOSE-DOTDOT: a client's path was stored with its "..", while the file watcher
// reports the plain one, so a later edit of the shared file reached nobody.)
test('REGRESSION (FIX-LOOSE-DOTDOT): a file shared or re-pointed by a path with ".." is known by its plain path', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t)
  const quiet = { info() {}, warn() {}, debug() {}, error() {} }
  registerFiles(ctx.fake.ipc, { log: quiet, chooseFolder: createFolderChooser({ ipc: ctx.fake.ipc, publishRevealRoots: () => {} }) })
  const roundabout = (abs) => path.dirname(abs) + path.sep + 'sub' + path.sep + '..' + path.sep + path.basename(abs)
  const abs = writeSource(ctx, 'report.pdf', 'first')
  fs.mkdirSync(path.join(path.dirname(abs), 'sub'))

  await ctx.fake.call('files:add', { spaceId: ctx.spaceId, filePath: roundabout(abs), fileName: 'report.pdf', fileSize: 5 })
  t.is(looseSourceFor(abs, ctx.spaceId), 'report.pdf', 'the added file is tracked where the watcher reports it')
  t.is(await getOwnedSourcePath(ctx.spaceId, '/report.pdf'), abs)

  const moved = writeSource(ctx, 'moved.pdf', 'second')
  fs.mkdirSync(path.join(path.dirname(moved), 'sub'), { recursive: true })
  await ctx.fake.call('files:relocate', { spaceId: ctx.spaceId, path: '/report.pdf', sourcePath: roundabout(moved) })
  t.is(looseSourceFor(moved, ctx.spaceId), 'report.pdf', 'so is the one it was re-pointed at')
  t.is(await getOwnedSourcePath(ctx.spaceId, '/report.pdf'), moved)
})
