import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { setupOwnedShare } from '../helpers/owned.js'
import { rebootPeer } from '../helpers/store.js'
import { writeRestoreMark } from '../../src/shared/core/restore-mark.js'
import { getIndexStatus } from '../../src/shared/folders/owned-folders.js'
import { runPublishPass } from '../../src/shared/folders/owned-pass.js'
import { onFsEvent } from '../../src/shared/folders/owned-watcher.js'
import { getOwnedMount, ownedMountAwaitsFiles, endOwnedRestore } from '../../src/shared/folders/mount-store.js'
import { sweepOwnedPresence } from '../../src/shared/transfer/overlay/overlay-maintenance.js'
import { writeRestoreHold } from '../../src/shared/core/restore-hold.js'
import { getSpace } from '../../src/shared/spaces/space.js'
import { catalogNameForSpace, listOwnShare } from '../../src/shared/shares/own-catalog.js'
import { listOverlayShareFiles } from '../../src/shared/shares/share-listing.js'
import { overlayBackend } from '../../src/shared/transfer/overlay/index.js'

// A backup brings a shared folder's list, not its files. Until they are copied back, a file that is
// not in the folder is missing and not deleted.

const FILES = { 'a.txt': 'one', 'b.txt': 'two', 'sub/c.txt': 'three' }

async function restored(t, { held = false } = {}) {
  const ctx = await setupOwnedShare(t, { files: FILES })
  await runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [])
  for (const name of fs.readdirSync(ctx.mountPath)) fs.rmSync(path.join(ctx.mountPath, name), { recursive: true })
  writeRestoreMark(ctx.storage)
  if (held) await writeRestoreHold(ctx.storage, [catalogNameForSpace(ctx.spaceId, await getSpace(ctx.spaceId))], 'backup')
  return rebootPeer(t, ctx)
}

const pass = (ctx) => runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [])
const awaits = async (ctx) => ownedMountAwaitsFiles(await getOwnedMount(ctx.spaceId, ctx.share.id))
const missing = (ctx) => getIndexStatus(ctx.spaceId, ctx.share.id).missing
const write = (ctx, rel) => {
  const abs = path.join(ctx.mountPath, ...rel.split('/'))
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, FILES[rel])
  return abs
}
async function listed(ctx) {
  const out = []
  for await (const entry of listOwnShare(ctx.spaceId, ctx.share.id)) out.push(entry.relPath)
  return out.sort()
}
const ALL = Object.keys(FILES).sort()

test('REGRESSION (FIX-FOLDER-RESTORE): files not copied back after a restore stay shared', async (t) => {
  const ctx = await restored(t)
  await pass(ctx)
  t.alike(await listed(ctx), ALL, 'the scan withdraws nothing')
  t.is(missing(ctx), 3, 'and counts what is missing')

  await sweepOwnedPresence()
  await sweepOwnedPresence()
  t.alike(await listed(ctx), ALL, 'nor does the sweep')

  const abs = write(ctx, 'a.txt')
  await pass(ctx)
  t.is(missing(ctx), 2)
  const { entries } = await listOverlayShareFiles(ctx.spaceId, ctx.share, overlayBackend)
  t.alike(Object.fromEntries(entries.map((e) => [e.relPath, e.status])), { 'a.txt': 'synced', 'b.txt': 'source-missing', 'sub/c.txt': 'source-missing' }, 'each row says whether its file is there')

  fs.unlinkSync(abs)
  await onFsEvent(ctx.spaceId, ctx.share.id, 'unlink', 'a.txt', abs)
  t.alike(await listed(ctx), ALL, 'a deletion waits too: it reads like a file not copied back')
})

test('once every file is back the folder follows its files again', async (t) => {
  const ctx = await restored(t)
  await pass(ctx)
  for (const rel of ALL) write(ctx, rel)
  await pass(ctx)
  t.is(missing(ctx), 0)
  t.absent(await awaits(ctx), 'the restore is over for this folder')

  fs.unlinkSync(path.join(ctx.mountPath, 'b.txt'))
  await pass(ctx)
  t.alike(await listed(ctx), ['a.txt', 'sub/c.txt'], 'a deletion is a deletion')
})

test('ending the wait withdraws what is still missing, and it holds over a restart', async (t) => {
  const ctx = await restored(t)
  write(ctx, 'a.txt')
  await pass(ctx)
  await endOwnedRestore(ctx.spaceId, ctx.share.id)
  await pass(ctx)
  t.alike(await listed(ctx), ['a.txt'])
  t.is(missing(ctx), 0)
  await rebootPeer(t, ctx)
  t.absent(await awaits(ctx))
})

test('the wait does not end while members are still asked what the backup lacks', async (t) => {
  const ctx = await restored(t, { held: true })
  for (const rel of ALL) write(ctx, rel)
  await pass(ctx)
  t.is(missing(ctx), 0, 'every file the backup knew is back')
  t.ok(await awaits(ctx), 'but one shared after it may still join the list')
})
