import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { freshPeer, rebootPeer } from '../helpers/store.js'
import { writeRestoreMark } from '../../src/shared/core/restore-mark.js'
import { createSpace } from '../../src/shared/spaces/space-lifecycle.js'
import { getOwnEntry } from '../../src/shared/shares/own-catalog.js'
import { serveIndex } from '../../src/shared/transfer/overlay/overlay-serve-index.js'
import { initOverlay, teardownOverlay } from '../../src/shared/transfer/overlay/overlay-instance.js'
import { initDownloads, getOwnedSourcePath } from '../../src/shared/transfer/files.js'
import { initPendingTransfers } from '../../src/shared/transfer/pending-transfers.js'
import { looseShareFile, handleLooseFsEvent, looseSources, looseUnavailablePaths, looseRelocateFile, looseCancelPublish } from '../../src/shared/transfer/overlay/loose-publish.js'
import { rehydrateOwnedContent, sweepOwnedPresence } from '../../src/shared/transfer/overlay/overlay-maintenance.js'
import { LOOSE_SHARE_ID } from '../../src/shared/transfer/transfer-id.js'
import { listFiles } from '../../src/shared/transfer/file-listing.js'
import { createLocalBee } from '../../src/shared/core/store.js'
import { getPublishScheduler } from '../../src/shared/folders/publish-service.js'
import { waitFor } from '../helpers/bare-poll.js'
import { initLooseIpc } from '../helpers/overlay-ipc.js'

// A loose file lives in a folder the app does not own. Its folder renamed away stands in for an
// unmounted network share or an unplugged disk: the file is unavailable, never deleted. The file
// gone from a folder that is still there is a deletion.

async function setup(t) {
  const ctx = await freshPeer(t)
  await initDownloads()
  await initPendingTransfers()
  const space = await createSpace('Aurora')
  serveIndex.reset()
  looseSources.clear()
  await initOverlay()
  initLooseIpc(ctx.fake.ipc)
  t.teardown(async () => {
    serveIndex.reset()
    await teardownOverlay()
  })
  return { ...ctx, spaceId: space.spaceId }
}

// One shared file inside its own folder, and the two ways that folder can go.
async function sharedInFolder(ctx, name = 'grade.mov') {
  const volume = path.join(ctx.tmpDir('src'), 'volume')
  fs.mkdirSync(volume, { recursive: true })
  const abs = path.join(volume, name)
  fs.writeFileSync(abs, 'frames')
  await looseShareFile(ctx.spaceId, abs, name)
  const away = volume + '-away'
  return {
    abs,
    name,
    unmount: () => fs.renameSync(volume, away),
    remount: () => fs.renameSync(away, volume),
  }
}

async function restart() {
  await teardownOverlay()
  serveIndex.reset()
  looseSources.clear()
  await initOverlay()
}

test('REGRESSION (loose source on a folder that is away): a watcher unlink keeps the entry and its source link', async (t) => {
  const ctx = await setup(t)
  const file = await sharedInFolder(ctx)

  file.unmount()
  await handleLooseFsEvent({ spaceId: ctx.spaceId, absPath: file.abs, action: 'unlink' })

  t.ok(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, file.name), 'entry still shared')
  t.is(await getOwnedSourcePath(ctx.spaceId, '/' + file.name), file.abs, 'source link kept')
})

test('REGRESSION (loose source on a folder that is away): the presence sweep never retires it', async (t) => {
  const ctx = await setup(t)
  const file = await sharedInFolder(ctx)

  file.unmount()
  await sweepOwnedPresence()
  await sweepOwnedPresence()
  await sweepOwnedPresence()

  t.ok(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, file.name), 'entry still shared')
  t.is(await getOwnedSourcePath(ctx.spaceId, '/' + file.name), file.abs, 'source link kept')
})

test('REGRESSION (loose source on a folder that is away): a start with the folder away keeps it through the sweeps', async (t) => {
  const ctx = await setup(t)
  const file = await sharedInFolder(ctx)

  file.unmount()
  await restart()
  await rehydrateOwnedContent()
  await sweepOwnedPresence()
  await sweepOwnedPresence()

  t.ok(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, file.name), 'entry still shared')
  t.is(await getOwnedSourcePath(ctx.spaceId, '/' + file.name), file.abs, 'source link kept')
})

test('REGRESSION (deleted loose file at start): a file deleted while the app was closed is retired by the boot rehydrate', async (t) => {
  const ctx = await setup(t)
  const file = await sharedInFolder(ctx)

  fs.unlinkSync(file.abs)
  await restart()
  await rehydrateOwnedContent()

  t.absent(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, file.name), 'retired at boot, without waiting for the sweep')
  t.absent(await getOwnedSourcePath(ctx.spaceId, '/' + file.name), 'source link cleared')
})

test('a file deleted from a folder that is still there is retired by the watcher unlink', async (t) => {
  const ctx = await setup(t)
  const file = await sharedInFolder(ctx)

  fs.unlinkSync(file.abs)
  await handleLooseFsEvent({ spaceId: ctx.spaceId, absPath: file.abs, action: 'unlink' })

  t.absent(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, file.name), 'retired')
})

test('a file whose folder is away is listed as unavailable, and served again once the folder is back', async (t) => {
  const ctx = await setup(t)
  const file = await sharedInFolder(ctx)
  const hash = (await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, file.name)).contentHash

  file.unmount()
  await restart()
  await rehydrateOwnedContent()
  t.ok(looseUnavailablePaths(ctx.spaceId).has(file.name), 'marked unavailable at boot')
  t.absent(serveIndex.has(hash), 'not servable while away')
  const rowOf = async () => (await listFiles(ctx.spaceId, [])).entries.find((f) => f.path === '/' + file.name)
  t.is((await rowOf())?.status, 'source-missing', 'the owner row reads source-missing')

  file.remount()
  await sweepOwnedPresence()
  t.absent(looseUnavailablePaths(ctx.spaceId).has(file.name), 'no longer unavailable')
  t.ok(serveIndex.has(hash), 'servable again without a re-add')
  t.ok(looseSources.has(file.abs), 'tracked again')
  t.is((await rowOf())?.status, 'synced', 'and the row reads synced again')
})

test('a folder that comes back without the file retires the entry', async (t) => {
  const ctx = await setup(t)
  const file = await sharedInFolder(ctx)

  file.unmount()
  await sweepOwnedPresence()
  t.ok(looseUnavailablePaths(ctx.spaceId).has(file.name), 'precondition: unavailable')

  fs.renameSync(path.dirname(file.abs) + '-away', path.dirname(file.abs))
  fs.unlinkSync(file.abs)
  await sweepOwnedPresence()
  await sweepOwnedPresence()

  t.absent(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, file.name), 'retired')
  t.absent(looseUnavailablePaths(ctx.spaceId).has(file.name), 'no longer listed as unavailable')
})

test('the sweep retires a deleted loose file in the pass that first misses it', async (t) => {
  const ctx = await setup(t)
  const file = await sharedInFolder(ctx)

  fs.unlinkSync(file.abs)
  await sweepOwnedPresence()

  t.absent(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, file.name), 'retired in one pass')
})

test('a loose file replaced within the confirm window is not retired by the sweep', async (t) => {
  const ctx = await setup(t)
  const file = await sharedInFolder(ctx)

  fs.unlinkSync(file.abs)
  const sweep = sweepOwnedPresence()
  // Back before the in-pass re-check, as an editor's delete-and-recreate save is.
  await new Promise((resolve) => setTimeout(resolve, 300))
  fs.writeFileSync(file.abs, 'frames')
  await sweep

  t.ok(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, file.name), 'kept')
})

test('Locate re-points a missing file at the picked one, keeping its name, in every space that shared it', async (t) => {
  const ctx = await setup(t)
  const other = await createSpace('Borealis')
  const file = await sharedInFolder(ctx)
  await looseShareFile(other.spaceId, file.abs, file.name)

  file.unmount()
  await sweepOwnedPresence()
  t.ok(looseUnavailablePaths(ctx.spaceId).has(file.name), 'precondition: unavailable here')
  t.ok(looseUnavailablePaths(other.spaceId).has(file.name), 'and in the other space')

  const picked = path.join(ctx.tmpDir('elsewhere'), 'grade-final.mov')
  fs.writeFileSync(picked, 'frames, regraded')
  await looseRelocateFile(ctx.spaceId, '/' + file.name, picked)

  for (const spaceId of [ctx.spaceId, other.spaceId]) {
    const entry = await getOwnEntry(spaceId, LOOSE_SHARE_ID, file.name)
    t.ok(entry?.contentHash, 'same name, published')
    t.ok(serveIndex.has(entry.contentHash), 'the picked file is servable')
    t.is(await getOwnedSourcePath(spaceId, '/' + file.name), picked, 'source link re-pointed')
    t.absent(looseUnavailablePaths(spaceId).has(file.name), 'no longer unavailable')
  }
  t.absent(looseSources.has(file.abs), 'the old path is no longer tracked')
})

test('Locate on a file that is no longer shared is refused', async (t) => {
  const ctx = await setup(t)
  const picked = path.join(ctx.tmpDir('elsewhere'), 'x.mov')
  fs.writeFileSync(picked, 'x')
  await t.exception(looseRelocateFile(ctx.spaceId, '/never-shared.mov', picked), /No shared file/)
})

// The mount point an unmounted volume leaves behind: the folder is there, empty, and on its
// parent's device. The recorded volume root is what tells it from a folder whose file was deleted.
async function unmountLeavingFolder(ctx, file) {
  const folder = path.dirname(file.abs)
  const links = createLocalBee('downloads-meta')
  await links.put('src:' + ctx.spaceId + ':/' + file.name, { sourcePath: file.abs, addedAt: Date.now(), volumeRoot: folder })
  file.unmount()
  fs.mkdirSync(folder)
}

test('REGRESSION (unmounted volume that leaves its folder): a start before the mount keeps the file shared', async (t) => {
  const ctx = await setup(t)
  const file = await sharedInFolder(ctx)

  await unmountLeavingFolder(ctx, file)
  await restart()
  await rehydrateOwnedContent()

  t.ok(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, file.name), 'entry still shared')
  t.is(await getOwnedSourcePath(ctx.spaceId, '/' + file.name), file.abs, 'source link kept')
  t.ok(looseUnavailablePaths(ctx.spaceId).has(file.name), 'and marked unavailable')

  fs.rmdirSync(path.dirname(file.abs))
  file.remount()
  await sweepOwnedPresence()
  t.absent(looseUnavailablePaths(ctx.spaceId).has(file.name), 'available again once mounted')
})

test('REGRESSION (unmounted volume that leaves its folder): neither an unlink nor the sweep retires the file', async (t) => {
  const ctx = await setup(t)
  const file = await sharedInFolder(ctx)

  await unmountLeavingFolder(ctx, file)
  await handleLooseFsEvent({ spaceId: ctx.spaceId, absPath: file.abs, action: 'unlink' })
  await sweepOwnedPresence()
  await sweepOwnedPresence()

  t.ok(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, file.name), 'entry still shared')
})

test('REGRESSION (Locate onto a file already shared): it is refused and both files keep their source', async (t) => {
  const ctx = await setup(t)
  const file = await sharedInFolder(ctx)
  const taken = path.join(ctx.tmpDir('elsewhere'), 'b.mov')
  fs.writeFileSync(taken, 'other frames')
  await looseShareFile(ctx.spaceId, taken, 'b.mov')
  file.unmount()
  await sweepOwnedPresence()

  await t.exception(looseRelocateFile(ctx.spaceId, '/' + file.name, taken), /already shared/)

  t.is(looseSources.get(taken)?.get(ctx.spaceId), 'b.mov', 'an edit still reaches the file shared from there')
  t.is(await getOwnedSourcePath(ctx.spaceId, '/' + file.name), file.abs, 'the missing file keeps its old link')
  t.ok(looseUnavailablePaths(ctx.spaceId).has(file.name), 'and stays marked missing')
})

// A pick large enough that its publish is still running when it is cancelled.
async function cancelledPick(ctx, file) {
  const picked = path.join(ctx.tmpDir('elsewhere'), 'private.pdf')
  fs.writeFileSync(picked, Buffer.alloc(96 * 1024 * 1024, 7))
  const relocating = looseRelocateFile(ctx.spaceId, '/' + file.name, picked)
  while (!getPublishScheduler().isPending(ctx.spaceId, LOOSE_SHARE_ID, file.name)) await new Promise((resolve) => setTimeout(resolve, 1))
  await looseCancelPublish(ctx.spaceId, '/' + file.name)
  await relocating
  return picked
}

test('REGRESSION (a cancelled Locate shared the picked file later): the old link is back, also in the other space', async (t) => {
  const ctx = await setup(t)
  const other = await createSpace('Borealis')
  const file = await sharedInFolder(ctx)
  await looseShareFile(other.spaceId, file.abs, file.name)
  const { contentHash } = await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, file.name)
  file.unmount()
  await sweepOwnedPresence()

  const picked = await cancelledPick(ctx, file)
  await restart()
  await rehydrateOwnedContent()

  for (const spaceId of [ctx.spaceId, other.spaceId]) {
    t.is((await getOwnEntry(spaceId, LOOSE_SHARE_ID, file.name))?.contentHash, contentHash, 'members keep the version they have')
    t.is(await getOwnedSourcePath(spaceId, '/' + file.name), file.abs, 'the old link stands')
    t.ok(looseUnavailablePaths(spaceId).has(file.name), 'and the file still reads as missing')
  }
  t.absent(looseSources.has(picked), 'the picked file is not followed')
})

test('REGRESSION (Locate accepted a path that is not there): it is refused and nothing moves', async (t) => {
  const ctx = await setup(t)
  const file = await sharedInFolder(ctx)
  file.unmount()
  await sweepOwnedPresence()
  await t.exception(looseRelocateFile(ctx.spaceId, '/' + file.name, path.join(ctx.tmpDir('elsewhere'), 'typo.mov')), /not on disk/)
  t.is(await getOwnedSourcePath(ctx.spaceId, '/' + file.name), file.abs)
})

test('REGRESSION (a shared link onto a drive that is away was unshared): the target decides, not the link', async (t) => {
  const ctx = await setup(t)
  const drive = path.join(ctx.tmpDir('drive'), 'volume')
  fs.mkdirSync(drive)
  fs.writeFileSync(path.join(drive, 'cut.mov'), 'frames')
  const link = path.join(ctx.tmpDir('src'), 'cut.mov')
  fs.symlinkSync(path.join(drive, 'cut.mov'), link)
  await looseShareFile(ctx.spaceId, link, 'cut.mov')

  fs.renameSync(drive, drive + '-away')
  await sweepOwnedPresence()
  t.ok(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'cut.mov'), 'still shared while the drive is away')

  fs.renameSync(drive + '-away', drive)
  fs.unlinkSync(path.join(drive, 'cut.mov'))
  await sweepOwnedPresence()
  t.absent(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, 'cut.mov'), 'deleted on the drive, it is unshared')
})

// The state after a backup is put in place: every link comes from another computer's store.
async function restoreStore(t, ctx) {
  await teardownOverlay()
  writeRestoreMark(ctx.storage)
  const { fake } = await rebootPeer(t, ctx)
  await restart()
  initLooseIpc(fake.ipc)
}

test('REGRESSION (FIX-RESTORE-LOOSE: a backup restored before its files were copied back withdrew them from everyone): a missing file stays shared until it was seen here', async (t) => {
  const ctx = await setup(t)
  const file = await sharedInFolder(ctx)
  const bytes = fs.readFileSync(file.abs)
  const { mtime } = fs.statSync(file.abs)
  fs.unlinkSync(file.abs)
  await restoreStore(t, ctx)

  await rehydrateOwnedContent()
  await sweepOwnedPresence()
  await sweepOwnedPresence()
  t.ok(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, file.name), 'still shared, though its folder is there')
  t.is(await getOwnedSourcePath(ctx.spaceId, '/' + file.name), file.abs, 'and its link kept')
  t.ok(looseUnavailablePaths(ctx.spaceId).has(file.name), 'members are told it is not available')

  fs.writeFileSync(file.abs, bytes)
  fs.utimesSync(file.abs, mtime, mtime)
  await sweepOwnedPresence()
  t.absent(looseUnavailablePaths(ctx.spaceId).has(file.name), 'available once it is copied back')
  await waitFor(() => !getPublishScheduler().isPending(ctx.spaceId, LOOSE_SHARE_ID, file.name), 10000)

  fs.unlinkSync(file.abs)
  await sweepOwnedPresence()
  t.absent(await getOwnEntry(ctx.spaceId, LOOSE_SHARE_ID, file.name), 'and deleting it from then on withdraws it')
})
