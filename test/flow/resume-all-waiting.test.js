import test from 'brittle'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer, connectInSpace } from '../helpers/peer.js'
import { mkTmpDir, patternedBytes } from '../helpers/fixtures.js'
import { scaled } from '../helpers/timing.js'

// Resume All on a one-slot gate. The slot count comes from the worker's own settings file, written
// before it boots; the download cap keeps each fetch open long enough for a poll to see the queue.
const NAMES = ['a.bin', 'b.bin', 'c.bin', 'd.bin', 'e.bin']
const CLICKED = 'z-clicked.bin'
const SIZE = 2 * 1024 * 1024
const SLOW_KBPS = 512

const identity = () => ({ identityKEK: crypto.randomBytes(32).toString('hex') })
const storeDir = (t) => path.join(mkTmpDir(t), 'app-storage')

async function pausedBatch(t) {
  const bootstrap = await localTestnet(t)
  const alice = { bootstrap, displayName: 'Alice', storage: storeDir(t), flags: identity() }
  const bob = { bootstrap, displayName: 'Bob', storage: storeDir(t), downloads: mkTmpDir(t), flags: identity() }
  fs.writeFileSync(path.join(path.dirname(bob.storage), 'settings.json'), JSON.stringify({ network: { downloadConcurrency: 1, downloadKBps: SLOW_KBPS } }))
  const A = await launchPeer(t, alice)
  const B = await launchPeer(t, bob)
  const spaceId = await connectInSpace(t, A, B)
  const ownerKey = (await A.request('profile:get')).personKey

  const share = await A.request('share:create', { spaceId, name: 'Vault', contentMode: 'overlay' })
  const folder = mkTmpDir(t)
  const bytes = new Map([...NAMES, CLICKED].map((name, i) => [name, patternedBytes(SIZE, 31 + i)]))
  for (const [name, content] of bytes) fs.writeFileSync(path.join(folder, name), content)
  const scanDone = A.waitFor('event:owned-folder-scan-completed', (m) => m.shareId === share.id)
  await A.request('owned-folder:mount', { spaceId, shareId: share.id, mountPath: folder })
  await scanDone

  const listing = { spaceId, ownerKey, shareId: share.id }
  await untilRows(B, listing, (rows) => rows.length === bytes.size && rows.every((e) => e.status === 'remote'))
  await B.request('share:read-files', { ...listing, relPaths: NAMES })
  await untilRows(B, listing, (rows) => names(rows, 'downloading').length === 1)
  await B.request('transfers:pause-all', {})
  await untilRows(B, listing, (rows) => names(rows, 'paused-interrupted').length === NAMES.length)
  return { A, B, alice, bob, listing, bytes }
}

const names = (rows, status) => rows.filter((e) => e.status === status).map((e) => e.relPath)

async function untilRows(peer, listing, pred, opts = { ms: 60000 }) {
  const res = await peer.until('share:list-files', listing, (l) => Array.isArray(l?.entries) && pred(l.entries), opts)
  return res.entries
}

const queuedBehindOne = (rows) => names(rows, 'downloading').length === 1 && names(rows, 'waiting').length === NAMES.length - 1

function assertLanded(t, peer, bytes, wanted) {
  for (const name of wanted) t.ok(fs.readFileSync(path.join(peer.downloads, 'Vault', name)).equals(bytes.get(name)), name + ' landed byte-exact')
}

test('REGRESSION (FIX-RESUME-ALL-CAP: Resume All started every paused file at once): resumed files wait for a slot, and a click goes ahead of them',
  { timeout: scaled(240000) }, async (t) => {
    const { A, B, listing, bytes } = await pausedBatch(t)

    t.is((await B.request('transfers:resume-all', {})).count, NAMES.length, 'every paused file resumed')
    const queued = await untilRows(B, listing, (rows) => names(rows, 'paused-interrupted').length === 0)
    t.ok(queuedBehindOne(queued), 'one file downloads and the rest read Waiting')

    await B.request('share:read-file', { ...listing, relPath: CLICKED })
    const clicked = await untilRows(B, listing, (rows) => !names(rows, 'remote').includes(CLICKED))
    t.ok(names(clicked, 'downloading').includes(CLICKED), 'a file clicked meanwhile starts at once')
    t.ok(names(clicked, 'waiting').length > 0, 'while resumed files still wait')

    await B.request('transfers:pause-all', {})
    await untilRows(B, listing, (rows) => names(rows, 'paused-interrupted').length + names(rows, 'downloaded').length === bytes.size)
    t.pass('Pause All reaches the files that wait')

    await B.request('transfers:resume-all', {})
    const again = await untilRows(B, listing, (rows) => names(rows, 'paused-interrupted').length === 0 && names(rows, 'waiting').length >= 2)
    const [held, dropped] = again.filter((e) => e.status === 'waiting').slice(-2)
    await B.request('files:pause-download', { transferId: held.transferId })
    await B.request('files:cancel-download', { transferId: dropped.transferId })
    await untilRows(B, listing, (rows) => names(rows, 'paused-interrupted').includes(held.relPath) && names(rows, 'remote').includes(dropped.relPath))
    t.pass('a waiting resumed file can be paused or cancelled on its own')

    await B.request('settings:set-bandwidth', { downloadKBps: 0 })
    const rest = [...bytes.keys()].filter((n) => n !== held.relPath && n !== dropped.relPath)
    const settled = await untilRows(B, listing, (rows) => rest.every((n) => names(rows, 'downloaded').includes(n)), { ms: 120000 })
    t.alike(names(settled, 'paused-interrupted'), [held.relPath], 'the paused one stays paused')
    t.alike(names(settled, 'remote'), [dropped.relPath], 'and the cancelled one stays gone')
    assertLanded(t, B, bytes, rest)

    A.kill()
  })

test('resumed files that wait for a slot survive the owner leaving and a restart',
  { timeout: scaled(300000) }, async (t) => {
    const { A, B, alice, bob, listing, bytes } = await pausedBatch(t)
    await B.request('transfers:resume-all', {})
    await untilRows(B, listing, queuedBehindOne)

    A.kill()
    await untilRows(B, listing, (rows) => names(rows, 'paused-offline').length === NAMES.length, { ms: 90000 })
    t.pass('without the owner every row waits for them')
    const back = await launchPeer(t, alice)
    await untilRows(B, listing, queuedBehindOne, { ms: 90000 })
    t.pass('the owner returns and the rows queue again, one at a time')

    B.kill()
    const restarted = await launchPeer(t, { ...bob, setProfile: false })
    await untilRows(restarted, listing, queuedBehindOne, { ms: 90000 })
    t.pass('and after a restart')
    await restarted.request('settings:set-bandwidth', { downloadKBps: 0 })
    await untilRows(restarted, listing, (rows) => NAMES.every((n) => names(rows, 'downloaded').includes(n)), { ms: 120000 })
    assertLanded(t, restarted, bytes, NAMES)

    back.kill()
  })
