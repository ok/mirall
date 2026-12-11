import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer, connectInSpace } from '../helpers/peer.js'
import { mkTmpDir, waitForFile } from '../helpers/fixtures.js'
import { scaled } from '../helpers/timing.js'

// A folder admitted at exactly the limit that then GROWS past it keeps what it shares and holds the
// new files back, and says so: the owner's status carries the number waiting, so the folder is not
// quietly incomplete on a member's side. When files leave the folder, the waiting ones are
// published and reach the mirror. End to end across two real peers, through the watcher's path.
test('a folder that grows past the file limit holds the new files back, then syncs them once it has room', { timeout: scaled(240000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  // Alice is admitted at exactly the limit (4 files), then grows to 6.
  const A = await launchPeer(t, { bootstrap, displayName: 'Alice', flags: { maxFilesPerShare: 4 } })
  const B = await launchPeer(t, { bootstrap, displayName: 'Bob' })
  const spaceId = await connectInSpace(t, A, B)
  const aKey = (await A.request('profile:get')).personKey

  const share = await A.request('share:create', { spaceId, name: 'Grow' })
  const folder = mkTmpDir(t)
  for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(folder, 'f' + i + '.txt'), 'seed-' + i)

  const scanDone = A.waitFor('event:owned-folder-scan-completed', (m) => m.shareId === share.id)
  await A.request('owned-folder:mount', { spaceId, shareId: share.id, mountPath: folder })
  await scanDone

  await B.until('share:list', { spaceId }, (l) => l.some((s) => s.id === share.id))
  const mirrorDir = mkTmpDir(t)
  const active = B.waitFor('event:foreign-folder-mount-status',
    (m) => m.shareId === share.id && m.status === 'active', 90000)
  await B.request('foreign-folder:mount', { spaceId, shareId: share.id, ownerKey: aKey, mountPath: mirrorDir })
  await active
  await waitForFile(path.join(mirrorDir, 'f0.txt'), { present: true })

  // Grow the folder PAST the limit. The pass that follows the events counts both files as waiting.
  const grow = async (action, i) => {
    const abs = path.join(folder, 'f' + i + '.txt')
    if (action === 'add') fs.writeFileSync(abs, 'grown-' + i)
    else fs.unlinkSync(abs)
    await A.request('event:owned-folder-fs-event', { shareId: share.id, action, relPath: 'f' + i + '.txt', absPath: abs })
  }
  for (let i = 4; i < 6; i++) await grow('add', i)
  const held = await A.until('owned-folder:index-status', { spaceId, shareId: share.id }, (s) => s?.waiting === 2, { ms: 60000 })
  t.is(held.fileLimit, 4, 'the owner is told the limit with the number waiting')
  for (let i = 4; i < 6; i++) t.absent(fs.existsSync(path.join(mirrorDir, 'f' + i + '.txt')), 'f' + i + '.txt is held back')
  for (let i = 0; i < 4; i++) t.ok(fs.existsSync(path.join(mirrorDir, 'f' + i + '.txt')), 'f' + i + '.txt stays on the mirror')

  // Two files leave the folder, so it has room for the two that wait.
  for (let i = 0; i < 2; i++) await grow('unlink', i)
  await waitForFile(path.join(mirrorDir, 'f4.txt'), { present: true, ms: 120000 })
  await waitForFile(path.join(mirrorDir, 'f5.txt'), { present: true, ms: 120000 })
  t.is(fs.readFileSync(path.join(mirrorDir, 'f5.txt'), 'utf8'), 'grown-5', 'a file that waited arrives byte-exact')
  await A.until('owned-folder:index-status', { spaceId, shareId: share.id }, (s) => s?.waiting === 0, { ms: 60000 })
  t.pass('and nothing is waiting any more')
})
