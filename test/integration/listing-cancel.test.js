import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { freshPeer } from '../helpers/store.js'
import { until } from '../helpers/bare-poll.js'
import { createSpace } from '../../src/shared/spaces/space-lifecycle.js'
import { createOverlayDownloadEngine } from '../../src/shared/transfer/overlay/overlay-download.js'
import { cancelListingDownloads, downloadChannel, setDownloadEngine } from '../../src/shared/transfer/overlay/share-downloads.js'
import { _pendingBeeForTests, clearPendingRows, getPendingFor, listPendingForSpace, recordPending, updatePendingProgress } from '../../src/shared/transfer/pending-transfers.js'
import { partialPathFor } from '../../src/shared/transfer/partial-suffix.js'

const names = Array.from({ length: 8 }, (_, i) => 'f' + i + '.bin')

// Eight downloads of one folder kept from an earlier run, each with a part of its file on disk.
async function eightHeld(t) {
  const ctx = await freshPeer(t)
  const { spaceId } = await createSpace('Aurora')
  setDownloadEngine(createOverlayDownloadEngine({ ...downloadChannel, isOwnerOnline: () => false }))
  t.teardown(() => setDownloadEngine(null))
  const root = ctx.tmpDir('dl')
  const partials = names.map((name) => partialPathFor(path.join(root, name)))
  const row = (relPath) => ({ inPlace: false, overlayShare: true, shareId: 'sh1', relPath, ownerKey: 'o'.repeat(64), total: 9, contentHash: 'a'.repeat(64), bytesTransferred: 4, finalPath: path.join(root, relPath) })
  for (const [i, name] of names.entries()) {
    fs.writeFileSync(partials[i], 'half')
    await recordPending(spaceId, '/Vault/' + name, row(name))
  }
  return { ctx, spaceId, partials, row }
}

test('REGRESSION (FIX-CANCEL-FOLDER: Cancel All of a large folder did not answer): a listing is cancelled in one write, and the files are cleaned up after', async (t) => {
  const { ctx, spaceId, partials } = await eightHeld(t)
  const bee = _pendingBeeForTests()
  const del = bee.del.bind(bee)
  let singleDeletes = 0
  bee.del = (...args) => { singleDeletes += 1; return del(...args) }
  const pokes = () => ctx.fake.emitted('event:share-files-updated').length
  const before = pokes()

  await cancelListingDownloads(spaceId, 'sh1')
  bee.del = del
  t.is((await listPendingForSpace(spaceId)).length, 0, 'the answer comes once no file is left to resume')
  t.is(singleDeletes, 0, 'not one write per file')
  t.ok(pokes() - before <= 1, 'nor one refresh of the listing per file')
  t.ok(await until(() => !partials.some((file) => fs.existsSync(file)), 5000), 'what had arrived is discarded')
})

test('a file asked for again before its clean-up keeps its partial', async (t) => {
  const { spaceId, partials, row } = await eightHeld(t)
  const bee = _pendingBeeForTests()
  const get = bee.get.bind(bee)
  // The clean-up's first read waits until the file has its new row.
  let resume = () => {}
  const asked = new Promise((resolve) => { resume = () => resolve(undefined) })
  bee.get = async (...args) => { await asked; return get(...args) }
  t.teardown(() => { bee.get = get })
  await cancelListingDownloads(spaceId, 'sh1')
  await recordPending(spaceId, '/Vault/f7.bin', row('f7.bin'))
  resume()
  t.ok(await until(() => !partials.slice(0, 7).some((file) => fs.existsSync(file)), 5000), 'the others are discarded')
  await until(() => false, 100)
  t.ok(fs.existsSync(partials[7]), 'the new download goes on from what is there')
})

test('a write already queued for a cancelled row does not bring it back', async (t) => {
  const { spaceId, row } = await eightHeld(t)
  const key = '/Vault/f0.bin'
  const earlier = recordPending(spaceId, key, row('f0.bin'))
  const cancelled = clearPendingRows(spaceId, [key])
  await Promise.all([earlier, cancelled, updatePendingProgress(spaceId, key, 5)])
  t.alike([...(await cancelled).keys()], [key], 'the deleted row is handed back')
  t.is(await getPendingFor(spaceId, key), null)
})
