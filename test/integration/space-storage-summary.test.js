import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import b4a from 'b4a'
import Hyperbee from 'hyperbee'
import { freshPeer } from '../helpers/store.js'
import { makePeer, replicate, waitFor } from '../helpers/peer-bee.js'
import { scaled } from '../helpers/bare-timing.js'
import { mutateMembers } from '../../src/shared/spaces/space.js'
import { createSpace } from '../../src/shared/spaces/space-lifecycle.js'
import { initDownloads, markVerified, listVerifiedRecordsForShare, forgetMirrorVerified } from '../../src/shared/transfer/files.js'
import { addFile } from '../../src/shared/transfer/file-listing.js'
import { initPendingTransfers } from '../../src/shared/transfer/pending-transfers.js'
import { publishShare, tombstoneShare, generateShareId } from '../../src/shared/shares/shares.js'
import { listSharesForSpace } from '../../src/shared/shares/share-registry.js'
import { fileKey } from '../../src/shared/shares/catalog-keys.js'
import { advertise, tombstone, setMaterializedHash, ownCatalog, purgeOwnCatalog } from '../../src/shared/shares/own-catalog.js'
import { collectPeerShare } from '../../src/shared/shares/peer-catalog.js'
import { getLocalPublicKeyHex } from '../../src/shared/spaces/profile.js'
import { getStore } from '../../src/shared/core/store.js'
import { getRuntimeConfig, setRuntimeConfig } from '../../src/shared/core/runtime-config.js'
import { initOverlay, teardownOverlay } from '../../src/shared/transfer/overlay/overlay-instance.js'
import { initOverlayIpc } from '../helpers/overlay-ipc.js'
import { createForeignMount, patchForeignMount, deleteForeignMount } from '../../src/shared/folders/mount-store.js'
import { spaceStorageSummary } from '../../src/shared/storage/space-storage.js'
import { overlayBackend } from '../../src/shared/transfer/overlay/index.js'
import { isMirrorRecord } from '../../src/shared/transfer/verified-copy.js'
import { relKeyEscapes } from '../../src/shared/folders/path-keys.js'
import { listShareFolder } from '../../src/shared/shares/share-listing.js'
import { presence, resetPresenceLeases } from '../../src/shared/network/presence-leases.js'
import { takeIncompleteListSpaces } from '../../src/shared/transfer/list-deficits.js'

// spaceStorageSummary feeds the space view's storage widget: ONE space-wide
// {totalBytes, onDeviceBytes} across every folder share (owned, mirrored,
// browse-only) plus the loose files. The single-peer-observable guarantees:
// owned folders and own loose files count fully on-device; a browse-only peer
// share counts toward the total but never on-device; a mirrored share counts
// on-device only the files whose hash-verified record still matches the
// owner's advertised content hash (the same predicate the per-row listing
// uses, done in bulk without stat'ing the mirror).

async function setup(t) {
  const ctx = await freshPeer(t)
  await initOverlay()
  initOverlayIpc(ctx.fake.ipc)
  t.teardown(async () => { await teardownOverlay() })
  await initDownloads()
  await initPendingTransfers()
  const space = await createSpace('Aurora')
  return { ...ctx, spaceId: space.spaceId }
}

async function publishOwnFolder(spaceId, name, entries) {
  const shareId = generateShareId()
  await publishShare(spaceId, {
    id: shareId, type: 'owned-folder', name, owner: getLocalPublicKeyHex(),
    spaceId, createdAt: Date.now(), contentMode: 'overlay',
  })
  for (const e of entries) await advertise(spaceId, shareId, e.relPath, { size: e.size, mtime: e.mtime ?? 0, contentHash: e.contentHash ?? null })
  return shareId
}

// A remote owner: its profile bee carries the share record, a second bee the
// catalog entries; both replicate into the local store like a real peer's would.
async function seedRemoteShare(t, ctx, spaceId, entries) {
  const peer = await makePeer(t)
  const shareId = generateShareId()
  const catalogCore = peer.store.get({ name: 'catalog' })
  await catalogCore.ready()
  const catalog = new Hyperbee(catalogCore, { keyEncoding: 'utf-8', valueEncoding: 'json' })
  for (const e of entries) await catalog.put(fileKey(shareId, e.relPath), { size: e.size, mtime: e.mtime ?? 0, contentHash: e.contentHash ?? null })
  await peer.bee.put('caps/folder-shares', true)
  await peer.bee.put('share/' + spaceId + '/' + shareId, {
    id: shareId, type: 'owned-folder', name: 'Remote', createdAt: 1,
    contentMode: 'overlay', catalogKey: b4a.toString(catalogCore.key, 'hex'),
  })
  const link = replicate(peer.store, getStore(), t)
  await mutateMembers(spaceId, () => [{ publicKey: peer.key, driveKey: null, displayName: 'Owner' }])
  await waitFor(async () => (await listSharesForSpace(spaceId)).some((s) => s.id === shareId))
  return { shareId, ownerKey: peer.key, catalogKeyHex: b4a.toString(catalogCore.key, 'hex'), peer, catalog, link }
}

test('owned folders and own loose files count fully, in total and on-device', async (t) => {
  const ctx = await setup(t)
  await publishOwnFolder(ctx.spaceId, 'Docs', [
    { relPath: 'a.bin', size: 100, contentHash: 'ha' },
    { relPath: 'sub/b.bin', size: 200, contentHash: 'hb' },
  ])
  const src = path.join(ctx.tmpDir('src'), 'loose.txt')
  fs.writeFileSync(src, 'loose content') // 13 bytes
  await addFile(ctx.spaceId, src, 'loose.txt')

  const s = await spaceStorageSummary(ctx.spaceId)
  t.is(s.totalBytes, 313, 'total = folder bytes + loose bytes')
  t.is(s.onDeviceBytes, 313, 'own content is fully on this device')
})

test('a browse-only peer share counts toward the total but not on-device', async (t) => {
  const ctx = await setup(t)
  await seedRemoteShare(t, ctx, ctx.spaceId, [
    { relPath: 'x.bin', size: 50, contentHash: 'hx' },
    { relPath: 'y.bin', size: 70, contentHash: 'hy' },
  ])

  const s = await spaceStorageSummary(ctx.spaceId)
  t.is(s.totalBytes, 120, 'peer share bytes count toward the space total')
  t.is(s.onDeviceBytes, 0, 'nothing materialized → nothing on-device')
})

test('a mirrored share counts only hash-verified files on-device; a stale hash does not', async (t) => {
  const ctx = await setup(t)
  const { shareId, ownerKey } = await seedRemoteShare(t, ctx, ctx.spaceId, [
    { relPath: 'a.bin', size: 10, contentHash: 'ha' },
    { relPath: 'b.bin', size: 20, contentHash: 'hb' },
    { relPath: 'c.bin', size: 30, contentHash: 'hc' },
  ])
  await createForeignMount({
    spaceId: ctx.spaceId, shareId, ownerKey, mountPath: ctx.tmpDir('mirror'),
    enabled: true, status: 'active', syncedPaths: [], renamedPaths: {},
  })
  // a.bin materialized + verified against the current hash; b.bin's record is
  // stale (the owner re-published under a new hash) → must NOT count; c.bin
  // never landed in the mirror: its record is a download's, of a copy in another folder.
  await markVerified(ctx.spaceId, shareId + '|a.bin', 'ha')
  await markVerified(ctx.spaceId, shareId + '|b.bin', 'OLD')
  await markVerified(ctx.spaceId, shareId + '|c.bin', 'hc', { local: '/Users/me/Downloads/c.bin' })

  const s = await spaceStorageSummary(ctx.spaceId)
  t.is(s.totalBytes, 60, 'the whole share counts toward the space total')
  t.is(s.onDeviceBytes, 10, 'only the still-current verified file counts on-device')
})

test('summary spans share kinds: owned + mirrored + loose in one number', async (t) => {
  const ctx = await setup(t)
  const { shareId, ownerKey } = await seedRemoteShare(t, ctx, ctx.spaceId, [
    { relPath: 'm.bin', size: 40, contentHash: 'hm' },
    { relPath: 'n.bin', size: 60, contentHash: 'hn' },
  ])
  await createForeignMount({
    spaceId: ctx.spaceId, shareId, ownerKey, mountPath: ctx.tmpDir('mirror'),
    enabled: true, status: 'active', syncedPaths: [], renamedPaths: {},
  })
  await markVerified(ctx.spaceId, shareId + '|m.bin', 'hm')
  await publishOwnFolder(ctx.spaceId, 'Mine', [{ relPath: 'own.bin', size: 5, contentHash: 'ho' }])

  const s = await spaceStorageSummary(ctx.spaceId)
  t.is(s.totalBytes, 105, 'total sums owned + mirrored shares')
  t.is(s.onDeviceBytes, 45, 'on-device sums owned bytes + the mirrored verified subset')
})

test('an unknown space yields zeros instead of throwing', async (t) => {
  await setup(t)
  const s = await spaceStorageSummary('no-such-space')
  t.alike(s, { totalBytes: 0, onDeviceBytes: 0, complete: true })
})

test('listVerifiedRecordsForShare isolates its share prefix', async (t) => {
  const ctx = await setup(t)
  await markVerified(ctx.spaceId, 'share-one|a.bin', 'ha')
  await markVerified(ctx.spaceId, 'share-one|sub/b.bin', 'hb')
  await markVerified(ctx.spaceId, 'share-two|a.bin', 'other')

  const map = await listVerifiedRecordsForShare(ctx.spaceId, 'share-one')
  t.is(map.size, 2, 'only the requested share is scanned')
  t.is(map.get('a.bin').hash, 'ha')
  t.is(map.get('sub/b.bin').hash, 'hb')
})

test('REGRESSION: a fully-read empty peer catalog is complete=false but stalled=false (no perpetual re-poke)', async (t) => {
  await setup(t)
  // A member who published a catalog key but shared nothing: the catalog core is length 0.
  const peer = await makePeer(t)
  const catalogCore = peer.store.get({ name: 'catalog' })
  await catalogCore.ready()
  replicate(peer.store, getStore(), t)
  const res = await collectPeerShare(b4a.toString(catalogCore.key, 'hex'), generateShareId(), {})
  t.is(res.entries.length, 0, 'nothing to list')
  t.is(res.complete, false, 'still complete=false so the renderer keeps its last good list over an empty read')
  t.is(res.stalled, false, 'a reachable, fully-read empty catalog is NOT stalled — so the tick will not re-poke it forever')
})

test('collectPeerShare onEach sees every entry even at limit=0 (no rows retained)', async (t) => {
  const ctx = await setup(t)
  const { shareId, catalogKeyHex } = await seedRemoteShare(t, ctx, ctx.spaceId, [
    { relPath: 'p.bin', size: 1, contentHash: 'hp' },
    { relPath: 'q.bin', size: 2, contentHash: 'hq' },
    { relPath: 'r.bin', size: 3, contentHash: 'hr' },
  ])
  const seen = []
  const res = await collectPeerShare(catalogKeyHex, shareId, { limit: 0, onEach: (e) => seen.push(e.relPath) })
  t.is(res.entries.length, 0, 'limit=0 retains no rows (the FIX-141 heap bound)')
  t.is(res.total, 3, 'true count intact')
  t.is(res.totalBytes, 6, 'true byte total intact')
  t.alike(seen.sort(), ['p.bin', 'q.bin', 'r.bin'], 'onEach saw every counted entry')
})

// Counts the reads that walk a whole share, by share.
function countWholeReads(t) {
  const reads = []
  const { listOwn, listPeerWithMeta } = overlayBackend
  overlayBackend.listOwn = (spaceId, shareId, ...rest) => { reads.push(shareId); return listOwn(spaceId, shareId, ...rest) }
  overlayBackend.listPeerWithMeta = (spaceId, share, ...rest) => { reads.push(share.id); return listPeerWithMeta(spaceId, share, ...rest) }
  t.teardown(() => Object.assign(overlayBackend, { listOwn, listPeerWithMeta }), { order: -1 })
  return reads
}

const mirrorOf = (ctx, { shareId, ownerKey }) => createForeignMount({
  spaceId: ctx.spaceId, shareId, ownerKey, mountPath: ctx.tmpDir('mirror'),
  enabled: true, status: 'active', syncedPaths: [], renamedPaths: {},
})

// What a whole read of one share counts, worked out from the records alone.
async function countShare(bee, spaceId, shareId, { own, mirrored }) {
  const records = await listVerifiedRecordsForShare(spaceId, shareId)
  const prefix = fileKey(shareId, '')
  let total = 0
  let held = 0
  for await (const { key, value } of bee.createReadStream()) {
    if (!key.startsWith(prefix) || value.deletedAt) continue
    const relPath = key.slice(prefix.length)
    if (relKeyEscapes(relPath) || !Number.isFinite(value.size)) continue
    total += value.size
    const rec = records.get(relPath)
    if (own || (mirrored && value.contentHash && isMirrorRecord(rec) && rec.hash === value.contentHash)) held += value.size
  }
  return [total, held]
}

test('REGRESSION (every folder in the space was read whole on every change): a change is followed, in more folders than the folder screen keeps', async (t) => {
  const ctx = await setup(t)
  const ids = []
  for (let i = 0; i < 12; i++) ids.push(await publishOwnFolder(ctx.spaceId, 'Own ' + i, [{ relPath: 'a.bin', size: 100, contentHash: 'ha' }]))
  const remote = await seedRemoteShare(t, ctx, ctx.spaceId, [{ relPath: 'm.bin', size: 40, contentHash: 'hm' }, { relPath: 'n.bin', size: 60, contentHash: 'hn' }])
  await mirrorOf(ctx, remote)
  const own = { id: ids[0], name: 'Own 0', owner: getLocalPublicKeyHex() }
  await listShareFolder(ctx.spaceId, own, overlayBackend)
  const reads = countWholeReads(t)
  t.alike(await spaceStorageSummary(ctx.spaceId), { totalBytes: 1300, onDeviceBytes: 1200, complete: true })
  t.is(reads.length, 13, 'precondition: the first summary reads each folder whole')
  reads.length = 0

  await advertise(ctx.spaceId, ids[3], 'b.bin', { size: 7, mtime: 0, contentHash: null })
  await tombstone(ctx.spaceId, ids[4], 'a.bin')
  await markVerified(ctx.spaceId, remote.shareId + '|m.bin', 'hm', { local: 'm.bin' })
  t.alike(await spaceStorageSummary(ctx.spaceId), { totalBytes: 1207, onDeviceBytes: 1147, complete: true })
  await remote.catalog.put(fileKey(remote.shareId, 'm.bin'), { size: 45, mtime: 1, contentHash: 'new' })
  t.ok(await waitFor(async () => (await spaceStorageSummary(ctx.spaceId)).totalBytes === 1212), 'the owner\'s change arrives')
  t.is((await spaceStorageSummary(ctx.spaceId)).onDeviceBytes, 1107, 'a copy of the older content is not on this device')
  t.alike(reads, [], 'no folder is read whole again')

  await listShareFolder(ctx.spaceId, own, overlayBackend)
  t.alike(reads, [], 'and the folder screen kept what it had read')
})

test('after many mixed changes the summary counts what the records say, for an own folder and a member\'s', { timeout: scaled(60000) }, async (t) => {
  const ctx = await setup(t)
  const { spaceId } = ctx
  const ownId = await publishOwnFolder(spaceId, 'Mine', [])
  const remote = await seedRemoteShare(t, ctx, spaceId, [{ relPath: 'seed', size: 1, contentHash: 'h0' }])
  const { shareId, catalog } = remote
  const ownBee = await ownCatalog(spaceId)
  const reads = countWholeReads(t)
  // A fixed sequence, so a failure repeats.
  let seed = 7
  const pick = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n }
  const paths = ['a', 'b', 'dir/c', 'dir/d', 'dir/deep/e', '\u00fcml\u00e4ut/f', '../escapes', 'zz']
  const hash = () => [null, 'h1', 'h2', 'h3'][pick(4)]
  let mount = 'none'
  const setMount = async (next) => {
    if (next === 'none' && mount !== 'none') await deleteForeignMount(spaceId, shareId)
    else if (next !== 'none' && mount === 'none') await mirrorOf(ctx, remote)
    if (next !== 'none') await patchForeignMount(spaceId, shareId, { enabled: next === 'on' })
    mount = next
  }
  const steps = [
    async (bee, id, relPath) => { await bee.put(fileKey(id, relPath), { size: pick(1000), mtime: pick(9), contentHash: hash() }) },
    async (bee, id, relPath) => { await bee.put(fileKey(id, relPath), { size: pick(1000), mtime: 1, contentHash: 'h1', deletedAt: 5 }) },
    async (bee, id, relPath) => { await bee.del(fileKey(id, relPath)) },
    async (bee, id, relPath) => { await bee.put(fileKey(id, relPath), { mtime: 1, contentHash: 'h1' }) },
    async (_bee, _id, relPath) => { await markVerified(spaceId, shareId + '|' + relPath, hash() ?? 'h1', { local: pick(4) ? relPath : '/Users/me/Downloads/x' }) },
    async (_bee, _id, relPath) => { await markVerified(spaceId, shareId + '|' + relPath, hash() ?? 'h1', { local: relPath }) },
  ]
  let wrong = 0
  let followed = 0
  for (let round = 0; round < 150; round++) {
    const modeWas = mount
    if (pick(12) === 0) await setMount(['none', 'on', 'on', 'paused'][pick(4)])
    if (pick(40) === 0) await forgetMirrorVerified(spaceId, shareId)
    for (let n = 1 + pick(6); n > 0; n--) {
      const own = pick(2) === 0
      await steps[pick(steps.length)](own ? ownBee : catalog, own ? ownId : shareId, paths[pick(paths.length)])
    }
    const local = getStore().get({ key: catalog.core.key })
    await local.ready()
    if (!await waitFor(() => local.length === catalog.core.length)) t.fail('the member\'s catalog replicated')
    await local.close()
    reads.length = 0
    const got = await spaceStorageSummary(spaceId)
    const [ownTotal, ownHeld] = await countShare(ownBee, spaceId, ownId, { own: true })
    const [peerTotal, peerHeld] = await countShare(catalog, spaceId, shareId, { own: false, mirrored: mount === 'on' })
    if (got.totalBytes !== ownTotal + peerTotal || got.onDeviceBytes !== ownHeld + peerHeld || !got.complete) {
      wrong += 1
      t.comment(`round ${round}: ${JSON.stringify(got)} for ${[ownTotal, ownHeld, peerTotal, peerHeld]}`)
    }
    if (round > 1 && modeWas === mount && reads.length === 0) followed += 1
  }
  t.is(wrong, 0, 'every round counts what a whole read counts')
  t.ok(followed > 100, 'and most rounds were followed, not read whole')
})

test('pausing, unmounting and removing a folder, and one published again under its id, are counted as they are', async (t) => {
  const ctx = await setup(t)
  const { spaceId } = ctx
  const remote = await seedRemoteShare(t, ctx, spaceId, [{ relPath: 'm.bin', size: 40, contentHash: 'hm' }])
  await mirrorOf(ctx, remote)
  await markVerified(spaceId, remote.shareId + '|m.bin', 'hm', { local: 'm.bin' })
  const numbers = async () => { const s = await spaceStorageSummary(spaceId); return [s.totalBytes, s.onDeviceBytes] }
  t.alike(await numbers(), [40, 40])
  await patchForeignMount(spaceId, remote.shareId, { enabled: false })
  t.alike(await numbers(), [40, 0], 'a paused mirror counts nothing as on this device')
  await patchForeignMount(spaceId, remote.shareId, { enabled: true })
  t.alike(await numbers(), [40, 40])
  await deleteForeignMount(spaceId, remote.shareId)
  t.alike(await numbers(), [40, 0], 'and neither does one that is unmounted')

  const ownId = await publishOwnFolder(spaceId, 'Mine', [{ relPath: 'a', size: 5, contentHash: 'ha' }, { relPath: 'b', size: 6, contentHash: 'hb' }])
  t.alike(await numbers(), [51, 11])
  await tombstoneShare(spaceId, ownId)
  await tombstone(spaceId, ownId, 'a')
  t.alike(await numbers(), [40, 0], 'a removed folder counts nowhere')
  await setMaterializedHash(spaceId, ownId, 'b', 'hb2')
  await publishShare(spaceId, { id: ownId, type: 'owned-folder', name: 'Mine', owner: getLocalPublicKeyHex(), spaceId, createdAt: 2, contentMode: 'overlay' })
  t.alike(await numbers(), [46, 6], 'published again, it counts what changed while it was gone')
  await advertise(spaceId, ownId, 'a', { size: 5, mtime: 3, contentHash: 'ha' })
  t.alike(await numbers(), [51, 11], 'a file that was deleted and came back counts once')

  // The new catalog's versions repeat the old one's.
  await purgeOwnCatalog(spaceId)
  await advertise(spaceId, ownId, 'c', { size: 1, mtime: 1, contentHash: 'hc' })
  for (let i = 0; i < 20; i++) await advertise(spaceId, ownId, 'd', { size: 2, mtime: i, contentHash: 'hd' })
  t.alike(await numbers(), [43, 3], 'a catalog started anew is read anew')
})

test('a member\'s folder that moves to another catalog is counted from that one', async (t) => {
  const ctx = await setup(t)
  const { spaceId } = ctx
  const { shareId, peer } = await seedRemoteShare(t, ctx, spaceId, [{ relPath: 'a', size: 1, contentHash: 'ha' }])
  t.is((await spaceStorageSummary(spaceId)).totalBytes, 1)
  // The first read of the new catalog breaks off after one file.
  const saved = getRuntimeConfig()
  t.teardown(() => setRuntimeConfig(saved))
  setRuntimeConfig({ ...saved, testTruncatePeerDrainAfter: 1 })
  const core = peer.store.get({ name: 'catalog-2' })
  await core.ready()
  const next = new Hyperbee(core, { keyEncoding: 'utf-8', valueEncoding: 'json' })
  for (const relPath of ['b', 'c', 'd']) await next.put(fileKey(shareId, relPath), { size: 10, mtime: 0, contentHash: 'h' })
  await peer.bee.put('share/' + spaceId + '/' + shareId, { id: shareId, type: 'owned-folder', name: 'Remote', createdAt: 1, contentMode: 'overlay', catalogKey: b4a.toString(core.key, 'hex') })
  t.ok(await waitFor(async () => (await spaceStorageSummary(spaceId)).totalBytes === 10), 'precondition: part of it is read')
  setRuntimeConfig(saved)
  t.ok(await waitFor(async () => (await spaceStorageSummary(spaceId)).totalBytes === 30), 'the new catalog\'s files, and none of the old one\'s')
  await next.put(fileKey(shareId, 'e'), { size: 5, mtime: 0, contentHash: 'h' })
  t.ok(await waitFor(async () => (await spaceStorageSummary(spaceId)).totalBytes === 35), 'and its changes are followed')
})

test('changes that cannot be followed are read whole, and leave no wrong total behind', async (t) => {
  const ctx = await setup(t)
  const { spaceId } = ctx
  const shareId = await publishOwnFolder(spaceId, 'Mine', [{ relPath: 'a', size: 10, contentHash: 'h' }])
  const bee = await ownCatalog(spaceId)
  const total = async () => (await spaceStorageSummary(spaceId)).totalBytes
  t.is(await total(), 10)
  const reads = countWholeReads(t)

  const batch = bee.batch()
  for (let i = 0; i <= 2000; i++) await batch.put(fileKey(shareId, 'bulk/' + i), { size: 1, mtime: 1, contentHash: 'h' })
  await batch.flush()
  t.alike([await total(), reads.length], [2011, 1], 'more changes than the folder\'s size makes worth following')
  await tombstone(spaceId, shareId, 'bulk/7')
  t.alike([await total(), reads.length], [2010, 1], 'and followed again from there')

  const { ownChanges } = overlayBackend
  t.teardown(() => { overlayBackend.ownChanges = ownChanges }, { order: -1 })
  overlayBackend.ownChanges = async (...args) => { await ownChanges(...args); throw new Error('broken off') }
  await advertise(spaceId, shareId, 'b', { size: 3, mtime: 1 })
  t.alike([await total(), reads.length], [2013, 2], 'a follow that fails')
  const { listOwn } = overlayBackend
  overlayBackend.listOwn = async () => { throw new Error('unreadable') }
  await advertise(spaceId, shareId, 'c', { size: 4, mtime: 1 })
  t.alike(await spaceStorageSummary(spaceId), { totalBytes: 0, onDeviceBytes: 0, complete: false }, 'with nothing readable the folder is skipped, and said to be')
  Object.assign(overlayBackend, { ownChanges, listOwn })
  t.is(await total(), 2017, 'and counted in full once it can be read')

  await Promise.all([
    ...Array.from({ length: 8 }, () => total()),
    ...Array.from({ length: 8 }, (_, i) => advertise(spaceId, shareId, 'new/' + i, { size: 100, mtime: 1 }).then(total)),
  ])
  t.is(await total(), 2817, 'readers that overlap the changes count each once')
})

test('a size no sum can take back is never followed', async (t) => {
  const ctx = await setup(t)
  const { shareId, catalog } = await seedRemoteShare(t, ctx, ctx.spaceId, [{ relPath: 'a', size: 100, contentHash: 'h' }])
  const total = async () => (await spaceStorageSummary(ctx.spaceId)).totalBytes
  t.is(await total(), 100)
  await catalog.put(fileKey(shareId, 'huge'), { size: 1e300, mtime: 1, contentHash: 'h' })
  t.ok(await waitFor(async () => await total() === 1e300))
  await catalog.del(fileKey(shareId, 'huge'))
  t.ok(await waitFor(async () => await total() === 100), 'the other files are still counted once it is gone')

  const most = Number.MAX_SAFE_INTEGER
  for (const relPath of ['x', 'y', 'z']) await catalog.put(fileKey(shareId, relPath), { size: most, mtime: 1, contentHash: 'h' })
  t.ok(await waitFor(async () => await total() > 2.5 * most))
  for (const relPath of ['x', 'y', 'z']) {
    await catalog.del(fileKey(shareId, relPath))
    await total()
  }
  t.ok(await waitFor(async () => await total() === 100), 'nor do sizes whose sum is past counting leave a trace')
})

test('a member who goes away: the last whole count stays, at once, and an announced change not here yet is said to be missing', { timeout: scaled(30000) }, async (t) => {
  const ctx = await setup(t)
  const { spaceId } = ctx
  const saved = getRuntimeConfig()
  t.teardown(() => setRuntimeConfig(saved))
  const holdLoop = setInterval(() => {}, 1000)
  t.teardown(() => clearInterval(holdLoop))
  const { shareId, ownerKey, catalog, peer, link } = await seedRemoteShare(t, ctx, spaceId, [{ relPath: 'a', size: 100, contentHash: 'h' }, { relPath: 'b', size: 20, contentHash: 'h' }])
  presence.mark(ownerKey, spaceId)
  t.teardown(() => resetPresenceLeases())
  t.alike(await spaceStorageSummary(spaceId), { totalBytes: 120, onDeviceBytes: 0, complete: true })
  link.destroy()
  takeIncompleteListSpaces()
  const reads = countWholeReads(t)
  t.alike(await spaceStorageSummary(spaceId), { totalBytes: 120, onDeviceBytes: 0, complete: true }, 'nothing is known to be missing')
  t.alike([reads, takeIncompleteListSpaces()], [[], []], 'the owner is not asked again, and no tick is')

  // The owner's next version is announced and its blocks are not: the length is known here alone.
  setRuntimeConfig({ ...saved, peerReadTimeoutMs: 50 })
  for (let i = 0; i < 15; i++) await catalog.put(fileKey(shareId, 'late/' + i), { size: 1, mtime: 1, contentHash: 'h' })
  const local = getStore().get({ key: catalog.core.key })
  await local.ready()
  const brief = replicate(peer.store, getStore(), t)
  await waitFor(() => local.length === catalog.core.length)
  brief.destroy()
  t.absent(await local.has(0, local.length), 'precondition: the head is here, the change is not')
  t.is((await spaceStorageSummary(spaceId)).complete, false, 'the total says it is partial')
  t.alike(takeIncompleteListSpaces(), [spaceId], 'and the space is flagged for the tick')

  setRuntimeConfig(saved)
  replicate(peer.store, getStore(), t)
  t.ok(await waitFor(async () => { const s = await spaceStorageSummary(spaceId); return s.complete && s.totalBytes === 135 }, scaled(10000)), 'it is whole again once the change arrives')
  await local.close()
})
