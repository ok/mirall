import test from 'brittle'
import fs from 'bare-fs'
import { setupSelfMirror } from '../helpers/owned.js'
import { waitFor } from '../helpers/bare-poll.js'
import { overlayBackend } from '../../src/shared/transfer/overlay/index.js'
import { getOverlay } from '../../src/shared/transfer/overlay/overlay-instance.js'
import { fetchSlotStats } from '../../src/shared/transfer/overlay/fetch-gate.js'
import { foreignFetchActive, foreignFetchPaths } from '../../src/shared/folders/mirror-fetch.js'
import { mirrorIdleForTests, runMaterializeTick } from '../../src/shared/folders/mirror-pass.js'
import { setForeignEnabled, unmountForeignFolder } from '../../src/shared/folders/foreign-verbs.js'
import { getForeignMount } from '../../src/shared/folders/mount-store.js'

// Everything that stops a mirror was written for the one file it was fetching. With several under
// way, each of them has to be cancelled, reported and released.

const hashOf = (i) => String(i).padStart(2, '0').repeat(32)
const COUNT = 12
const LAND_FIRST = 4

// The first files land at once, which widens the window; the rest hang until they are cancelled.
async function severalInFlight(t) {
  const ctx = await setupSelfMirror(t, { files: { 'seed.txt': 'seed' } })
  const entries = Array.from({ length: COUNT }, (_, i) => ({ relPath: `f${i}.txt`, contentHash: hashOf(i), size: 4 }))
  const listed = overlayBackend.listPeerWithMeta
  overlayBackend.listPeerWithMeta = async () => ({ entries, complete: true, total: COUNT, totalBytes: 0 })
  const overlay = getOverlay()
  const { fetchFile, cancelFetch, notifyTransferStopped } = overlay
  const spy = { hanging: new Map(), asked: [], cancelled: [], stopped: [] }
  overlay.fetchFile = async (hash, { destPath }) => {
    spy.asked.push(hash)
    if (spy.asked.length <= LAND_FIRST) { fs.writeFileSync(destPath, 'ok'); return { destPath } }
    return new Promise((resolve, reject) => spy.hanging.set(hash, { resolve, reject }))
  }
  overlay.cancelFetch = (hash, opts) => {
    spy.cancelled.push([hash, opts.discardPartial])
    spy.hanging.get(hash)?.reject(Object.assign(new Error('cancelled'), { code: 'ECANCELLED' }))
    return true
  }
  overlay.notifyTransferStopped = (hash) => { spy.stopped.push(hash); return true }
  t.teardown(() => { overlayBackend.listPeerWithMeta = listed; Object.assign(overlay, { fetchFile, cancelFetch, notifyTransferStopped }) }, { order: -1 })

  const pass = runMaterializeTick(ctx.spaceId, ctx.share.id)
  await waitFor(() => spy.hanging.size === LAND_FIRST + 1, 5000, { interval: 5 })
  return { ...ctx, spy, pass, inFlight: [...spy.hanging.keys()].sort() }
}

test('every file under way reads as downloading', async (t) => {
  const { spaceId, share, spy, pass, inFlight } = await severalInFlight(t)
  const rows = inFlight.map((hash) => `f${Number(hash.slice(0, 2))}.txt`).sort()
  t.alike(foreignFetchPaths(spaceId, share.id).sort(), rows)
  t.ok(rows.every((relPath) => foreignFetchActive(spaceId, share.id, relPath)))
  t.absent(foreignFetchActive(spaceId, share.id, 'f0.txt'), 'a landed one does not')
  await setForeignEnabled(spaceId, share.id, false)
  await pass
  t.is(spy.asked.length, LAND_FIRST + inFlight.length, 'and the stopped pass asked for nothing more')
})

test('a pause cancels every file and an unmount after it tells each holder', async (t) => {
  const { spaceId, share, spy, pass, inFlight } = await severalInFlight(t)
  await setForeignEnabled(spaceId, share.id, false)
  t.alike(spy.cancelled.sort(), inFlight.map((hash) => [hash, false]), 'each cancelled once, its partial kept')
  await pass
  t.alike(foreignFetchPaths(spaceId, share.id), [])
  t.is(fetchSlotStats().held, 0, 'every slot was given back')
  t.alike(spy.stopped, [], 'no holder was told we stopped yet')
  await unmountForeignFolder(spaceId, share.id)
  t.alike(spy.stopped.sort(), inFlight, 'the unmount told every one')
})

test('an unmount discards every partial and leaves nothing behind', async (t) => {
  const { spaceId, share, spy, pass, inFlight } = await severalInFlight(t)
  await unmountForeignFolder(spaceId, share.id)
  t.alike(spy.cancelled.sort(), inFlight.map((hash) => [hash, true]))
  await pass
  await mirrorIdleForTests()
  t.is(fetchSlotStats().held, 0)
  t.is(await getForeignMount(spaceId, share.id), null, 'and the trailing pass did not bring the mount back')
})

// REGRESSION guard for the offline rule with a wide window: a holder gone mid-pass costs the asks
// already out, never one per remaining file.
test('an owner who vanishes with files under way is asked for no further file', async (t) => {
  const { spy, pass, inFlight } = await severalInFlight(t)
  const asked = spy.asked.length
  for (const { resolve } of spy.hanging.values()) resolve(null)
  await pass
  t.is(spy.asked.length, asked, `the ${inFlight.length} asks already out were the last`)
})
