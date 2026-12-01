import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { setupOwnedShare } from '../helpers/owned.js'
import { ownCatalog } from '../../src/shared/shares/own-catalog.js'
import { fileKey, classifyEntryNode } from '../../src/shared/shares/catalog-keys.js'
import { runPublishPass } from '../../src/shared/folders/owned-pass.js'
import { onFsEvent } from '../../src/shared/folders/owned-watcher.js'
import { activeSlotAction } from '../../src/shared/transfer/supersede-decision.js'

// What a member reads for the entry, and the block it sits at.
async function readEntry(ctx, relPath) {
  const bee = await ownCatalog(ctx.spaceId)
  const node = await bee.get(fileKey(ctx.share.id, relPath))
  return { block: node.seq, state: classifyEntryNode(node) }
}

function driftMtime(abs, aheadMs) {
  const at = new Date(Date.now() + aheadMs)
  fs.utimesSync(abs, at, at)
  return fs.statSync(abs).mtimeMs
}

// REGRESSION (FIX-REFRESH-DROP: a deep pass — a relocate's, or the periodic one — found a file
// unchanged by hash under a new mtime and re-wrote its entry to refresh the mtime. A member with a
// download of that file running read the new block as a remove+re-add of identical content and
// dropped the download as "no longer shared by owner".) The pass below is the call both the
// relocate and the periodic deep pass make.
test('REGRESSION (FIX-REFRESH-DROP): a deep pass that only refreshes an mtime keeps a member\'s download', async (t) => {
  const ctx = await setupOwnedShare(t)
  const abs = path.join(ctx.mountPath, 'doc.txt')
  fs.writeFileSync(abs, 'stable-content')
  await onFsEvent(ctx.spaceId, ctx.share.id, 'add', 'doc.txt', abs)
  const published = await readEntry(ctx, 'doc.txt')
  // A member's download records the seq and hash it started from.
  const sourceSeq = published.state.seq
  const hash = published.state.contentHash
  t.ok(hash, 'the file is published')

  const drifted = driftMtime(abs, 60_000)
  await runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [], { deep: true })
  const refreshed = await readEntry(ctx, 'doc.txt')
  t.is(refreshed.state.mtime, drifted, 'the pass refreshed the mtime')
  t.ok(refreshed.block > published.block, 'in a new catalog block')
  t.is(refreshed.state.contentHash, hash, 'with the content unchanged')
  t.is(activeSlotAction(hash, refreshed.state, sourceSeq), 'keep', 'the member keeps its download')

  driftMtime(abs, 120_000)
  await runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [], { deep: true })
  const again = await readEntry(ctx, 'doc.txt')
  t.ok(again.block > refreshed.block, 'a second refresh is another block')
  t.is(activeSlotAction(hash, again.state, sourceSeq), 'keep', 'and still the same publication')

  // The rule the refresh must not weaken: a file taken out and shared again ends the download.
  fs.unlinkSync(abs)
  await runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [])
  t.is((await readEntry(ctx, 'doc.txt')).state.removed, true, 'the entry is tombstoned')
  fs.writeFileSync(abs, 'stable-content')
  await runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [])
  const readded = await readEntry(ctx, 'doc.txt')
  t.is(readded.state.contentHash, hash, 'the same content is shared again')
  t.is(activeSlotAction(hash, readded.state, sourceSeq), 'drop', 'and a download from before the removal is dropped')
})
