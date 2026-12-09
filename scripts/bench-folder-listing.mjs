// Benchmark what one change costs a folder listing: an own share of N files in D folders, read as
// the window reads it (the top page, one folder's page and the share's numbers), again after each
// change. `oneFile` changes a single entry between reads; `flush` adds a batch of F new files, as
// an index in progress does. The catalog is a local bee, so the numbers are the listing's own.
// Run under bare:  bare scripts/bench-folder-listing.mjs [N=50000] [D=200] [F=500] [runs=20]
import { freshPeer } from '../test/helpers/store.js'
import { createSpace } from '../src/shared/spaces/space-lifecycle.js'
import { getLocalPublicKeyHex } from '../src/shared/spaces/profile.js'
import { ownCatalog, advertise } from '../src/shared/shares/own-catalog.js'
import { listShareFolder } from '../src/shared/shares/share-listing.js'
import { overlayBackend } from '../src/shared/transfer/overlay/index.js'

const N = Number(Bare.argv[2] || 50000)
const D = Number(Bare.argv[3] || 200)
const F = Number(Bare.argv[4] || 500)
const runs = Number(Bare.argv[5] || 20)
const SHARE_ID = 'bench'

const teardowns = []
const harness = { teardown: (fn, { order = 0 } = {}) => teardowns.push({ fn, order }) }

await freshPeer(harness)
const { spaceId } = await createSpace('Bench')
const share = { id: SHARE_ID, name: 'Bench', owner: getLocalPublicKeyHex() }
const pathOf = (i) => `dir-${String(i % D).padStart(4, '0')}/file-${String(i).padStart(7, '0')}.bin`

const bee = await ownCatalog(spaceId)
let next = 0
async function addFiles(count) {
  const batch = bee.batch()
  for (let i = 0; i < count; i++) await batch.put('file/' + SHARE_ID + '/' + pathOf(next++), { size: 8, mtime: 1, contentHash: 'h' })
  await batch.flush()
}
await addFiles(N)

// The reads one change costs a window showing one open folder.
async function view() {
  const t0 = Date.now()
  await Promise.all([
    listShareFolder(spaceId, share, overlayBackend, { limit: 100 }),
    listShareFolder(spaceId, share, overlayBackend, { dir: 'dir-0000', limit: 100 }),
    listShareFolder(spaceId, share, overlayBackend, { limit: 0 }),
  ])
  return Date.now() - t0
}

async function measure(change) {
  const times = []
  for (let i = 0; i < runs; i++) {
    await change(i)
    times.push(await view())
  }
  times.sort((a, b) => a - b)
  return { medianMs: times[Math.floor(times.length / 2)], p95Ms: times[Math.min(times.length - 1, Math.ceil(times.length * 0.95) - 1)] }
}

const coldMs = await view()
const unchanged = await measure(async () => {})
const oneFile = await measure((i) => advertise(spaceId, SHARE_ID, pathOf(i * D), { size: 9 + i, mtime: 2, contentHash: 'h' }))
const flush = await measure(() => addFiles(F))

console.log(JSON.stringify({ files: N, folders: D, flushOf: F, runs, coldMs, unchanged, oneFile, flush }, null, 2))

for (const { fn } of teardowns.sort((a, b) => a.order - b.order)) await fn()
