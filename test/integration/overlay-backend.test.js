import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { freshPeer } from '../helpers/store.js'
import { createSpace } from '../../src/shared/spaces/space-lifecycle.js'
import { publishShare, generateShareId } from '../../src/shared/shares/shares.js'
import { getLocalPublicKeyHex } from '../../src/shared/spaces/profile.js'
import { createOwnedMount, setOwnedIndexPaused } from '../../src/shared/folders/mount-store.js'
import { runPublishPass } from '../../src/shared/folders/owned-pass.js'
import { getOwnEntry, ownCatalog } from '../../src/shared/shares/own-catalog.js'
import { createCatalogBatch } from '../../src/shared/shares/catalog-writer.js'
import { setRuntimeConfig, getRuntimeConfig } from '../../src/shared/core/runtime-config.js'
import { serveIndex } from '../../src/shared/transfer/overlay/overlay-serve-index.js'
import { getOverlay, initOverlay, teardownOverlay } from '../../src/shared/transfer/overlay/overlay-instance.js'
import { overlayBackend } from '../../src/shared/transfer/overlay/index.js'
import { initOverlayIpc } from '../helpers/overlay-ipc.js'
import { sweepOwnedPresence } from '../../src/shared/transfer/overlay/overlay-maintenance.js'
import { makeServable } from '../../src/shared/transfer/overlay/serve-registration.js'
import { until as pollUntil } from '../helpers/bare-poll.js'

// Drive the overlay adapter's OWNER side against one fresh data layer. The
// consumer fetch (two-peer) is validated in the flow tier (A6). The defining
// property asserted here: publishing copies NO bytes into a core — the overlay
// serves straight from the user's source file on disk.
// Bounded settle for an in-process event. No scaled(): test/helpers/timing.js reads process.env,
// which Bare does not provide. The assertion that follows is what fails, never this wait.
const until = (pred, ms = 5000) => pollUntil(pred, ms, { interval: 10 })

async function setup(t, { files = {} } = {}) {
  const ctx = await freshPeer(t)
  const space = await createSpace('Aurora')
  const share = {
    id: generateShareId(),
    type: 'owned-folder',
    name: 'Vault',
    contentMode: 'overlay',
    owner: getLocalPublicKeyHex(),
    createdAt: Date.now(),
  }
  await publishShare(space.spaceId, share)
  const mountPath = ctx.tmpDir('mount')
  await createOwnedMount({ spaceId: space.spaceId, shareId: share.id, mountPath, ignore: [], createdAt: Date.now() })
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(mountPath, ...rel.split('/'))
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, contents)
  }
  initOverlayIpc(ctx.fake.ipc)
  serveIndex.reset()
  await initOverlay()
  t.teardown(async () => {
    serveIndex.reset()
    await teardownOverlay()
  })
  return { ...ctx, spaceId: space.spaceId, share, mountPath }
}

test('publishAdd advertises a hash and serves straight from the source file', async (t) => {
  const ctx = await setup(t, { files: { 'docs/a.txt': 'hello overlay' } })
  const abs = path.join(ctx.mountPath, 'docs', 'a.txt')

  const changed = await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'docs/a.txt', abs)
  t.ok(changed, 'publishAdd reports a change')

  const entry = await getOwnEntry(ctx.spaceId, ctx.share.id, 'docs/a.txt')
  t.ok(entry, 'catalog has the entry')
  t.ok(entry.contentHash, 'contentHash backfilled after hashing (advertise-first)')
  t.ok(serveIndex.has(entry.contentHash), 'hash registered in the serve index')
  t.alike([...serveIndex.spacesFor(entry.contentHash)], [ctx.spaceId])

  // Black-box proof of "no second copy": a local fetch resolves to the SOURCE
  // path, not a core/blob copy, and the bytes match.
  const got = await getOverlay().fetchFile(entry.contentHash, {})
  t.ok(got?.local, 'file is servable locally')
  t.is(got.destPath, abs, 'serves straight from the source file (no copy made)')
  t.is(fs.readFileSync(got.destPath).toString(), 'hello overlay', 'bytes match the source')
})

test('REGRESSION (FIX-2: a folder publish failure reverts the half-advertised entry — parity with loose)', async (t) => {
  // publishContent (shared by loose + folder) advertises contentHash:null before the
  // hash; a failed hash (e.g. the >15 MiB chunk-map BAD_ARGUMENT) must not leave the
  // folder catalog with a stuck "preparing" entry.
  const ctx = await setup(t, { files: { 'docs/big.txt': 'x'.repeat(2048) } })
  const abs = path.join(ctx.mountPath, 'docs', 'big.txt')

  const overlay = getOverlay()
  const realPrepare = overlay.prepareForServe.bind(overlay)
  overlay.prepareForServe = async () => {
    const e = new Error('Appended block exceeds the maximum suggested block size')
    e.code = 'BAD_ARGUMENT'
    throw e
  }
  t.teardown(() => { overlay.prepareForServe = realPrepare })

  await t.exception(overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'docs/big.txt', abs), /maximum suggested block size/, 'the publish error propagates')
  t.absent(await getOwnEntry(ctx.spaceId, ctx.share.id, 'docs/big.txt'), 'no stuck "preparing" entry — the folder publish reverted, same as loose')
})

test('REGRESSION (FIX-2: a failed folder RE-publish keeps the prior version, not a tombstone)', async (t) => {
  const ctx = await setup(t, { files: { 'a.txt': 'v1' } })
  const abs = path.join(ctx.mountPath, 'a.txt')
  await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'a.txt', abs)
  const v1 = (await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt')).contentHash
  t.ok(v1, 'v1 published')

  // Change the file so the next publish re-hashes, then make that re-hash fail.
  fs.writeFileSync(abs, 'v2 is longer')
  const future = new Date(Date.now() + 5000)
  fs.utimesSync(abs, future, future)
  const overlay = getOverlay()
  const realPrepare = overlay.prepareForServe.bind(overlay)
  overlay.prepareForServe = async () => { throw new Error('re-hash boom') }
  t.teardown(() => { overlay.prepareForServe = realPrepare })

  await t.exception(overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'a.txt', abs), /re-hash boom/)
  t.is((await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt'))?.contentHash, v1, 'the prior version stays advertised — not tombstoned, not stuck null')
})

test('REGRESSION (FIX: a folder file is not tombstoned on a single presence-sweep miss — atomic-save guard, parity with loose)', async (t) => {
  // The loose sweep confirms-gone-twice so an editor atomic-save (rename-over /
  // delete+recreate) doesn't transiently tombstone a healthy file and cascade the
  // deletion to mirror peers. The folder sweep must do the same.
  const ctx = await setup(t, { files: { 'a.txt': 'data' } })
  const abs = path.join(ctx.mountPath, 'a.txt')
  await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'a.txt', abs)
  t.ok(await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt'), 'published')

  fs.unlinkSync(abs) // source gone (could be a transient atomic-save window)
  await sweepOwnedPresence()
  t.ok(await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt'), 'a single miss only arms — not tombstoned')

  await sweepOwnedPresence()
  t.absent(await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt'), 'a second consecutive miss reclaims it')
})

test('REGRESSION (FIX-PI1-4: an owned-folder file gone from disk is retired through the publish lane)', async (t) => {
  // The sweep used to write the tombstone itself, bypassing the lane the owner's every other
  // publish and retire goes through — and with it the runner's own presence re-confirmation, the
  // space's catalog batch, and the gates below. Index-paused is the one that discriminates: a
  // direct write does not care about it, a lane item is skipped by it.
  const ctx = await setup(t, { files: { 'a.txt': 'data' } })
  const abs = path.join(ctx.mountPath, 'a.txt')
  await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'a.txt', abs)

  await setOwnedIndexPaused(ctx.spaceId, ctx.share.id, true)
  fs.unlinkSync(abs)
  await sweepOwnedPresence()
  await sweepOwnedPresence()
  t.ok(await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt'),
    'a paused index publishes no deletions — the reclaim went through the lane and the lane declined it')

  await setOwnedIndexPaused(ctx.spaceId, ctx.share.id, false)
  await sweepOwnedPresence()
  await sweepOwnedPresence()
  t.absent(await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt'), 'and once the index resumes, the same lane retires it')
})

test('FIX: a folder file that reappears between sweeps (atomic save) is never tombstoned', async (t) => {
  const ctx = await setup(t, { files: { 'a.txt': 'data' } })
  const abs = path.join(ctx.mountPath, 'a.txt')
  await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'a.txt', abs)

  fs.unlinkSync(abs)            // brief absence (atomic save in progress)
  await sweepOwnedPresence() // arms
  fs.writeFileSync(abs, 'data') // back before the next sweep
  await sweepOwnedPresence() // disarms on presence — must NOT tombstone

  t.ok(await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt'), 'reappeared file is not tombstoned')
})

// Counts every listing of `dir`, blocking or not, until the returned stop() is called.
function countListings(dir) {
  const real = { sync: fs.readdirSync, async: fs.promises.readdir }
  let count = 0
  const counted = (fn) => (target, ...rest) => {
    if (target === dir) count++
    return fn(target, ...rest)
  }
  fs.readdirSync = counted(real.sync)
  fs.promises.readdir = counted(real.async)
  return () => {
    fs.readdirSync = real.sync
    fs.promises.readdir = real.async
    return count
  }
}

test('REGRESSION (FIX-SWEEP-LISTING: the presence sweep listed a folder once per file in it)', async (t) => {
  const names = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']
  const ctx = await setup(t, { files: Object.fromEntries(names.map((name) => ['album/' + name, name])) })
  const album = path.join(ctx.mountPath, 'album')
  for (const name of names) await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'album/' + name, path.join(album, name))

  const stop = countListings(album)
  t.teardown(stop)
  await sweepOwnedPresence()
  t.is(stop(), 1, 'one listing answers for every file of the folder')
  for (const name of names) t.ok(await getOwnEntry(ctx.spaceId, ctx.share.id, 'album/' + name), name + ' stays shared')
})

test('the presence sweep takes a fresh folder listing on every pass', async (t) => {
  const ctx = await setup(t, { files: { 'a.txt': 'data', 'b.txt': 'data' } })
  for (const name of ['a.txt', 'b.txt']) await overlayBackend.publishAdd(ctx.spaceId, ctx.share, name, path.join(ctx.mountPath, name))

  await sweepOwnedPresence()
  fs.unlinkSync(path.join(ctx.mountPath, 'a.txt'))
  await sweepOwnedPresence()
  await sweepOwnedPresence()

  t.absent(await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt'), 'a file deleted after an earlier pass is seen as gone and retired')
  t.ok(await getOwnEntry(ctx.spaceId, ctx.share.id, 'b.txt'), 'its neighbour in the same folder stays')
})

test('publishAdd is a no-op for an unchanged, already-hashed file', async (t) => {
  const ctx = await setup(t, { files: { 'a.txt': 'data' } })
  const abs = path.join(ctx.mountPath, 'a.txt')
  await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'a.txt', abs)
  const again = await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'a.txt', abs)
  t.absent(again, 'second publishAdd reports no change')
})

test('publishAdd re-hashes a changed file (new hash advertised)', async (t) => {
  const ctx = await setup(t, { files: { 'a.txt': 'v1' } })
  const abs = path.join(ctx.mountPath, 'a.txt')
  await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'a.txt', abs)
  const h1 = (await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt')).contentHash

  // Change the bytes (and bump mtime so the size/mtime guard sees a change).
  fs.writeFileSync(abs, 'v2 is longer')
  const future = new Date(Date.now() + 5000)
  fs.utimesSync(abs, future, future)
  const changed = await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'a.txt', abs)
  t.ok(changed, 'changed file reports a change')
  const h2 = (await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt')).contentHash
  t.not(h1, h2, 'a new contentHash is advertised')
  t.ok(serveIndex.has(h2), 'new hash servable')
})

test('listOwn returns advertised entries with their hashes', async (t) => {
  const ctx = await setup(t, { files: { 'a.txt': 'one', 'b.txt': 'two' } })
  await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'a.txt', path.join(ctx.mountPath, 'a.txt'))
  await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'b.txt', path.join(ctx.mountPath, 'b.txt'))
  const { entries: own } = await overlayBackend.listOwn(ctx.spaceId, ctx.share.id)
  t.is(own.length, 2)
  t.ok(own.every((e) => e.contentHash), 'every entry has a hash')
})

test('scan advertises all on-disk files and tombstones removed ones', async (t) => {
  const ctx = await setup(t, { files: { 'a.txt': 'one', 'b.txt': 'two' } })
  const r1 = await runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [])
  t.is(r1.uploaded, 2, 'both files advertised')
  t.is(r1.totalOnDisk, 2)

  fs.unlinkSync(path.join(ctx.mountPath, 'a.txt'))
  const r2 = await runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [])
  t.is(r2.deleted, 1, 'tombstoned the removed file')
  const { entries: own } = await overlayBackend.listOwn(ctx.spaceId, ctx.share.id)
  t.is(own.length, 1)
  t.is(own[0].relPath, 'b.txt')
})

test('REGRESSION (FIX-2: scan isolation): one erroring file does not abort the scan or skip tombstones', async (t) => {
  const ctx = await setup(t, { files: { 'a.txt': 'one', 'b.txt': 'two', 'gone.txt': 'three' } })
  const r1 = await runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [])
  t.is(r1.uploaded, 3, 'all three advertised on the first pass')

  // Remove one file (must be tombstoned) AND make one still-present file throw during
  // prepare (a perms flap / IO error mid-loop). Pre-fix the throw escapes the loop, so
  // the tombstone pass never runs and gone.txt stays advertised. a.txt is mutated so the
  // scan re-prepares it (publishContent skips prepareForServe for unchanged files).
  fs.unlinkSync(path.join(ctx.mountPath, 'gone.txt'))
  fs.writeFileSync(path.join(ctx.mountPath, 'a.txt'), 'one changed')
  const overlay = getOverlay()
  const realPrepare = overlay.prepareForServe.bind(overlay)
  overlay.prepareForServe = async (diskPath, opts) => {
    if (diskPath.endsWith('a.txt')) throw new Error('boom: a.txt unreadable')
    return realPrepare(diskPath, opts)
  }
  t.teardown(() => { overlay.prepareForServe = realPrepare })

  const r2 = await runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [])
  t.is(r2.deleted, 1, 'tombstone pass still ran despite the mid-loop throw')

  const { entries: own } = await overlayBackend.listOwn(ctx.spaceId, ctx.share.id)
  const paths = own.map((e) => e.relPath).sort()
  t.alike(paths, ['a.txt', 'b.txt'], 'gone.txt tombstoned; a.txt kept (prior version) and b.txt intact')
})

test('REGRESSION (FIX-3b): makeServable does not add a serve-index claim when registerFile reports the source vanished', async (t) => {
  const ctx = await setup(t, { files: { 'a.txt': 'hi' } })
  const overlay = getOverlay()
  const realRF = overlay.registerFile.bind(overlay)
  overlay.registerFile = async () => null // source vanished between hash and register
  t.teardown(() => { overlay.registerFile = realRF })

  await makeServable({ spaceId: ctx.spaceId, shareId: ctx.share.id, relPath: 'a.txt', absPath: path.join(ctx.mountPath, 'a.txt'), contentHash: 'deadbeefhash', size: 2 })
  t.absent(serveIndex.has('deadbeefhash'), 'no serve-gate claim for a hash the overlay never registered')
})

test('publishDelete tombstones and drops the serve-index claim', async (t) => {
  const ctx = await setup(t, { files: { 'a.txt': 'data' } })
  const abs = path.join(ctx.mountPath, 'a.txt')
  await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'a.txt', abs)
  const entry = await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt')
  t.ok(serveIndex.has(entry.contentHash))

  await overlayBackend.publishDelete(ctx.spaceId, ctx.share, 'a.txt')
  t.absent(await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt'), 'catalog entry tombstoned')
  t.absent(serveIndex.has(entry.contentHash), 'serve-index claim dropped')
})

test('a batched publishDelete evicts after the flush lands, not before', async (t) => {
  const ctx = await setup(t, { files: { 'a.txt': 'data' } })
  await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'a.txt', path.join(ctx.mountPath, 'a.txt'))
  const entry = await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt')
  const catalog = createCatalogBatch(ctx.spaceId, { flushMs: 60_000 })
  t.teardown(() => catalog.close())

  await overlayBackend.publishDelete(ctx.spaceId, ctx.share, 'a.txt', { catalog })
  t.ok(serveIndex.has(entry.contentHash), 'still servable while the tombstone is only staged')
  await catalog.flush()
  await pollUntil(() => !serveIndex.has(entry.contentHash), 5000)
  t.absent(await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt'), 'the tombstone landed')
  t.absent(serveIndex.has(entry.contentHash), 'the claim is dropped once it has')
})

// Content-addressed dedup (R3): two identical files share one content hash, and
// the serve index refcounts by path — so deleting one of them must NOT revoke
// serve for the other (the bug a space-granular index would have).
test('dedup: two identical files share one hash; deleting one keeps the other servable', async (t) => {
  const ctx = await setup(t, { files: { 'a.txt': 'same exact bytes', 'copy/a.txt': 'same exact bytes' } })
  await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'a.txt', path.join(ctx.mountPath, 'a.txt'))
  await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'copy/a.txt', path.join(ctx.mountPath, 'copy', 'a.txt'))

  const e1 = await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt')
  const e2 = await getOwnEntry(ctx.spaceId, ctx.share.id, 'copy/a.txt')
  t.is(e1.contentHash, e2.contentHash, 'identical bytes → identical content hash (dedup)')
  t.ok(serveIndex.has(e1.contentHash))

  // Delete one path — the hash must stay servable for the other (this is the fix).
  await overlayBackend.publishDelete(ctx.spaceId, ctx.share, 'a.txt')
  t.ok(serveIndex.has(e1.contentHash), 'hash still servable after deleting one of two identical paths')
  const got = await getOverlay().fetchFile(e1.contentHash, {})
  t.ok(got?.local, 'still fetchable from the remaining copy')
  t.is(fs.readFileSync(got.destPath).toString(), 'same exact bytes', 'bytes intact')

  // Delete the other — now the hash is forgotten.
  await overlayBackend.publishDelete(ctx.spaceId, ctx.share, 'copy/a.txt')
  t.absent(serveIndex.has(e1.contentHash), 'forgotten once both identical paths are deleted')
})

test('REGRESSION (a copy took its original down): deleting or editing the last registered copy leaves the original served', async (t) => {
  for (const change of ['delete', 'edit']) {
    const ctx = await setup(t, { files: { 'a.txt': 'same exact bytes', 'copy.txt': 'same exact bytes' } })
    const original = path.join(ctx.mountPath, 'a.txt')
    const copy = path.join(ctx.mountPath, 'copy.txt')
    await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'a.txt', original)
    await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'copy.txt', copy)
    const { contentHash } = await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt')

    if (change === 'delete') {
      fs.unlinkSync(copy)
      await overlayBackend.publishDelete(ctx.spaceId, ctx.share, 'copy.txt')
    } else {
      fs.writeFileSync(copy, 'a longer text of its own')
      await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'copy.txt', copy)
      const edited = await getOwnEntry(ctx.spaceId, ctx.share.id, 'copy.txt')
      t.not(edited.contentHash, contentHash, 'precondition: the copy has a hash of its own')
      t.ok(serveIndex.has(edited.contentHash), 'the edited copy is servable')
      t.alike(serveIndex.refsFor(contentHash).map((r) => r.relPath), ['a.txt'], 'and no longer claims the old hash')
    }

    const got = await getOverlay().fetchFile(contentHash, {})
    t.is(got?.destPath, original, `${change}: the hash is served from the original`)
  }
})

// The owner must be refreshed at advertise-time (the row it can already see), not only
// after the slow hash — so it tracks the consumer instead of lagging a whole
// scan behind. Deterministic proof: the share-files-updated refresh is emitted
// before the first hashing-progress event.
//
// REGRESSION (FIX-PREP2 + FIX-PREP5): that hashing progress is the OWNER's own — phase
// 'publishing', the side of the channel that says "I am adding this", never the consumer's
// 'preparing' — and it is terminated by a `done` frame, or the bar it raised outlives the hash.
test('owner refresh fires at advertise-time, before its own publishing progress', async (t) => {
  const ctx = await setup(t, { files: { 'a.txt': 'advertise before hashing' } })
  await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'a.txt', path.join(ctx.mountPath, 'a.txt'))

  const order = ctx.fake.events.map((e) => e.type)
  const decorations = ctx.fake.events.filter((e) => e.type === 'event:decoration')
  const firstUpdated = order.indexOf('event:share-files-updated')
  const firstPublish = ctx.fake.events.findIndex((e) => e.type === 'event:decoration' && e.payload.phase === 'publishing')
  t.ok(firstUpdated >= 0, 'owner received a share-files-updated refresh')
  t.ok(firstPublish >= 0, 'hashing emitted a publishing decoration')
  t.ok(firstUpdated < firstPublish, 'refresh fired before hashing — owner sees the adding row at advertise-time')
  t.absent(decorations.some((e) => e.payload.phase === 'preparing'),
    "the owner never paints itself the consumer's waiting phase")
  t.ok(decorations.at(-1)?.payload.done === true, 'the bar is terminated when the hash lands')
})

// REGRESSION (FIX-OWN-APPEND): the same promise, for the BULK path. A bulk publish stages its
// advertise in the space's catalog batch, so the advertise-time refresh above announces a row that
// is not readable yet — and nothing fires again until the item settles, which for a multi-GB hash
// is minutes. So the owner's own folder sat on a pre-flush snapshot while every member, level-
// triggered by that same catalog's append, already showed the indexing row. The owner now watches
// its own catalog too: the write that lands announces itself, share-axis wildcard (no shareId,
// since one catalog backs every share in the space).
test('REGRESSION (FIX-OWN-APPEND): a batched publish refreshes the owner once its write lands', async (t) => {
  const ctx = await setup(t, { files: { 'a.txt': 'staged, not yet flushed' } })
  // Hold the flush window open: this test is about the gap between staging and landing, and a
  // background flush firing mid-assertion would close it for the wrong reason.
  const cfg = getRuntimeConfig()
  setRuntimeConfig({ ...cfg, catalogFlushMs: 60000, catalogFlushMaxOps: 1000 })
  t.teardown(() => setRuntimeConfig(cfg))

  const bee = await ownCatalog(ctx.spaceId)
  // The share-pinned refreshes are the publish call sites; only the catalog watcher emits without a
  // shareId, so the wildcard is what tells the new signal apart from the ones that already fired.
  // Scoped to THIS space: the module-global sharesRefresh coalescer outlives a test, and its
  // trailing fire resolves ipcRef when it fires — so a neighbouring test's pending fire can land in
  // this one's events. The spaceId is what tells them apart.
  const mine = (e) => e.type === 'event:share-files-updated' && e.payload.shareId === undefined && e.payload.spaceId === ctx.spaceId
  const landed = () => ctx.fake.events.filter(mine)
  const lengthAtLanded = []
  const emit = ctx.fake.ipc.emit
  ctx.fake.ipc.emit = (type, payload) => {
    if (mine({ type, payload })) lengthAtLanded.push(bee.core.length)
    emit(type, payload)
  }
  t.teardown(() => { ctx.fake.ipc.emit = emit })

  const catalog = createCatalogBatch(ctx.spaceId)
  await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'a.txt', path.join(ctx.mountPath, 'a.txt'), { catalog })

  t.ok(ctx.fake.emitted('event:share-files-updated').length > 0, 'the publish announced itself at advertise-time')
  t.absent(await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt'),
    'but the row it announced is not readable yet — the write is still staged in the batch')
  t.is(landed().length, 0, 'and nothing has announced a landed write')

  await catalog.flush()
  await until(() => landed().length > 0)
  t.ok(landed().length > 0, 'the landed write announces itself')
  t.ok(await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt'), 'and by then the row is readable')
  // The level-trigger property, stated as the thing that cannot happen: an announcement rides an
  // append, so it can never run ahead of the write the way the advertise-time touch does.
  t.ok(lengthAtLanded[0] > 0, 'the announcement could not precede the write that caused it')
  // A first flush appends the bee header AND the data block, and the 250 ms coalescer answers the
  // first with its leading edge; the trailing edge is what carries the rest. Settled, the owner has
  // been told about every landed write.
  await until(() => lengthAtLanded[lengthAtLanded.length - 1] === bee.core.length)
  t.is(lengthAtLanded[lengthAtLanded.length - 1], bee.core.length, 'settled, the owner saw every write landed')
})

// The whole-file integrity verify (now STREAMED so a multi-GB file is checked
// without buffering it) must still reject bytes that don't hash to the requested
// content hash. Tamper the source on disk WITHOUT re-publishing: the serve index
// still maps the old hash to this path, so the local-hit verify is what catches
// the mismatch — it must refuse to serve the stale bytes.
test('streaming verify rejects a source whose bytes no longer match the content hash', async (t) => {
  const ctx = await setup(t, { files: { 'a.txt': 'the original, registered bytes' } })
  const abs = path.join(ctx.mountPath, 'a.txt')
  await overlayBackend.publishAdd(ctx.spaceId, ctx.share, 'a.txt', abs)
  const entry = await getOwnEntry(ctx.spaceId, ctx.share.id, 'a.txt')
  t.ok(serveIndex.has(entry.contentHash), 'precondition: hash is servable')

  fs.writeFileSync(abs, 'tampered — different length and different bytes entirely')

  // No peers in this single-peer setup, so a refused local hit falls through to a
  // (bounded) peer wait and returns null — proving the verify did NOT serve the
  // mismatched bytes.
  const got = await getOverlay().fetchFile(entry.contentHash, { peerWaitMs: 50 })
  t.is(got, null, 'streamed whole-file verify rejected the mismatched source')
})
