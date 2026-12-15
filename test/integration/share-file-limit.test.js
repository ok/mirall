import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { setupOwnedShare } from '../helpers/owned.js'
import { countFolderFiles, getIndexStatus } from '../../src/shared/folders/owned-folders.js'
import { runPublishPass } from '../../src/shared/folders/owned-pass.js'
import { onFsEvent } from '../../src/shared/folders/owned-watcher.js'
import { previewInitialPublishScan } from '../../src/shared/folders/owned-preview.js'
import { collectOwnShare } from '../../src/shared/shares/own-catalog.js'
import { setRuntimeConfig, getRuntimeConfig } from '../../src/shared/core/runtime-config.js'
import { exceedsShareFileLimit } from '../../src/shared/folders/share-limits.js'

function writeFiles(dir, n, from = 0) {
  for (let i = from; i < from + n; i++) {
    fs.writeFileSync(path.join(dir, 'f' + String(i).padStart(3, '0') + '.txt'), 'x')
  }
}

function withLimit(t, limit) {
  const saved = getRuntimeConfig()
  t.teardown(() => setRuntimeConfig(saved))
  setRuntimeConfig({ ...saved, maxFilesPerShare: limit })
}

async function catalogTotal(spaceId, shareId) {
  return (await collectOwnShare(spaceId, shareId, 0)).total
}

// The add-folder preview is what the wizard blocks on, so it must carry the verdict — the user
// learns the folder is too large BEFORE committing, not from a truncated list afterwards.
test('the add-folder preview reports the folder total and the over-limit verdict', async (t) => {
  const { spaceId, mountPath } = await setupOwnedShare(t)
  withLimit(t, 10)
  writeFiles(mountPath, 12)

  const preview = await previewInitialPublishScan(spaceId, null, mountPath, [])
  t.is(preview.totalFiles, 12, 'the TRUE folder count (PREVIEW_DETAIL_MAX_FILES caps only the per-file list)')
  t.is(preview.fileLimit, 10)
  t.ok(preview.overFileLimit, 'the wizard has what it needs to refuse')
})

test('a folder at exactly the limit is admitted', async (t) => {
  const { spaceId, mountPath } = await setupOwnedShare(t)
  withLimit(t, 10)
  writeFiles(mountPath, 10)

  const preview = await previewInitialPublishScan(spaceId, null, mountPath, [])
  t.is(preview.totalFiles, 10)
  t.absent(preview.overFileLimit, 'exactly at the limit is not over it')
  t.is(await countFolderFiles(mountPath, []), 10, 'the gate counts at least what the scan will publish')
})

// REGRESSION (FIX-PI6-1): the gate stopped stat-ing every file to count it, and the stat-free count
// keeps a file it cannot read where the stat-ing walk drops it. That moves the count UP, never down
// — the only safe direction, because a gate that under-counts admits a folder that then lists short.
test('REGRESSION (FIX-PI6-1): the gate counts a file it cannot stat', async (t) => {
  const { mountPath } = await setupOwnedShare(t)
  withLimit(t, 10)
  writeFiles(mountPath, 10)
  const locked = path.join(mountPath, 'f009.txt')
  fs.chmodSync(locked, 0o000)
  t.teardown(() => { try { fs.chmodSync(locked, 0o644) } catch {} })

  t.is(await countFolderFiles(mountPath, []), 10, 'the unreadable file is still a file at the destination')
  t.absent(exceedsShareFileLimit(await countFolderFiles(mountPath, [])), 'and ten is still ten — the boundary has not moved')
})

test('the gate refuses an over-limit folder whose last file is unreadable', async (t) => {
  const { mountPath } = await setupOwnedShare(t)
  withLimit(t, 10)
  writeFiles(mountPath, 11)
  const locked = path.join(mountPath, 'f010.txt')
  fs.chmodSync(locked, 0o000)
  t.teardown(() => { try { fs.chmodSync(locked, 0o644) } catch {} })

  t.ok(exceedsShareFileLimit(await countFolderFiles(mountPath, [])),
    'the eleventh file counts even though the scan would set it aside — the gate rounds towards refusal')
})

// A folder that grows past the limit after it was shared keeps what it shares and holds the new
// files back, saying how many. FIX-360 let it publish everything, because holding files back
// without a word left the folder incomplete on every peer; the count is what makes holding honest.
test('growth past the limit: the files already shared stay, the new ones wait and are counted', async (t) => {
  const { spaceId, share, mountPath } = await setupOwnedShare(t)
  withLimit(t, 10)

  writeFiles(mountPath, 10)
  const first = await runPublishPass(spaceId, share.id, mountPath, [])
  t.is(await catalogTotal(spaceId, share.id), 10, 'admitted at exactly the limit')
  t.is(first.waiting, 0)

  // The folder grows past the limit: one file through the watcher, one found by the next pass.
  writeFiles(mountPath, 2, 10)
  await onFsEvent(spaceId, share.id, 'add', 'f010.txt', path.join(mountPath, 'f010.txt'))
  t.is(await catalogTotal(spaceId, share.id), 10, 'the watcher does not publish the 11th file')

  const grown = await runPublishPass(spaceId, share.id, mountPath, [])
  t.is(await catalogTotal(spaceId, share.id), 10, 'nor does the pass')
  t.is(grown.waiting, 2, 'both new files are counted as waiting')
  t.is(grown.deleted, 0, 'and nothing already shared is taken away')
  const status = getIndexStatus(spaceId, share.id)
  t.is(status.waiting, 2, 'the folder\'s status carries the number')
  t.is(status.fileLimit, 10, 'and the limit')
})

test('a file already shared is still updated while the folder is at its limit', async (t) => {
  const { spaceId, share, mountPath } = await setupOwnedShare(t)
  withLimit(t, 3)
  writeFiles(mountPath, 3)
  await runPublishPass(spaceId, share.id, mountPath, [])
  writeFiles(mountPath, 1, 3)

  fs.writeFileSync(path.join(mountPath, 'f000.txt'), 'changed, and longer')
  const r = await runPublishPass(spaceId, share.id, mountPath, [], { deep: true })
  t.is(r.uploaded, 1, 'the changed file is published again')
  t.is(r.waiting, 1, 'the new one waits')
  const entry = (await collectOwnShare(spaceId, share.id, Infinity)).entries.find((e) => e.relPath === 'f000.txt')
  t.is(entry.size, 19, 'with its new size')
})

test('the waiting files are shared once the folder is back under the limit', async (t) => {
  const { spaceId, share, mountPath } = await setupOwnedShare(t)
  withLimit(t, 5)
  writeFiles(mountPath, 5)
  await runPublishPass(spaceId, share.id, mountPath, [])
  writeFiles(mountPath, 2, 5)
  t.is((await runPublishPass(spaceId, share.id, mountPath, [])).waiting, 2)

  fs.unlinkSync(path.join(mountPath, 'f000.txt'))
  const one = await runPublishPass(spaceId, share.id, mountPath, [])
  t.is(one.waiting, 1, 'one file left the folder, so one waiting file takes its place')
  fs.unlinkSync(path.join(mountPath, 'f001.txt'))
  const none = await runPublishPass(spaceId, share.id, mountPath, [])
  t.is(none.waiting, 0)
  t.is(await catalogTotal(spaceId, share.id), 5, 'the folder shares five files again, the two new ones among them')
  t.is(getIndexStatus(spaceId, share.id).waiting, 0, 'and its status says nothing is waiting')
})

// A share that already holds more than the limit — one that grew under a release without this rule
// — is kept whole: the limit holds new files back, it never takes shared ones away.
test('a share already over the limit is kept whole by a re-scan, and takes nothing new', async (t) => {
  const { spaceId, share, mountPath } = await setupOwnedShare(t)
  writeFiles(mountPath, 12)
  await runPublishPass(spaceId, share.id, mountPath, [])
  t.is(await catalogTotal(spaceId, share.id), 12)

  withLimit(t, 5)
  writeFiles(mountPath, 1, 12)
  const r = await runPublishPass(spaceId, share.id, mountPath, [])
  t.is(r.deleted, 0, 'the reconcile tombstones nothing')
  t.is(await catalogTotal(spaceId, share.id), 12, 'still whole after a re-scan')
  t.is(r.waiting, 1, 'the new file waits')
})

// Past the limit, only the files the share holds and keeps count against it. An entry the share
// leaves out — a link, a file it cannot read — takes no room, and a file it already shares keeps
// its place while it cannot be read.
// POSIX-only: a folder's mode does not stop a stat on Windows, so chmod cannot make the files
// behind it unreadable there.
test('growth past the limit: left-out entries take no room, and a shared file that cannot be read keeps its place', { skip: Bare.platform === 'win32' }, async (t) => {
  const { spaceId, share, mountPath } = await setupOwnedShare(t)
  withLimit(t, 4)
  const sub = path.join(mountPath, 'sub')
  fs.mkdirSync(sub)
  writeFiles(mountPath, 2)
  fs.writeFileSync(path.join(sub, 'held.txt'), 'x')
  await runPublishPass(spaceId, share.id, mountPath, [])
  t.is(await catalogTotal(spaceId, share.id), 3)

  fs.writeFileSync(path.join(sub, 'new.txt'), 'x')
  fs.symlinkSync(path.join(mountPath, 'f000.txt'), path.join(mountPath, 'link.txt'))
  // Listable but not searchable: the walk sees both names and can stat neither.
  fs.chmodSync(sub, 0o444)
  t.teardown(() => { try { fs.chmodSync(sub, 0o755) } catch {} }, { order: -1 })
  writeFiles(mountPath, 2, 2)

  const r = await runPublishPass(spaceId, share.id, mountPath, [])
  t.is(r.leftOut.links, 1, 'the link is left out')
  t.is(r.leftOut.unreadable, 2, 'and both files behind the locked folder')
  t.is(r.deleted, 0, 'the shared file that cannot be read is not taken away')
  t.is(r.waiting, 1, 'one room was left, so one of the two new files waits')
  t.is(await catalogTotal(spaceId, share.id), 4, 'the other is shared, up to the limit')
})
