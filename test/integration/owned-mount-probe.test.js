import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { freshPeer } from '../helpers/store.js'
import { setupOwnedShare, listRelPaths } from '../helpers/owned.js'
import { runPublishPass } from '../../src/shared/folders/owned-pass.js'
import { sweepOwnedPresence } from '../../src/shared/transfer/overlay/overlay-maintenance.js'
import { createOwnedMount, getOwnedMount, patchOwnedMount, setOwnedFault } from '../../src/shared/folders/mount-store.js'

const statusEvents = (ctx, shareId) => ctx.fake.events
  .filter((e) => e.type === 'event:owned-folder-mount-status' && e.payload?.shareId === shareId).length

async function plantedMount(t, { makePath }) {
  const ctx = await freshPeer(t)
  const mountPath = path.join(ctx.tmpDir('owned'), 'Docs')
  makePath(mountPath)
  const mount = { spaceId: 'space1', shareId: 'share1', mountPath, ignore: [], createdAt: Date.now() }
  await createOwnedMount(mount)
  // The probe reports a TRANSITION, so it needs a baseline saying the path was there.
  ctx.root.mounts.lastMountPointStatus.set('owned-folder:' + mount.shareId, true)
  return { ctx, mount }
}

// REGRESSION (FIX-MOUNTPROBE-1: the 60 s probe asked statSync whether ANYTHING existed at the
// mount path while every resume pass asks mountRootAvailable whether a DIRECTORY does. A path
// replaced by a file read present to the probe and absent to the resume, so the folder kept a
// durable 'active' status that nothing could publish into.)
test('REGRESSION (FIX-MOUNTPROBE-1): a mount path replaced by a file reads as gone', async (t) => {
  const { ctx, mount } = await plantedMount(t, {
    makePath: (p) => fs.writeFileSync(p, 'not a directory'),
  })

  await ctx.root.mounts.probeMountPoints()

  const read = await getOwnedMount(mount.spaceId, mount.shareId)
  t.is(read.status, 'mount-point-gone', 'the probe agrees with the resume passes')
  t.is(ctx.root.mounts.lastMountPointStatus.get('owned-folder:' + mount.shareId), false,
    'and the probe baseline records the absence')
})

test('a mount path that is still a directory is left alone', async (t) => {
  const { ctx, mount } = await plantedMount(t, {
    makePath: (p) => fs.mkdirSync(p, { recursive: true }),
  })

  await ctx.root.mounts.probeMountPoints()

  const read = await getOwnedMount(mount.spaceId, mount.shareId)
  t.not(read.status, 'mount-point-gone', 'a healthy mount is not torn down by the probe')
  t.is(ctx.root.mounts.lastMountPointStatus.get('owned-folder:' + mount.shareId), true)
})

// REGRESSION (A.4): the probe's return edge clears the gone fault, and a paused index returns to
// paused rather than being silently resumed by a folder reappearing.
test('REGRESSION (A.4): a paused mount returns to paused when its source comes back', async (t) => {
  const { ctx, mount } = await plantedMount(t, {
    makePath: (p) => fs.mkdirSync(p, { recursive: true }),
  })
  await ctx.root.mounts.pauseIndex(mount.spaceId, mount.shareId)
  t.is((await getOwnedMount(mount.spaceId, mount.shareId)).status, 'paused', 'precondition: paused')

  fs.rmSync(mount.mountPath, { recursive: true, force: true })
  await ctx.root.mounts.probeMountPoints()
  t.is((await getOwnedMount(mount.spaceId, mount.shareId)).status, 'mount-point-gone',
    'the missing source outranks the pause')

  fs.mkdirSync(mount.mountPath, { recursive: true })
  await ctx.root.mounts.probeMountPoints()
  const back = await getOwnedMount(mount.spaceId, mount.shareId)
  t.is(back.status, 'paused', 'and the pause the user set is what it returns to')
  t.ok(back.indexPaused)
  t.absent(ctx.root.mounts.periodicTimers.has(mount.spaceId + ':' + mount.shareId),
    'a returning folder is not a resume, so no cadence is armed')
})

// REGRESSION (FIX-287-2: pauseIndex recorded a durable mount-point-gone with a bare recordFault,
// leaving the probe baseline saying "present". The folder's return was then present→present, the
// probe emitted nothing, and the fault survived every restart after it — boot's paused branch
// re-derives the status from the record, so only an explicit Resume could clear it.)
test('REGRESSION (FIX-287-2): pausing over a missing root records the absence the probe reads', async (t) => {
  const { ctx, mount } = await plantedMount(t, {
    makePath: (p) => fs.mkdirSync(p, { recursive: true }),
  })
  fs.rmSync(mount.mountPath, { recursive: true, force: true })

  const res = await ctx.root.mounts.pauseIndex(mount.spaceId, mount.shareId)

  t.ok(res.mountPointGone, 'the caller is told')
  t.is((await getOwnedMount(mount.spaceId, mount.shareId)).status, 'mount-point-gone', 'and it is durable')
  t.is(ctx.root.mounts.lastMountPointStatus.get('owned-folder:' + mount.shareId), false,
    'recorded where the probe reads it')

  fs.mkdirSync(mount.mountPath, { recursive: true })
  await ctx.root.mounts.probeMountPoints()
  const back = await getOwnedMount(mount.spaceId, mount.shareId)
  t.is(back.status, 'paused', 'so the return clears the fault and restores the pause')
  t.ok(back.indexPaused)
})

// REGRESSION (FIX-287-3: the probe's baseline is "what I last saw", but what the UI shows is what
// was last ANNOUNCED — the durable record. A record already saying mount-point-gone over a path
// that is back must be a transition the probe acts on, whoever wrote that record and whether or
// not this probe saw the departure.)
test('REGRESSION (FIX-287-3): a record that disagrees with the disk is a transition', async (t) => {
  const { ctx, mount } = await plantedMount(t, {
    makePath: (p) => fs.mkdirSync(p, { recursive: true }),
  })
  // Written through the store rather than through handleOwnedMountGone on purpose: the point is
  // that the probe repairs the disagreement without the baseline having been set for it.
  await setOwnedFault(mount.spaceId, mount.shareId, 'mount-point-gone', null)
  ctx.root.mounts.lastMountPointStatus.set('owned-folder:' + mount.shareId, true)
  const before = statusEvents(ctx, mount.shareId)

  await ctx.root.mounts.probeMountPoints()

  t.comment('status events on the disagreement: ' + (statusEvents(ctx, mount.shareId) - before))
  t.ok(statusEvents(ctx, mount.shareId) > before, 'the disagreement is announced')
  t.not((await getOwnedMount(mount.spaceId, mount.shareId)).status, 'mount-point-gone',
    'and reconciled — the path is there, so the record may not keep saying it is not')
  t.is(ctx.root.mounts.lastMountPointStatus.get('owned-folder:' + mount.shareId), true,
    'the baseline follows the disk')
})

// The cost guard the fix is not allowed to break: _announce emits on every call, changed record or
// not, so a probe that stopped short-circuiting would poke the shares scope once per mount per
// minute and make every folder screen refetch on a timer.
test('a probe tick over an unchanged, healthy mount stays silent', async (t) => {
  const { ctx, mount } = await plantedMount(t, {
    makePath: (p) => fs.mkdirSync(p, { recursive: true }),
  })
  await ctx.root.mounts.probeMountPoints()
  const before = statusEvents(ctx, mount.shareId)
  await ctx.root.mounts.probeMountPoints()
  await ctx.root.mounts.probeMountPoints()
  t.is(statusEvents(ctx, mount.shareId), before, 'two further ticks over an unchanged mount emit nothing')
})

// A volume root recorded on a plain folder is what an unmounted volume leaves behind: a folder on
// its parent's device.
async function sharedVolume(t) {
  const ctx = await setupOwnedShare(t, { files: { 'a.mov': 'frames', 'b.mov': 'more' } })
  await runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [])
  await patchOwnedMount(ctx.spaceId, ctx.share.id, { volumeRoot: ctx.mountPath })
  const empty = () => { for (const name of fs.readdirSync(ctx.mountPath)) fs.unlinkSync(path.join(ctx.mountPath, name)) }
  return { ...ctx, empty }
}

test('REGRESSION (unmounted volume that leaves its folder): an empty mount point retires nothing and reads as gone', async (t) => {
  const { root, spaceId, share, mountPath, empty } = await sharedVolume(t)
  empty()

  const res = await runPublishPass(spaceId, share.id, mountPath, [])
  await sweepOwnedPresence()
  await sweepOwnedPresence()
  t.is(res.skipped, 'mount-point-gone', 'the pass does not run')
  t.alike(await listRelPaths(share, spaceId), ['a.mov', 'b.mov'], 'every file stays shared')

  await root.mounts.probeMountPoints()
  t.is((await getOwnedMount(spaceId, share.id)).status, 'mount-point-gone', 'and the folder reads as missing')
})

test('a folder that kept its files while its volume root moved is still shared, and records the new one', async (t) => {
  const { spaceId, share, mountPath } = await sharedVolume(t)

  const res = await runPublishPass(spaceId, share.id, mountPath, [])

  t.absent(res.skipped, 'the pass runs')
  t.not((await getOwnedMount(spaceId, share.id)).volumeRoot, mountPath, 'the stale root is replaced')
})

test('a folder emptied on a volume that is there retires its files', async (t) => {
  const { spaceId, share, mountPath, empty } = await sharedVolume(t)
  await patchOwnedMount(spaceId, share.id, { volumeRoot: null })
  empty()
  await runPublishPass(spaceId, share.id, mountPath, [])
  t.alike(await listRelPaths(share, spaceId), [])
})

test('REGRESSION (a stray file on an unmounted mount point): it does not make the folder read as emptied', async (t) => {
  const { spaceId, share, mountPath, empty } = await sharedVolume(t)
  await runPublishPass(spaceId, share.id, mountPath, [])
  await patchOwnedMount(spaceId, share.id, { volumeRoot: mountPath })
  empty()
  fs.writeFileSync(path.join(mountPath, 'notes.txt'), 'written while the drive was away')

  const res = await runPublishPass(spaceId, share.id, mountPath, [])
  t.is(res.skipped, 'mount-point-gone')
  t.alike(await listRelPaths(share, spaceId), ['a.mov', 'b.mov'])
})

// A drive mounted on a folder inside the shared one. The record a pass makes while it is mounted is
// planted, since a test cannot mount a drive.
async function driveInside(t) {
  const ctx = await setupOwnedShare(t, { files: { 'a.mov': 'frames', 'drive/b.mov': 'more', 'drive/c.mov': 'and more' } })
  await runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [])
  await patchOwnedMount(ctx.spaceId, ctx.share.id, { innerVolumes: [{ dir: 'drive', witnesses: ['drive/b.mov', 'drive/c.mov'] }] })
  const drive = path.join(ctx.mountPath, 'drive')
  const unmount = () => { for (const name of fs.readdirSync(drive)) fs.unlinkSync(path.join(drive, name)) }
  return { ...ctx, drive, unmount }
}

test('REGRESSION (a drive inside a shared folder): its files stay shared while it is not mounted', async (t) => {
  const { spaceId, share, mountPath, unmount } = await driveInside(t)
  unmount()
  fs.unlinkSync(path.join(mountPath, 'a.mov'))
  await runPublishPass(spaceId, share.id, mountPath, [])
  await sweepOwnedPresence()
  await sweepOwnedPresence()
  await runPublishPass(spaceId, share.id, mountPath, [])
  t.alike(await listRelPaths(share, spaceId), ['drive/b.mov', 'drive/c.mov'], 'and a file deleted beside it goes')
})

test('a folder a drive was mounted on, once deleted, takes its files with it', async (t) => {
  const { spaceId, share, mountPath, drive, unmount } = await driveInside(t)
  unmount()
  fs.rmdirSync(drive)
  await runPublishPass(spaceId, share.id, mountPath, [])
  t.alike(await listRelPaths(share, spaceId), ['a.mov'])
})
