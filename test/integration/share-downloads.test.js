import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { freshPeer } from '../helpers/store.js'
import { until } from '../helpers/bare-poll.js'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { createSpace } from '../../src/shared/spaces/space-lifecycle.js'
import { upsertMember } from '../../src/shared/spaces/space.js'
import { putContentKey } from '../../src/shared/spaces/space-keys.js'
import { getLocalPublicKeyHex } from '../../src/shared/spaces/profile.js'
import { createBee } from '../../src/shared/core/store.js'
import { getRuntimeConfig, setRuntimeConfig } from '../../src/shared/core/runtime-config.js'
import { getDownloadDir, setSpaceDownloadRoot, forgetSpaceDownloadRoot } from '../../src/shared/core/paths.js'
import { fileKey } from '../../src/shared/shares/catalog-keys.js'
import { isPeerCatalogWatched } from '../../src/shared/shares/peer-catalog.js'
import { generateShareId, publishShare, tombstoneShare } from '../../src/shared/shares/shares.js'
import { advertise, ownCatalogKeyHex, tombstone } from '../../src/shared/shares/own-catalog.js'
import { CODES } from '../../src/shared/contract/errors.js'
import { markDownloaded } from '../../src/shared/transfer/files.js'
import { initPendingTransfers, recordPending, recordPendingError, getPendingFor, listPendingForSpace, _pendingBeeForTests } from '../../src/shared/transfer/pending-transfers.js'
import { memberWaits } from '../../src/shared/network/share-wait.js'
import { createOverlayDownloadEngine } from '../../src/shared/transfer/overlay/overlay-download.js'
import {
  cancelListingDownloads, cancelShareDownload, downloadChannel, downloadsNotStarted, listPeerWithMeta, requestShareDownload, requestShareDownloads, pauseHandovers, resumeHandovers, setDownloadEngine, watchedCatalogVersion,
} from '../../src/shared/transfer/overlay/share-downloads.js'
import { downloadJob, looseShareFor } from '../../src/shared/transfer/overlay/download-job.js'
import { LOOSE_SHARE_ID, looseTransferIdFor, transferIdFor } from '../../src/shared/transfer/transfer-id.js'

// Loose and folder downloads run through one wrapper and one engine. Every case here runs over both
// kinds: what must differ between them is only what a persisted row, a wire event or the mirror
// already depends on.

const OWNER = 'o'.repeat(64)
const KEY = 'c'.repeat(64)
const HASH = 'a'.repeat(64)
const FOLDER = { id: 'sh1', name: 'Vault', owner: OWNER, catalogKeyEnc: KEY, catalogEpoch: 0 }
const LOOSE = looseShareFor({ publicKey: OWNER, looseCatalogKeyEnc: KEY, looseCatalogEpoch: 0 })

async function setup(t) {
  const ctx = await freshPeer(t)
  await initPendingTransfers()
  const space = await createSpace('Aurora')
  return { ...ctx, spaceId: space.spaceId }
}

function jobFor(ctx, spaceId, share, relPath, pendingKey) {
  const destRoot = ctx.tmpDir('dl')
  return downloadJob({
    spaceId, share, relPath, pendingKey, keyHex: KEY, encrypted: true, epoch: 0,
    entry: { contentHash: HASH, size: 4096, seq: 3 }, finalPath: path.join(destRoot, relPath), destRoot,
  })
}

const keysOf = (row) => Object.keys(row).filter((k) => k !== 'updatedAt').sort()

// PERSISTED: the field set each kind writes. A build owns a row by these fields, so a row written by
// any build is owned by every other one.
test('a started download writes the same row fields per kind as before', async (t) => {
  const ctx = await setup(t)
  const engine = createOverlayDownloadEngine({ ...downloadChannel, isOwnerOnline: () => false })
  const updates = () => ctx.fake.emitted('event:share-files-updated').map((e) => e.payload)

  const before = updates().length
  t.ok((await engine.start(jobFor(ctx, ctx.spaceId, LOOSE, 'a.bin', '/a.bin'))).queued, 'loose: queued while the owner is away')
  t.ok((await engine.start(jobFor(ctx, ctx.spaceId, FOLDER, 'b.bin', '/Vault/b.bin'))).queued, 'folder: queued too')
  t.alike(updates().slice(before), [{ spaceId: ctx.spaceId, shareId: LOOSE_SHARE_ID, cause: 'transfer' }, { spaceId: ctx.spaceId, shareId: 'sh1', cause: 'transfer' }],
    'each start updates its own listing, named by its share id')
  t.is(ctx.fake.emitted('event:files-updated').length, 0, 'and neither pokes every listing in the space')

  const loose = await getPendingFor(ctx.spaceId, '/a.bin')
  t.alike(keysOf(loose), ['bytesTransferred', 'contentHash', 'destDir', 'finalPath', 'inPlace', 'ownerKey', 'relPath', 'shareId', 'sourceSeq', 'total'])
  t.is(loose.inPlace, true)
  t.is(loose.shareId, LOOSE_SHARE_ID)

  const folder = await getPendingFor(ctx.spaceId, '/Vault/b.bin')
  t.alike(keysOf(folder), ['bytesTransferred', 'catalogEpoch', 'catalogKeyEnc', 'contentHash', 'destDir', 'finalPath', 'inPlace', 'overlayShare', 'ownerKey', 'relPath', 'shareId', 'sourceSeq', 'total'])
  t.is(folder.inPlace, false)
  t.is(folder.overlayShare, true)
  t.is(folder.catalogKeyEnc, KEY)
})

test('rows an earlier build wrote are owned and discarded; an unmarked row is left alone', async (t) => {
  const ctx = await setup(t)
  const S = ctx.spaceId
  const dl = ctx.tmpDir('dl')
  const seeded = {
    loose: { key: '/big.bin', id: looseTransferIdFor(S, 'big.bin'), row: { total: 100, shareId: LOOSE_SHARE_ID, relPath: 'big.bin', inPlace: true, ownerKey: OWNER } },
    'loose intent': { key: '/later.bin', id: looseTransferIdFor(S, 'later.bin'), row: { inPlace: true, shareId: LOOSE_SHARE_ID, relPath: 'later.bin', ownerKey: OWNER, total: 0 } },
    folder: {
      key: '/Vault/doc.bin', id: transferIdFor(S, 'sh1', 'doc.bin'),
      row: { total: 100, inPlace: false, ownerKey: OWNER, contentHash: HASH, bytesTransferred: 10, overlayShare: true, shareId: 'sh1', relPath: 'doc.bin', catalogKey: KEY },
    },
    'folder, encrypted catalog': {
      key: '/Vault/enc.bin', id: transferIdFor(S, 'sh1', 'enc.bin'),
      row: { total: 100, inPlace: false, ownerKey: OWNER, contentHash: HASH, bytesTransferred: 10, overlayShare: true, shareId: 'sh1', relPath: 'enc.bin', catalogKeyEnc: KEY, catalogEpoch: 2 },
    },
  }
  for (const [name, { key, row }] of Object.entries(seeded)) {
    const finalPath = path.join(dl, name.replace(/\W/g, '-') + '.bin')
    fs.writeFileSync(finalPath + '.mirall.part', 'partial')
    await recordPending(S, key, { ...row, finalPath })
  }
  const legacyFinal = path.join(dl, 'legacy.bin')
  fs.writeFileSync(legacyFinal + '.mirall.part', 'partial')
  await recordPending(S, '/Old/legacy.bin', { shareId: 'sh9', relPath: 'legacy.bin', ownerKey: OWNER, finalPath: legacyFinal })

  for (const [name, { key, id }] of Object.entries(seeded)) {
    const finalPath = path.join(dl, name.replace(/\W/g, '-') + '.bin')
    t.ok(await cancelShareDownload(id), `${name}: the id resolves its row`)
    t.absent(await getPendingFor(S, key), `${name}: the row is cleared`)
    t.absent(fs.existsSync(finalPath + '.mirall.part'), `${name}: the partial is discarded`)
  }
  t.absent(await cancelShareDownload(transferIdFor(S, 'sh9', 'legacy.bin')), 'an unmarked row is not this engine\'s')
  t.ok(await getPendingFor(S, '/Old/legacy.bin'), 'and it stays')
  t.ok(fs.existsSync(legacyFinal + '.mirall.part'), 'with its partial')
})

test('one reconnect pass resolves both kinds of the owner\'s rows', async (t) => {
  const ctx = await setup(t)
  const resolved = []
  const engine = createOverlayDownloadEngine({
    ...downloadChannel,
    isOwnerOnline: () => true,
    resolvePendingRow: async (spaceId, row) => { resolved.push(row.shareId); return { removed: false, seq: undefined, job: null } },
  })
  const dl = ctx.tmpDir('dl')
  await recordPending(ctx.spaceId, '/a.bin', {
    total: 4096, inPlace: true, ownerKey: OWNER, finalPath: path.join(dl, 'a.bin'), contentHash: HASH, sourceSeq: 3,
    bytesTransferred: 10, shareId: LOOSE_SHARE_ID, relPath: 'a.bin',
  })
  await recordPending(ctx.spaceId, '/Vault/b.bin', {
    total: 4096, inPlace: false, ownerKey: OWNER, finalPath: path.join(dl, 'b.bin'), contentHash: HASH, sourceSeq: 3,
    bytesTransferred: 10, overlayShare: true, shareId: 'sh1', relPath: 'b.bin', catalogKey: KEY,
  })

  await engine.resumeForOwner(OWNER, ctx.spaceId)
  t.ok(await until(() => resolved.length === 2, 2000), 'both rows were resolved')
  t.alike(resolved.sort(), ['__loose__', 'sh1'], 'each by its own share')
})

function stubEngine(t) {
  const calls = { start: 0, clearPauseMarker: [] }
  setDownloadEngine({
    start: async () => { calls.start++; return { transferId: 'stub', finalPath: '/x' } },
    clearPauseMarker: (id) => { calls.clearPauseMarker.push(id) },
    reconcileOnAppend: async () => {},
    activeDests: () => [],
  })
  t.teardown(() => setDownloadEngine(null))
  return calls
}

// The owner's catalog read as a peer's: the own catalog is encrypted under this space's key, which
// this peer holds, so the descriptor resolves it exactly as it would a co-member's.
async function ownAsPeer(ctx) {
  const keyHex = await ownCatalogKeyHex(ctx.spaceId)
  const member = { publicKey: OWNER, displayName: 'Owner', looseCatalogKeyEnc: keyHex }
  const folder = { id: 'sh1', name: 'Vault', owner: OWNER, catalogKeyEnc: keyHex, catalogEpoch: 0 }
  return { keyHex, member, loose: looseShareFor(member), folder }
}

test('a click the catalog cannot answer keeps a loose intent row and nothing for a folder', async (t) => {
  const ctx = await setup(t)
  const { loose, folder } = await ownAsPeer(ctx)
  await advertise(ctx.spaceId, LOOSE_SHARE_ID, 'other.bin', { size: 4, mtime: 1, contentHash: HASH })
  const calls = stubEngine(t)

  t.alike(await requestShareDownload(ctx.spaceId, loose, 'missing.bin'), { queued: true }, 'loose: queued')
  const intent = await getPendingFor(ctx.spaceId, '/missing.bin')
  t.alike({ ...intent, updatedAt: undefined }, { inPlace: true, shareId: LOOSE_SHARE_ID, relPath: 'missing.bin', ownerKey: OWNER, total: 0, destDir: getDownloadDir(ctx.spaceId), updatedAt: undefined },
    'the intent row has the shape an earlier build wrote, plus the folder it lands in')
  t.ok(ctx.fake.emitted('event:share-files-updated').some((e) => e.payload.spaceId === ctx.spaceId && e.payload.shareId === LOOSE_SHARE_ID),
    'and the loose listing is told')
  t.is(ctx.fake.emitted('event:files-updated').length, 0, 'and no other listing')

  t.alike(await requestShareDownload(ctx.spaceId, folder, 'missing.bin'), { queued: true }, 'folder: queued')
  t.absent(await getPendingFor(ctx.spaceId, '/Vault/missing.bin'), 'with no row')

  t.alike(await requestShareDownload(ctx.spaceId, looseShareFor(undefined), 'x.bin'), { queued: true }, 'an unknown member: queued')
  t.absent(await getPendingFor(ctx.spaceId, '/x.bin'), 'with no row')
  t.ok(calls.clearPauseMarker.includes(looseTransferIdFor(ctx.spaceId, 'x.bin')), 'but the pause marker is still retired')
  t.is(calls.start, 0, 'nothing started')
})

// Records every share-wait registered while the test runs, still registering it. `onWait` sees
// each call as it happens.
function spyWaits(t, onWait = () => {}) {
  const calls = []
  const realWait = memberWaits.wait
  memberWaits.wait = (...args) => { calls.push(args); onWait(); return realWait(...args) }
  t.teardown(() => { memberWaits.wait = realWait; memberWaits.clear() })
  return calls
}

test('REGRESSION (FIX-669: a loose intent whose row write fails arms no share-wait and is not queued)', async (t) => {
  const ctx = await setup(t)
  const { loose } = await ownAsPeer(ctx)
  await advertise(ctx.spaceId, LOOSE_SHARE_ID, 'prep.bin', { size: 4, mtime: 1, contentHash: null })
  stubEngine(t)
  const waits = spyWaits(t)
  const bee = _pendingBeeForTests()
  const realPut = bee.put.bind(bee)
  let refused = 0
  bee.put = (key, value, opts) => {
    if (key.endsWith(':/prep.bin')) { refused++; return Promise.reject(new Error('EIO: injected put failure')) }
    return realPut(key, value, opts)
  }
  t.teardown(() => { bee.put = realPut })

  const res = await requestShareDownload(ctx.spaceId, loose, 'prep.bin')
  t.is(refused, 1, 'the click reached the intent write')
  t.absent(await getPendingFor(ctx.spaceId, '/prep.bin'), 'no row was written')
  t.alike(res, { queued: false }, 'the click is not reported as queued')
  t.is(waits.length, 0, 'and no share-wait is armed for a row that does not exist')
})

test('REGRESSION (FIX-669: a click whose pending store is closed arms no share-wait and is not queued)', async (t) => {
  const ctx = await setup(t)
  const { loose } = await ownAsPeer(ctx)
  await advertise(ctx.spaceId, LOOSE_SHARE_ID, 'prep.bin', { size: 4, mtime: 1, contentHash: null })
  stubEngine(t)
  const waits = spyWaits(t)
  await _pendingBeeForTests().close()

  t.alike(await requestShareDownload(ctx.spaceId, loose, 'prep.bin'), { queued: false }, 'the click is not reported as queued')
  t.is(waits.length, 0, 'and no share-wait is armed')
})

test('a preparing loose entry keeps its intent row and arms the row share-wait after it', async (t) => {
  const ctx = await setup(t)
  const { loose } = await ownAsPeer(ctx)
  await advertise(ctx.spaceId, LOOSE_SHARE_ID, 'prep.bin', { size: 4, mtime: 1, contentHash: null })
  stubEngine(t)
  let rowAtWait = 'unseen'
  const waits = spyWaits(t, () => { rowAtWait = written })
  const bee = _pendingBeeForTests()
  const realPut = bee.put.bind(bee)
  let written = false
  bee.put = async (key, value, opts) => {
    const res = await realPut(key, value, opts)
    if (key.endsWith(':/prep.bin')) written = true
    return res
  }
  t.teardown(() => { bee.put = realPut })

  t.alike(await requestShareDownload(ctx.spaceId, loose, 'prep.bin'), { queued: true })
  t.ok(await getPendingFor(ctx.spaceId, '/prep.bin'), 'the intent row is written')
  t.alike(waits.map((w) => w.slice(1)), [[looseTransferIdFor(ctx.spaceId, 'prep.bin'), 'row']], 'one row share-wait')
  t.is(rowAtWait, true, 'armed only once the row had landed')
})

test('REGRESSION (FIX-667: a click the catalog cannot answer keeps a paused loose row\'s progress)', async (t) => {
  const ctx = await setup(t)
  // Encrypted at an epoch this peer holds no key for: the catalog is unreadable.
  const loose = looseShareFor({ publicKey: OWNER, looseCatalogKeyEnc: KEY, looseCatalogEpoch: 7 })
  const calls = stubEngine(t)
  const paused = {
    total: 8192, inPlace: true, ownerKey: OWNER, finalPath: path.join(ctx.tmpDir('dl'), 'a.bin'), contentHash: HASH, sourceSeq: 3,
    bytesTransferred: 4096, shareId: LOOSE_SHARE_ID, relPath: 'a.bin',
  }
  await recordPending(ctx.spaceId, '/a.bin', paused)

  t.alike(await requestShareDownload(ctx.spaceId, loose, 'a.bin'), { queued: true }, 'queued for the reconcile')
  const row = await getPendingFor(ctx.spaceId, '/a.bin')
  t.alike({ ...row, updatedAt: undefined }, { ...paused, updatedAt: undefined }, 'the paused row keeps its bytes, hash and destination')
  t.ok(calls.clearPauseMarker.includes(looseTransferIdFor(ctx.spaceId, 'a.bin')), 'and the click retired its pause marker')
})

const UNREADABLE = (ownerKey) => looseShareFor({ publicKey: ownerKey, looseCatalogKeyEnc: KEY, looseCatalogEpoch: 7 })
const progressRow = (ctx, over) => ({
  total: 8192, inPlace: true, ownerKey: OWNER, finalPath: path.join(ctx.tmpDir('dl'), 'a.bin'), contentHash: HASH, sourceSeq: 3,
  bytesTransferred: 4096, shareId: LOOSE_SHARE_ID, relPath: 'a.bin', ...over,
})
const withoutStamp = (row) => ({ ...row, updatedAt: undefined })

test('a click the catalog cannot answer keeps a row with either half of progress', async (t) => {
  const ctx = await setup(t)
  stubEngine(t)
  // The row start() writes when it parks with the owner offline: a hash, no bytes yet.
  const parked = progressRow(ctx, { bytesTransferred: 0 })
  await recordPending(ctx.spaceId, '/a.bin', parked)
  await requestShareDownload(ctx.spaceId, UNREADABLE(OWNER), 'a.bin')
  t.alike(withoutStamp(await getPendingFor(ctx.spaceId, '/a.bin')), withoutStamp(parked), 'a row with a hash and no bytes is kept')

  const bytesOnly = progressRow(ctx, { relPath: 'b.bin', contentHash: undefined })
  delete bytesOnly.contentHash
  await recordPending(ctx.spaceId, '/b.bin', bytesOnly)
  await requestShareDownload(ctx.spaceId, UNREADABLE(OWNER), 'b.bin')
  t.alike(withoutStamp(await getPendingFor(ctx.spaceId, '/b.bin')), withoutStamp(bytesOnly), 'a row with bytes and no hash is kept')
})

test('REGRESSION (FIX-667: a click on another owner\'s file of the same name writes that owner\'s intent row)', async (t) => {
  const ctx = await setup(t)
  stubEngine(t)
  const CAROL = 'd'.repeat(64)
  await recordPending(ctx.spaceId, '/a.bin', progressRow(ctx))

  t.alike(await requestShareDownload(ctx.spaceId, UNREADABLE(CAROL), 'a.bin'), { queued: true })
  t.alike(withoutStamp(await getPendingFor(ctx.spaceId, '/a.bin')),
    { inPlace: true, shareId: LOOSE_SHARE_ID, relPath: 'a.bin', ownerKey: CAROL, total: 0, destDir: getDownloadDir(ctx.spaceId), updatedAt: undefined },
    'the row is Carol\'s intent, so her reconnect re-drives the click')
})

test('REGRESSION (FIX-667: a click on a failed row with progress clears its error and keeps its progress)', async (t) => {
  const ctx = await setup(t)
  stubEngine(t)
  const failed = progressRow(ctx)
  await recordPending(ctx.spaceId, '/a.bin', failed)
  await recordPendingError(ctx.spaceId, '/a.bin', CODES.TRANSFER_CHECKSUM, { refusedByPreflight: false })
  t.is((await getPendingFor(ctx.spaceId, '/a.bin')).errorCode, CODES.TRANSFER_CHECKSUM, 'the row starts failed')

  t.alike(await requestShareDownload(ctx.spaceId, UNREADABLE(OWNER), 'a.bin'), { queued: true })
  t.alike(withoutStamp(await getPendingFor(ctx.spaceId, '/a.bin')), withoutStamp(failed),
    'the user\'s click clears the durable error, so the reconnect scan re-drives the row from its progress')
})

// A member whose loose catalog this peer reads and the real engine with the owner away: the first
// click parks a row in `old` with the file's hash and no bytes, as start() leaves it.
async function parkedIntent(t) {
  const ctx = await setup(t)
  const member = { publicKey: OWNER, looseCatalogKeyEnc: await ownCatalogKeyHex(ctx.spaceId) }
  await upsertMember(ctx.spaceId, member, { verified: true })
  const loose = looseShareFor(member)
  const old = ctx.tmpDir('dl-old')
  setSpaceDownloadRoot(ctx.spaceId, old)
  setDownloadEngine(createOverlayDownloadEngine({ ...downloadChannel, isOwnerOnline: () => false }))
  t.teardown(() => { setDownloadEngine(null); forgetSpaceDownloadRoot(ctx.spaceId); memberWaits.clear() })
  await advertise(ctx.spaceId, LOOSE_SHARE_ID, 'a.bin', { size: 4, mtime: 1, contentHash: HASH })
  await requestShareDownload(ctx.spaceId, loose, 'a.bin')
  const parked = await getPendingFor(ctx.spaceId, '/a.bin')
  t.ok(parked?.contentHash && parked.destDir === old && !parked.bytesTransferred, 'precondition: a parked row in the old folder')
  // The owner re-publishes: the entry has no hash until the new one materializes.
  await advertise(ctx.spaceId, LOOSE_SHARE_ID, 'a.bin', { size: 5, mtime: 2, contentHash: null })
  return { ctx, loose, old, asked: ctx.tmpDir('dl-asked') }
}

// The re-drive once the owner's new hash lands, through the production resolve.
async function redriveJob(ctx) {
  await advertise(ctx.spaceId, LOOSE_SHARE_ID, 'a.bin', { size: 5, mtime: 2, contentHash: 'b'.repeat(64) })
  const row = await getPendingFor(ctx.spaceId, '/a.bin')
  return (await downloadChannel.resolvePendingRow(ctx.spaceId, { filePath: '/a.bin', ...row })).job
}

test('REGRESSION (FIX-DLTO-R10: a click that names a folder leaves a parked row in its old folder)', async (t) => {
  const s = await parkedIntent(t)
  t.alike(await requestShareDownload(s.ctx.spaceId, s.loose, 'a.bin', { destDir: s.asked }), { queued: true })
  t.is((await getPendingFor(s.ctx.spaceId, '/a.bin')).destDir, s.asked, 'a row with no bytes takes the folder the click names')
  const job = await redriveJob(s.ctx)
  t.is(job?.destRoot, s.asked, 'and the re-drive lands there')
  t.is(job?.finalPath, path.join(s.asked, 'a.bin'))
})

test('REGRESSION (FIX-DLTO-R10: a batch that names a folder leaves a parked row in its old folder)', async (t) => {
  const s = await parkedIntent(t)
  t.is((await requestShareDownloads(s.ctx.spaceId, s.loose, ['a.bin'], { destDir: s.asked })).waitingOnOwner, 1)
  t.is((await getPendingFor(s.ctx.spaceId, '/a.bin')).destDir, s.asked, 'a row with no bytes takes the batch\'s folder')
})

test('REGRESSION (FIX-DLTO-R10: a batch of an owner with no catalog key leaves a parked row in its old folder)', async (t) => {
  const s = await parkedIntent(t)
  t.is((await requestShareDownloads(s.ctx.spaceId, looseShareFor({ publicKey: OWNER }), ['a.bin'], { destDir: s.asked })).waitingOnOwner, 1)
  t.is((await getPendingFor(s.ctx.spaceId, '/a.bin')).destDir, s.asked, 'a row with no bytes takes the batch\'s folder')
})

test('a click that names no folder leaves a parked row where it waits', async (t) => {
  const s = await parkedIntent(t)
  setSpaceDownloadRoot(s.ctx.spaceId, s.asked)
  await requestShareDownload(s.ctx.spaceId, s.loose, 'a.bin')
  t.is((await getPendingFor(s.ctx.spaceId, '/a.bin')).destDir, s.old, 'a waiting row keeps its folder')
})

test('REGRESSION (FIX-DLTO-R11: a Retry the catalog cannot answer leaves a row refused before its first byte in the folder that refused it)', async (t) => {
  const s = await parkedIntent(t)
  await recordPendingError(s.ctx.spaceId, '/a.bin', CODES.TRANSFER_DISK_FULL, { refusedByPreflight: true })
  setSpaceDownloadRoot(s.ctx.spaceId, s.asked)
  await requestShareDownload(s.ctx.spaceId, s.loose, 'a.bin')
  const row = await getPendingFor(s.ctx.spaceId, '/a.bin')
  t.absent(row.errorCode, 'precondition: the click cleared the error')
  t.is(row.destDir, s.asked, 'the row takes the space\'s current folder, where Retry acts')
})

test('a click on a folder file the owner removed answers removed', async (t) => {
  const ctx = await setup(t)
  const { folder } = await ownAsPeer(ctx)
  await advertise(ctx.spaceId, 'sh1', 'gone.bin', { size: 4, mtime: 1, contentHash: HASH })
  await tombstone(ctx.spaceId, 'sh1', 'gone.bin')
  const calls = stubEngine(t)
  const waits = spyWaits(t)

  t.alike(await requestShareDownload(ctx.spaceId, folder, 'gone.bin'), { queued: false })
  t.absent(await getPendingFor(ctx.spaceId, '/Vault/gone.bin'), 'with no row')
  t.is(waits.length, 0, 'and no share-wait')
  t.is(calls.start, 0, 'nothing started')
})

test('a click the catalog cannot answer replaces a loose row with no progress by an intent row', async (t) => {
  const ctx = await setup(t)
  const loose = looseShareFor({ publicKey: OWNER, looseCatalogKeyEnc: KEY, looseCatalogEpoch: 7 })
  stubEngine(t)
  await recordPending(ctx.spaceId, '/a.bin', { inPlace: true, shareId: LOOSE_SHARE_ID, relPath: 'a.bin', ownerKey: OWNER, total: 0, bytesTransferred: 0, errorCode: 'X' })

  t.alike(await requestShareDownload(ctx.spaceId, loose, 'a.bin'), { queued: true })
  const row = await getPendingFor(ctx.spaceId, '/a.bin')
  t.alike({ ...row, updatedAt: undefined }, { inPlace: true, shareId: LOOSE_SHARE_ID, relPath: 'a.bin', ownerKey: OWNER, total: 0, destDir: getDownloadDir(ctx.spaceId), updatedAt: undefined },
    'a fresh intent row')
})

test('a hashed entry starts on the one engine for both kinds', async (t) => {
  const ctx = await setup(t)
  const { loose, folder } = await ownAsPeer(ctx)
  await advertise(ctx.spaceId, LOOSE_SHARE_ID, 'a.bin', { size: 4, mtime: 1, contentHash: HASH })
  await advertise(ctx.spaceId, 'sh1', 'b.bin', { size: 4, mtime: 1, contentHash: HASH })
  const started = []
  setDownloadEngine({
    start: async (job) => { started.push(job); return { transferId: job.transferId, finalPath: job.finalPath } },
    clearPauseMarker: () => {},
    reconcileOnAppend: async () => {},
    activeDests: () => [],
  })
  t.teardown(() => setDownloadEngine(null))

  await requestShareDownload(ctx.spaceId, loose, 'a.bin')
  await requestShareDownload(ctx.spaceId, folder, 'b.bin')
  t.alike(started.map((j) => [j.transferId, j.pendingKey, j.express]), [
    [looseTransferIdFor(ctx.spaceId, 'a.bin'), '/a.bin', true],
    [transferIdFor(ctx.spaceId, 'sh1', 'b.bin'), '/Vault/b.bin', true],
  ])
})

// Resume All sends every paused row through here. A folder whose name no path can hold landed its
// clicked file flat, and that row has to resume where it began.
test('a resume of many rows takes the bulk lane and keeps the layout of a click', async (t) => {
  const ctx = await setup(t)
  const { folder } = await ownAsPeer(ctx)
  await advertise(ctx.spaceId, 'sh1', 'cuts/b.bin', { size: 4, mtime: 1, contentHash: HASH })
  const started = []
  setDownloadEngine({
    start: async (job) => { started.push(job); return { transferId: job.transferId, finalPath: job.finalPath } },
    clearPauseMarker: () => {},
    reconcileOnAppend: async () => {},
    activeDests: () => [],
  })
  t.teardown(() => setDownloadEngine(null))

  for (const express of [true, false]) {
    await requestShareDownload(ctx.spaceId, folder, 'cuts/b.bin', { express })
    await requestShareDownload(ctx.spaceId, { ...folder, name: 'a/b' }, 'cuts/b.bin', { express })
  }
  t.alike(started.map((j) => j.express), [true, true, false, false], 'the lane is the caller\'s')
  const landings = started.map((j) => path.relative(getDownloadDir(ctx.spaceId), j.finalPath))
  t.alike(landings.slice(0, 2), [path.join('Vault', 'cuts', 'b.bin'), 'b.bin'])
  t.alike(landings.slice(2), landings.slice(0, 2), 'and it does not move the file')
})

test('one descriptor reads each share from the owner\'s one catalog', async (t) => {
  const ctx = await setup(t)
  const { loose, folder } = await ownAsPeer(ctx)
  await advertise(ctx.spaceId, LOOSE_SHARE_ID, 'a.bin', { size: 4, mtime: 1, contentHash: HASH })
  await advertise(ctx.spaceId, 'sh1', 'b.bin', { size: 4, mtime: 1, contentHash: HASH })

  t.is(await watchedCatalogVersion(ctx.spaceId, loose), null, 'no version before a read armed the watch')
  const looseRead = await listPeerWithMeta(ctx.spaceId, loose)
  const folderRead = await listPeerWithMeta(ctx.spaceId, folder)
  t.alike(looseRead.entries.map((e) => e.relPath), ['a.bin'], 'the loose share lists its own rows')
  t.alike(folderRead.entries.map((e) => e.relPath), ['b.bin'], 'the folder share lists its own')
  t.ok(looseRead.complete, 'a whole read')
  t.is(typeof await watchedCatalogVersion(ctx.spaceId, loose), 'number', 'the read armed the watch, so the version is live')
  t.alike(await listPeerWithMeta(ctx.spaceId, looseShareFor({ publicKey: OWNER })), { entries: [], complete: true, stalled: false, total: 0, totalBytes: 0 },
    'a keyless member reads as an empty, whole listing')
})

// The owner's catalog appends replicate in as the core's 'append'; the in-process own catalog fires
// the same event on the session the watch holds, so this drives the real listener.
test('a catalog append pokes each watching share\'s own listing, loose and folder alike', async (t) => {
  const ctx = await setup(t)
  const { keyHex, loose, folder } = await ownAsPeer(ctx)
  stubEngine(t)
  await listPeerWithMeta(ctx.spaceId, loose)
  await listPeerWithMeta(ctx.spaceId, folder)
  t.ok(isPeerCatalogWatched(keyHex, 'download:' + LOOSE_SHARE_ID) && isPeerCatalogWatched(keyHex, 'download:sh1'), 'both reads armed a watch')

  const fromWatch = () => ctx.fake.emitted('event:share-files-updated')
    .map((e) => e.payload).filter((p) => p.shareId !== undefined)
  const before = fromWatch().length
  await advertise(ctx.spaceId, 'sh1', 'new.bin', { size: 4, mtime: 1, contentHash: HASH })
  // One advertise can append more than one block, and each block fires every listener.
  const reached = () => [...new Set(fromWatch().slice(before).map((p) => p.spaceId + '|' + p.shareId))].sort()
  t.ok(await until(() => reached().length >= 2, 2000), 'the append reached both listeners')
  t.alike(reached(), [ctx.spaceId + '|' + LOOSE_SHARE_ID, ctx.spaceId + '|sh1'], 'each names its own share')
  t.is(ctx.fake.emitted('event:files-updated').length, 0, 'and no listing is poked space-wide')
})

// === Rows resolved through the production resolve ===

// A catalog encrypted under the space's key at epoch 2, which differs from the epoch-0 key: a
// read under the wrong epoch opens it with the wrong key. Closed after writing, so the first open
// the code under test makes is its own.
async function epochTwoCatalog(spaceId, shareId, relPath) {
  const sck = crypto.randomBytes(32)
  await putContentKey(spaceId, sck, { epoch: 2 })
  const bee = createBee('epoch-two-catalog-' + b4a.toString(crypto.randomBytes(8), 'hex'), { encryptionKey: sck })
  await bee.ready()
  await bee.put(fileKey(shareId, relPath), { size: 4, mtime: 1, contentHash: HASH })
  const keyHex = b4a.toString(bee.core.key, 'hex')
  await bee.close()
  return keyHex
}

const oldFolderRow = (ctx, over) => ({
  filePath: '/Vault/doc.bin', total: 4, inPlace: false, overlayShare: true, shareId: 'sh1', relPath: 'doc.bin',
  ownerKey: OWNER, finalPath: path.join(ctx.tmpDir('dl'), 'doc.bin'), contentHash: HASH, sourceSeq: 1, bytesTransferred: 0, ...over,
})

test('REGRESSION (a folder download row stores the epoch of the catalog it read)', async (t) => {
  const ctx = await setup(t)
  const keyHex = await epochTwoCatalog(ctx.spaceId, 'sh1', 'doc.bin')
  const share = { id: 'sh1', name: 'Vault', owner: OWNER, catalogKeyEnc: keyHex, catalogEpoch: 2 }

  t.ok((await requestShareDownload(ctx.spaceId, share, 'doc.bin')).queued, 'queued while the owner is away, with its row written')
  const row = await getPendingFor(ctx.spaceId, '/Vault/doc.bin')
  t.is(row?.catalogKeyEnc, keyHex, 'the row carries the catalog key')
  t.is(row?.catalogEpoch, 2, 'and the epoch whose key opens it, so a fallback resolve picks the right key')
})

test('REGRESSION (a folder row whose owner record is unreadable resolves through the key and epoch it carries)', async (t) => {
  const ctx = await setup(t)
  const config = getRuntimeConfig()
  // absolute: the unknown owner's record read must give up quickly; the catalog itself is local.
  setRuntimeConfig({ ...config, peerReadTimeoutMs: 500 })
  t.teardown(() => setRuntimeConfig(config))
  const keyHex = await epochTwoCatalog(ctx.spaceId, 'sh1', 'doc.bin')
  const row = oldFolderRow(ctx, { catalogKeyEnc: keyHex, catalogEpoch: 2 })

  const { job } = await downloadChannel.resolvePendingRow(ctx.spaceId, row)
  t.is(job?.contentHash, HASH, 'the entry was read under the epoch-2 key')
  t.is(job?.ownerKey, OWNER, 'owned by the row\'s owner')
  t.is(job?.folderName, null, 'with no record to name the folder')
  t.absent(isPeerCatalogWatched(keyHex, 'download:sh1'), 'and no append watch is armed from a row\'s own key')
})

test('a loose row an earlier build wrote resolves through its owner\'s roster entry', async (t) => {
  const ctx = await setup(t)
  const keyHex = await ownCatalogKeyHex(ctx.spaceId)
  await upsertMember(ctx.spaceId, { publicKey: OWNER, looseCatalogKeyEnc: keyHex }, { verified: true })
  await advertise(ctx.spaceId, LOOSE_SHARE_ID, 'a.bin', { size: 4, mtime: 1, contentHash: HASH })
  const row = {
    filePath: '/a.bin', total: 4, inPlace: true, shareId: LOOSE_SHARE_ID, relPath: 'a.bin', ownerKey: OWNER,
    finalPath: path.join(ctx.tmpDir('dl'), 'a.bin'), contentHash: HASH, sourceSeq: 1, bytesTransferred: 0,
  }

  const { job } = await downloadChannel.resolvePendingRow(ctx.spaceId, row)
  t.is(job?.transferId, looseTransferIdFor(ctx.spaceId, 'a.bin'), 'the loose transfer')
  t.is(job?.pendingKey, '/a.bin', 'on the row\'s own key')
  t.is(job?.contentHash, HASH)
  t.is(job?.ownerKey, OWNER)
  t.ok(isPeerCatalogWatched(keyHex, 'download:' + LOOSE_SHARE_ID), 'an auto-resumed loose row arms change detection')
})

async function publishedFolder(ctx) {
  const share = {
    id: generateShareId(), type: 'owned-folder', name: 'Vault', owner: getLocalPublicKeyHex(), contentMode: 'overlay',
    catalogKeyEnc: await ownCatalogKeyHex(ctx.spaceId), catalogEpoch: 0, createdAt: Date.now(),
  }
  await publishShare(ctx.spaceId, share)
  await advertise(ctx.spaceId, share.id, 'doc.bin', { size: 4, mtime: 1, contentHash: HASH })
  return share
}

test('a folder row an earlier build wrote resolves through the owner\'s current record', async (t) => {
  const ctx = await setup(t)
  const share = await publishedFolder(ctx)
  // A stale plaintext key on the row: only the current record can open the catalog.
  const row = oldFolderRow(ctx, { shareId: share.id, ownerKey: share.owner, catalogKey: 'd'.repeat(64) })

  const { job } = await downloadChannel.resolvePendingRow(ctx.spaceId, row)
  t.is(job?.contentHash, HASH, 'read under the record\'s key, not the row\'s')
  t.is(job?.folderName, 'Vault', 'named by the record')
  t.is(job?.ownerKey, share.owner)
  t.is(job?.catalogKeyEnc, share.catalogKeyEnc, 'and the job carries the record\'s key forward')
  t.ok(isPeerCatalogWatched(share.catalogKeyEnc, 'download:' + share.id), 'a live record arms change detection')
})

test('a row of a tombstoned share resolves to no download and arms no watch', async (t) => {
  const ctx = await setup(t)
  const share = await publishedFolder(ctx)
  await tombstoneShare(ctx.spaceId, share.id)
  const row = oldFolderRow(ctx, { shareId: share.id, ownerKey: share.owner, catalogKeyEnc: share.catalogKeyEnc, catalogEpoch: 0 })

  const { removed, job } = await downloadChannel.resolvePendingRow(ctx.spaceId, row)
  t.alike([removed, job], [false, null], 'no reconcile starts it again')
  t.absent(isPeerCatalogWatched(share.catalogKeyEnc, 'download:' + share.id), 'a deleted share is not watched for changes')
})

// A batch of eight files of one listing, on the real engine with the owner away: each start writes
// its row and parks. `onStart(n)` runs as the n-th file has started.
async function batchOfEight(t, kind, onStart) {
  const ctx = await setup(t)
  const share = (await ownAsPeer(ctx))[kind]
  setSpaceDownloadRoot(ctx.spaceId, ctx.tmpDir('dl-space'))
  const engine = createOverlayDownloadEngine({ ...downloadChannel, isOwnerOnline: () => false })
  setDownloadEngine(engine)
  t.teardown(() => setDownloadEngine(null))
  const relPaths = Array.from({ length: 8 }, (_, i) => 'f' + i + '.bin')
  for (const [i, relPath] of relPaths.entries()) await advertise(ctx.spaceId, share.id, relPath, { size: 4, mtime: 1, contentHash: String(i).repeat(64) })
  const realStart = engine.start
  let starts = 0
  const remembered = (relPath) => engine.isPaused(transferIdFor(ctx.spaceId, share.id, relPath))
  engine.start = async (job) => {
    const res = await realStart(job)
    starts += 1
    await onStart(starts, ctx.spaceId, share)
    return res
  }
  const res = await requestShareDownloads(ctx.spaceId, share, relPaths)
  const rows = async () => (await listPendingForSpace(ctx.spaceId)).filter((row) => row.shareId === share.id)
  return { ctx, share, res, rows, remembered, starts: () => starts, slots: () => [...engine.activeSlots()].length }
}

const relPathsPaused = (s) => Array.from({ length: 8 }, (_, i) => 'f' + i + '.bin').filter(s.remembered)

for (const kind of ['folder', 'loose']) {
  test(`REGRESSION (FIX-800: Cancel All stopped only the files already started): cancelling a ${kind} listing stops the batch still starting its files`, async (t) => {
    let counted = null
    let cancelling = null
    const s = await batchOfEight(t, kind, (n, spaceId, share) => {
      if (n !== 3) return
      counted = downloadsNotStarted(spaceId, share.id)
      cancelling = cancelListingDownloads(spaceId, share.id)
    })
    await cancelling
    t.alike(counted, { files: 6, bytes: 24 }, 'while it runs, the files not yet handed to the engine are counted')
    t.is(s.starts(), 3, 'no file is started after the cancel')
    t.is(s.res.cancelled, true, 'the batch says it was cancelled')
    t.is((await s.rows()).length, 0, 'and the files it had started are not left to download')
    t.is(s.slots(), 0)
    t.alike(downloadsNotStarted(s.ctx.spaceId, s.share.id), { files: 0, bytes: 0 }, 'nothing is left to hand over')
  })
}

test('cancelling a listing leaves a failed row, another listing and a later batch alone', async (t) => {
  const s = await batchOfEight(t, 'folder', () => {})
  t.alike([s.res.waitingOnOwner, s.res.cancelled, (await s.rows()).length], [8, undefined, 8], 'a batch nobody cancelled keeps every file')
  await recordPendingError(s.ctx.spaceId, '/Vault/f0.bin', CODES.TRANSFER_DISK_FULL)
  await recordPending(s.ctx.spaceId, '/other.bin', { inPlace: true, shareId: LOOSE_SHARE_ID, relPath: 'other.bin', ownerKey: OWNER, total: 4 })

  await cancelListingDownloads(s.ctx.spaceId, s.share.id)
  const left = (await listPendingForSpace(s.ctx.spaceId)).map((row) => row.filePath).sort()
  t.alike(left, ['/Vault/f0.bin', '/other.bin'], 'the failed file keeps its row, and a loose download is not this folder\'s')

  const again = await requestShareDownloads(s.ctx.spaceId, s.share, ['f1.bin', 'f2.bin'])
  t.alike([again.waitingOnOwner, again.cancelled, (await s.rows()).length], [2, undefined, 3], 'a batch asked for after the cancel runs')
})

for (const kind of ['folder', 'loose']) {
  test(`REGRESSION (FIX-PAUSE-HANDOVER: Pause Downloads missed the files still being started): a paused ${kind} batch leaves its remaining files paused`, async (t) => {
    let reached = null
    const s = await batchOfEight(t, kind, (n) => { if (n === 3) reached = pauseHandovers() })
    t.is(reached, 5, 'the files not started yet are the ones it reaches')
    t.is((await s.rows()).length, 8, 'every file keeps a row to resume from')
    t.is(s.res.cancelled, undefined)
    t.is(s.slots(), 0)
    const paused = relPathsPaused(s)
    t.alike(paused, ['f3.bin', 'f4.bin', 'f5.bin', 'f6.bin', 'f7.bin'], 'and none of them starts by itself')
    t.alike([s.res.started, s.res.waitingOnOwner], [5, 3], 'a paused file is not reported as waiting for its owner')
  })
}

test('a batch resumed while it still starts its files goes on as before', async (t) => {
  const s = await batchOfEight(t, 'folder', (n) => {
    if (n === 2) pauseHandovers()
    if (n === 5) resumeHandovers()
  })
  t.alike(relPathsPaused(s), ['f2.bin', 'f3.bin', 'f4.bin'])
  t.is((await s.rows()).length, 8)
})

// Answered after five minutes with 21,307 of 50,000 files: the answer came once the last start had
// run, and a cancel in that time cut the count short.
test('REGRESSION (FIX-DL-ACCEPT: a folder download answered late, for part of its files): an accepted batch answers before its files start, for every file', async (t) => {
  const ctx = await setup(t)
  const share = (await ownAsPeer(ctx)).folder
  setSpaceDownloadRoot(ctx.spaceId, ctx.tmpDir('dl-space'))
  const engine = createOverlayDownloadEngine({ ...downloadChannel, isOwnerOnline: () => false })
  setDownloadEngine(engine)
  t.teardown(() => setDownloadEngine(null))
  const hashed = ['a.bin', 'b.bin', 'c.bin', 'here.bin', 'gone.bin']
  for (const relPath of hashed) await advertise(ctx.spaceId, share.id, relPath, { size: 4, mtime: 1, contentHash: HASH })
  await tombstone(ctx.spaceId, share.id, 'gone.bin')
  const held = path.join(ctx.tmpDir('held'), 'here.bin')
  fs.writeFileSync(held, 'here')
  await markDownloaded(ctx.spaceId, '/Vault/here.bin', held, { hash: HASH })

  let release
  const gate = new Promise((resolve) => { release = resolve })
  const realStart = engine.start
  const starts = []
  engine.start = async (job) => { starts.push(job.relPath); await gate; return await realStart(job) }

  const res = await requestShareDownloads(ctx.spaceId, share, [...hashed, 'unknown.bin'], { accept: true })
  t.alike(res, { started: 3, alreadyHere: 1, waitingOnOwner: 1, removed: 1, failed: 0 }, 'each file asked for is in one count')
  t.ok(starts.length <= 1, 'and no file had to start first')
  t.ok(downloadsNotStarted(ctx.spaceId, share.id).files > 0, 'the rest is counted as not started')

  release()
  t.ok(await until(async () => (await listPendingForSpace(ctx.spaceId)).length === 3), 'every accepted file starts after the answer')
  t.ok(await until(() => downloadsNotStarted(ctx.spaceId, share.id).files === 0), 'and the batch ends')
})

test('an accepted batch is stopped by a cancel of its listing', async (t) => {
  const ctx = await setup(t)
  const share = (await ownAsPeer(ctx)).folder
  setSpaceDownloadRoot(ctx.spaceId, ctx.tmpDir('dl-space'))
  const engine = createOverlayDownloadEngine({ ...downloadChannel, isOwnerOnline: () => false })
  setDownloadEngine(engine)
  t.teardown(() => setDownloadEngine(null))
  const relPaths = Array.from({ length: 8 }, (_, i) => 'f' + i + '.bin')
  for (const relPath of relPaths) await advertise(ctx.spaceId, share.id, relPath, { size: 4, mtime: 1, contentHash: HASH })
  const realStart = engine.start
  let starts = 0
  let cancelling = null
  engine.start = async (job) => {
    const res = await realStart(job)
    if (++starts === 3) cancelling = cancelListingDownloads(ctx.spaceId, share.id)
    return res
  }
  t.is((await requestShareDownloads(ctx.spaceId, share, relPaths, { accept: true })).started, 8)
  t.ok(await until(() => cancelling !== null))
  await cancelling
  t.ok(await until(() => downloadsNotStarted(ctx.spaceId, share.id).files === 0))
  t.is(starts, 3)
  t.is((await listPendingForSpace(ctx.spaceId)).length, 0)
})
