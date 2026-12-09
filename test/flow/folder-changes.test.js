import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer, connectInSpace } from '../helpers/peer.js'
import { mkTmpDir, patternedBytes, mkStoreDir } from '../helpers/fixtures.js'
import { scaled } from '../helpers/timing.js'

// A reader follows a folder by asking what changed since its token. Asks until `done` holds for
// everything answered so far, and returns it with the kinds of answer it took to get there.
async function follow(peer, listing, since, done, ms = 60000) {
  const seen = { rows: new Map(), relisted: new Set(), kinds: [], token: since, last: null }
  const deadline = Date.now() + scaled(ms)
  while (Date.now() < deadline) {
    const res = await peer.request('share:changes', { ...listing, filter: '', since: seen.token })
    seen.kinds.push(res.kind)
    seen.token = res.token
    seen.last = res
    for (const row of res.rows) seen.rows.set(row.relPath, row)
    for (const dir of res.relisted) seen.relisted.add(dir)
    if (done(seen)) return seen
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error('changes never arrived: ' + JSON.stringify({ kinds: seen.kinds, rows: [...seen.rows.keys()] }))
}

test('a change in a shared folder reaches the owner and a member as the rows it touched',
  { timeout: scaled(180000) }, async (t) => {
    const bootstrap = await localTestnet(t)
    const A = await launchPeer(t, { bootstrap, displayName: 'Alice', storage: mkStoreDir(t) })
    const B = await launchPeer(t, { bootstrap, displayName: 'Bob', downloads: mkTmpDir(t) })
    const spaceId = await connectInSpace(t, A, B)
    const aKey = (await A.request('profile:get')).personKey

    const share = await A.request('share:create', { spaceId, name: 'Dailies', contentMode: 'overlay' })
    const folder = mkTmpDir(t)
    fs.mkdirSync(path.join(folder, 'reel'))
    for (const [rel, seed] of [['a.bin', 1], ['reel/b.bin', 2], ['reel/c.bin', 3]]) fs.writeFileSync(path.join(folder, rel), patternedBytes(64 * 1024 + seed, seed))
    const scanDone = A.waitFor('event:owned-folder-scan-completed', (m) => m.shareId === share.id)
    await A.request('owned-folder:mount', { spaceId, shareId: share.id, mountPath: folder })
    await scanDone

    const listing = { spaceId, ownerKey: aKey, shareId: share.id }
    const top = { ...listing, dir: '', filter: '', offset: 0, limit: 100 }
    const settled = (res) => res?.complete && res.total === 3 && res.folders.every((f) => f.preparing === 0) && res.entries.every((e) => e.hash)
    await A.until('share:list-folder', top, settled, { ms: 60000 })
    const before = await B.until('share:list-folder', top, settled, { ms: 60000 })
    const hashBefore = before.entries.find((e) => e.relPath === 'a.bin').hash

    // A token first, then the pages it will be followed from.
    const ownerStart = await A.request('share:changes', { ...listing, filter: '', since: '' })
    const memberStart = await B.request('share:changes', { ...listing, filter: '', since: '' })
    t.alike([ownerStart.kind, memberStart.kind, memberStart.total], ['unknown', 'unknown', 3], 'no token yet: a place to start from, and the numbers')

    fs.writeFileSync(path.join(folder, 'a.bin'), patternedBytes(64 * 1024 + 9, 9))
    await A.request('event:owned-folder-fs-event', { shareId: share.id, action: 'change', relPath: 'a.bin', absPath: path.join(folder, 'a.bin') })
    const republished = (seen) => { const row = seen.rows.get('a.bin'); return Boolean(row?.hash) && row.hash !== hashBefore }
    const owner = await follow(A, listing, ownerStart.token, republished)
    const member = await follow(B, listing, memberStart.token, republished)
    for (const [who, seen] of [['the owner', owner], ['the member', member]]) {
      t.absent(seen.kinds.includes('unknown') || seen.kinds.includes('many'), who + ' was handed the change, not told to read again')
      t.alike([...seen.rows.keys()], ['a.bin'], who + ' got the one row that changed')
      t.alike([...seen.relisted], [], 'and no folder to read again')
    }
    t.is(member.rows.get('a.bin').status, 'remote')

    fs.writeFileSync(path.join(folder, 'reel', 'd.bin'), patternedBytes(1024, 4))
    await A.request('event:owned-folder-fs-event', { shareId: share.id, action: 'add', relPath: 'reel/d.bin', absPath: path.join(folder, 'reel', 'd.bin') })
    const added = await follow(B, listing, member.token, (seen) => Boolean(seen.rows.get('reel/d.bin')?.hash))
    t.absent(added.kinds.includes('unknown'), 'a new file is followed too')
    t.alike([...added.relisted], ['reel'], 'its folder is read again')
    t.alike([added.last.total, added.last.folders.map((f) => [f.path, f.fileCount])], [4, [['reel', 3]]], 'with the numbers above it')

    const landed = B.waitFor('event:transfer-complete', (m) => m.path === '/Dailies/reel/b.bin', 120000)
    await B.request('share:read-file', { ...listing, relPath: 'reel/b.bin' })
    await landed
    const download = await follow(B, listing, added.token, (seen) => seen.rows.get('reel/b.bin')?.status === 'downloaded')
    t.absent(download.kinds.includes('unknown'), 'the member\'s own download is followed')
    t.ok(download.rows.has('reel/b.bin'), 'as its row')
    t.is(download.last.onDevice, 1)

    A.kill()
  })
