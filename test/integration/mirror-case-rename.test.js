import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { setupSelfMirror } from '../helpers/owned.js'
import { tmpDir } from '../helpers/bare-tmp.js'
import { initialMaterializeScan, runMaterializeTick } from '../../src/shared/folders/mirror-pass.js'
import { spellingRenames } from '../../src/shared/folders/mirror-case-rename.js'
import { runPublishPass } from '../../src/shared/folders/owned-pass.js'
import { getForeignMount } from '../../src/shared/folders/mount-store.js'
import { getOverlay } from '../../src/shared/transfer/overlay/overlay-instance.js'
import { initDownloads } from '../../src/shared/transfer/files.js'

// The owner renames a file by its letter case only. Where the disk folds case, both spellings are
// one file; a disk that tells them apart has nothing to follow, so those tests are skipped there.
function diskFoldsCase() {
  const dir = tmpDir('case-probe')
  try {
    fs.writeFileSync(path.join(dir, 'Probe'), '')
    return fs.existsSync(path.join(dir, 'probe'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
const foldingTest = (name, fn) => test(name, { skip: !diskFoldsCase() }, fn)

async function mirrored(t, files) {
  const ctx = await setupSelfMirror(t, { files: { 'keep.txt': 'stays listed', ...files } })
  await initDownloads()
  await initialMaterializeScan(ctx.mount)
  const fetched = []
  const overlay = getOverlay()
  const orig = overlay.fetchFile
  overlay.fetchFile = async (hash, opts) => { fetched.push(path.basename(opts.destPath)); return await orig(hash, opts) }
  t.teardown(() => { overlay.fetchFile = orig })
  return { ...ctx, fetched }
}

async function ownerRenames(ctx, from, to, content = null) {
  fs.renameSync(path.join(ctx.mountPath, from), path.join(ctx.mountPath, to))
  if (content !== null) fs.writeFileSync(path.join(ctx.mountPath, to), content)
  await runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [])
}

const tick = (ctx) => runMaterializeTick(ctx.spaceId, ctx.share.id)
const names = (dir) => fs.readdirSync(dir).sort()

foldingTest('REGRESSION (FIX-CASE-RENAME: a mirror deleted and re-downloaded a file whose letter case changed): the file is renamed in place', async (t) => {
  const ctx = await mirrored(t, { 'Shot.mov': 'frames' })
  const before = fs.statSync(path.join(ctx.mirrorPath, 'Shot.mov'))
  await ownerRenames(ctx, 'Shot.mov', 'shot.mov')

  await tick(ctx)
  t.alike(names(ctx.mirrorPath), ['keep.txt', 'shot.mov'], 'one file, under the new name')
  t.is(Number(fs.statSync(path.join(ctx.mirrorPath, 'shot.mov')).ino), Number(before.ino), 'the same file on disk')
  await tick(ctx)
  t.alike(ctx.fetched, [], 'nothing was downloaded')
  const { syncedPaths } = await getForeignMount(ctx.spaceId, ctx.share.id)
  t.alike([...syncedPaths].sort(), ['keep.txt', 'shot.mov'], 'and the mirror owns the new name')
})

foldingTest('a folder renamed by letter case takes its files along', async (t) => {
  const ctx = await mirrored(t, { 'Reel/a.mov': 'one', 'Reel/b.mov': 'two' })
  await ownerRenames(ctx, 'Reel', 'reel')
  await tick(ctx)
  await tick(ctx)
  t.alike(names(ctx.mirrorPath), ['keep.txt', 'reel'])
  t.alike(names(path.join(ctx.mirrorPath, 'reel')), ['a.mov', 'b.mov'])
  t.alike(ctx.fetched, [])
})

foldingTest('a file renamed and changed at once is updated in place, with no second copy', async (t) => {
  const ctx = await mirrored(t, { 'Notes.txt': 'first' })
  await ownerRenames(ctx, 'Notes.txt', 'notes.txt', 'second version')
  await tick(ctx)
  t.alike(names(ctx.mirrorPath), ['keep.txt', 'notes.txt'])
  t.is(fs.readFileSync(path.join(ctx.mirrorPath, 'notes.txt'), 'utf8'), 'second version')
})

foldingTest('an edit in the mirror survives the rename as a conflicted copy', async (t) => {
  const ctx = await mirrored(t, { 'Notes.txt': 'first' })
  fs.writeFileSync(path.join(ctx.mirrorPath, 'Notes.txt'), 'my own edit')
  await ownerRenames(ctx, 'Notes.txt', 'notes.txt')
  await tick(ctx)
  t.is(fs.readFileSync(path.join(ctx.mirrorPath, 'notes.txt'), 'utf8'), 'first', 'the owner\'s version is back')
  t.is(fs.readFileSync(path.join(ctx.mirrorPath, 'notes (conflicted copy).txt'), 'utf8'), 'my own edit')
})

test('only an owned path that is gone pairs with a new one of the same spelling', (t) => {
  t.alike(spellingRenames(new Set(['A.txt', 'b.txt']), ['a.txt', 'b.txt']), [['A.txt', 'a.txt']])
  t.alike(spellingRenames(new Set(['caf\u00e9']), ['cafe\u0301']), [['caf\u00e9', 'cafe\u0301']], 'an accent encoded another way')
  t.alike(spellingRenames(new Set(['A.txt']), ['A.txt', 'a.txt']), [], 'an owner that has both files renamed nothing')
  t.alike(spellingRenames(new Set(['A.txt']), ['c.txt']), [])
})
