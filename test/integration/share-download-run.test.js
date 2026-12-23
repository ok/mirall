import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { freshPeer } from '../helpers/store.js'
import { until } from '../helpers/bare-poll.js'
import { createSpace } from '../../src/shared/spaces/space-lifecycle.js'
import * as own from '../../src/shared/shares/own-catalog.js'
import { setSpaceDownloadRoot } from '../../src/shared/core/paths.js'
import { createOverlayDownloadEngine } from '../../src/shared/transfer/overlay/overlay-download.js'
import { cancelListingDownloads, downloadChannel, downloadRun, requestShareDownloads, setDownloadEngine } from '../../src/shared/transfer/overlay/share-downloads.js'
import { _pendingBeeForTests } from '../../src/shared/transfer/pending-transfers.js'
import { registerTransfers } from '../../src/worker/ipc/transfers.js'

const quiet = { debug() {}, info() {}, warn() {}, error() {} }
const names = ['a.bin', 'b.bin', 'c.bin']

// A batch of three on the real engine, whose fetches the test finishes one by one.
async function batch(t) {
  const ctx = await freshPeer(t)
  registerTransfers(ctx.fake.ipc, { log: quiet })
  const { spaceId } = await createSpace('Aurora')
  const share = { id: 'sh1', name: 'Vault', owner: 'o'.repeat(64), catalogKeyEnc: await own.ownCatalogKeyHex(spaceId), catalogEpoch: 0 }
  const cat = await own.ownCatalog(spaceId)
  for (const [i, name] of names.entries()) await cat.put('file/sh1/' + name, { size: 4, mtime: 1, contentHash: String(i).repeat(64) })
  setSpaceDownloadRoot(spaceId, ctx.tmpDir('dl'))
  const landing = new Map()
  const fetchImpl = (_hash, { finalPath }) => new Promise((resolve) => {
    landing.set(path.basename(finalPath), () => {
      fs.mkdirSync(path.dirname(finalPath), { recursive: true })
      fs.writeFileSync(finalPath, 'data')
      resolve({ ok: true })
    })
  })
  setDownloadEngine(createOverlayDownloadEngine({ ...downloadChannel, isOwnerOnline: () => true }, { fetchImpl }))
  t.teardown(() => setDownloadEngine(null))
  await requestShareDownloads(spaceId, share, names)
  await until(() => landing.size === 3, 5000)
  const listed = async () => (await ctx.fake.call('transfers:list', {})).flatMap((g) => g.downloads.map((d) => d.file.relPath)).sort()
  return { spaceId, land: (name) => landing.get(name)(), run: () => downloadRun(spaceId, 'sh1'), listed }
}

test('a batch keeps count of what finished, whoever reads it', async (t) => {
  const b = await batch(t)
  t.alike(b.run(), { files: 3, bytes: 12, finished: 0, finishedBytes: 0 })
  b.land('a.bin')
  await until(() => b.run()?.finished === 1, 5000)
  t.alike(b.run(), { files: 3, bytes: 12, finished: 1, finishedBytes: 4 })
  await cancelListingDownloads(b.spaceId, 'sh1')
  t.is(b.run(), null, 'a cancelled listing has no run')
})

test('REGRESSION (FIX-LANDED-ROW: a file already on disk was listed as a transfer at 0%): a landed file is no transfer', async (t) => {
  const b = await batch(t)
  t.alike(await b.listed(), names)
  const bee = _pendingBeeForTests()
  const del = bee.del.bind(bee)
  let clear = null
  bee.del = (key) => new Promise((resolve) => { clear = () => resolve(del(key)) })
  b.land('a.bin')
  await until(() => clear !== null, 5000)
  t.alike(await b.listed(), ['b.bin', 'c.bin'], 'while its row is still being cleared')
  bee.del = del
  clear()
  await until(() => b.run()?.finished === 1, 5000)
  t.alike(await b.listed(), ['b.bin', 'c.bin'])
})
