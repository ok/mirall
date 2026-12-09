import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { setupOwnedShare } from '../helpers/owned.js'
import { freshPeer } from '../helpers/store.js'
import { makePeer, replicate, waitFor } from '../helpers/peer-bee.js'
import { scaled } from '../helpers/bare-timing.js'
import { getStore } from '../../src/shared/core/store.js'
import { createSpace } from '../../src/shared/spaces/space-lifecycle.js'
import { SHARE_FILE_CEILING, LIST_FILES_CAP } from '../../src/shared/contract/limits.js'
import { EMPTY_RULE, markFolder } from '../../src/shared/contract/selection-rule.js'
import { countFolderFiles } from '../../src/shared/folders/owned-folders.js'
import { runPublishPass } from '../../src/shared/folders/owned-pass.js'
import { previewInitialPublishScan } from '../../src/shared/folders/owned-preview.js'
import { exceedsShareFileLimit } from '../../src/shared/folders/share-limits.js'
import { collectPeerShare } from '../../src/shared/shares/peer-catalog.js'
import { listShareFolder, listOverlayShareFiles } from '../../src/shared/shares/share-listing.js'
import { resolveSelection } from '../../src/shared/shares/share-selection.js'
import { overlayBackend } from '../../src/shared/transfer/overlay/index.js'

// The folder ceiling is a number users are told, so it is run, not only stated: a real folder of
// exactly that many files goes through the gate, the publish pass and the listing a screen reads,
// under the shipped configuration. Nothing here lowers a limit.

const PER_DIR = 100
const DIRS = SHARE_FILE_CEILING / PER_DIR

const dirName = (d) => 'd' + String(d).padStart(3, '0')
const fileName = (f) => 'f' + String(f).padStart(3, '0') + '.txt'

// Every file's bytes are its own path, so no two share a content hash.
function writeCeilingFolder(root) {
  for (let d = 0; d < DIRS; d++) {
    const dir = path.join(root, dirName(d))
    fs.mkdirSync(dir)
    for (let f = 0; f < PER_DIR; f++) fs.writeFileSync(path.join(dir, fileName(f)), dirName(d) + '/' + fileName(f))
  }
}

test('a folder of exactly the ceiling is admitted, published whole and listed whole', { timeout: scaled(180000) }, async (t) => {
  const { spaceId, share, mountPath } = await setupOwnedShare(t)
  writeCeilingFolder(mountPath)

  t.is(await countFolderFiles(mountPath, []), SHARE_FILE_CEILING, 'the gate counts every file')
  const preview = await previewInitialPublishScan(spaceId, null, mountPath, [])
  t.is(preview.totalFiles, SHARE_FILE_CEILING)
  t.is(preview.fileLimit, SHARE_FILE_CEILING, 'the limit the dialog names is the ceiling')
  t.absent(preview.overFileLimit, 'the ceiling itself is admitted')

  const pass = await runPublishPass(spaceId, share.id, mountPath, [])
  t.is(pass.uploaded, SHARE_FILE_CEILING, 'every file is published')
  t.absent(pass.failed)

  const top = await listShareFolder(spaceId, share, overlayBackend)
  t.ok(top.complete)
  t.is(top.total, SHARE_FILE_CEILING, 'the folder screen counts every file')
  t.is(top.folders.length, DIRS)
  t.ok(top.folders.every((f) => f.fileCount === PER_DIR), 'each subfolder row carries its own count')
  const last = await listShareFolder(spaceId, share, overlayBackend, { dir: dirName(DIRS - 1) })
  t.is(last.count, PER_DIR)
  t.alike(last.entries.map((e) => e.relPath).at(-1), dirName(DIRS - 1) + '/' + fileName(PER_DIR - 1), 'the last file of the last folder has a row')

  const whole = await listOverlayShareFiles(spaceId, share, overlayBackend)
  t.is(whole.entries.length, LIST_FILES_CAP, 'the whole-share read keeps its own, smaller bound')
  t.ok(whole.truncated, 'and says that it withheld rows')
  t.is(whole.total, SHARE_FILE_CEILING)

  fs.writeFileSync(path.join(mountPath, 'one-more.txt'), 'one-more')
  const over = await countFolderFiles(mountPath, [])
  t.is(over, SHARE_FILE_CEILING + 1)
  t.ok(exceedsShareFileLimit(over), 'one file more is refused by the gate')
  t.ok((await previewInitialPublishScan(spaceId, null, mountPath, [])).overFileLimit, 'and by the dialog before it')
})

test('a member lists and selects the whole of a folder at the ceiling', { timeout: scaled(180000) }, async (t) => {
  await freshPeer(t)
  const space = await createSpace('Aurora')
  const B = await makePeer(t)
  const batch = B.bee.batch()
  for (let d = 0; d < DIRS; d++) {
    for (let f = 0; f < PER_DIR; f++) await batch.put('file/s1/' + dirName(d) + '/' + fileName(f), { size: 10, mtime: 1, contentHash: 'h'.repeat(64) })
  }
  await batch.flush()
  replicate(getStore(), B.store, t)
  t.ok(await waitFor(async () => (await collectPeerShare(B.key, 's1')).total === SHARE_FILE_CEILING, scaled(120000)), 'the peer catalog replicated')
  const share = { id: 's1', name: 'Folder', owner: 'b'.repeat(64), catalogKey: B.key }

  const top = await listShareFolder(space.spaceId, share, overlayBackend)
  t.ok(top.complete)
  t.is(top.total, SHARE_FILE_CEILING)
  t.is(top.folders.length, DIRS)

  const all = await resolveSelection(space.spaceId, share, overlayBackend, { rule: markFolder(EMPTY_RULE, '', true, '') })
  t.ok(all.complete)
  t.is(all.count, SHARE_FILE_CEILING, 'ticking the folder covers every file')
  t.is(all.download, SHARE_FILE_CEILING, 'and all of them are still to fetch')
})
