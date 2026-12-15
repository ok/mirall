import test from 'brittle'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer, connectInSpaceWithApproval } from '../helpers/peer.js'
import { mkTmpDir, patternedBytes } from '../helpers/fixtures.js'
import { scaled } from '../helpers/timing.js'

// A loose file whose folder is away (an unmounted network share, an unplugged disk) stays shared:
// the owner reads it missing on disk, a member reads Not available with the reason, and a download
// asked for meanwhile waits for the folder's return. The folder renamed away stands in for the
// share going.
const kekHex = () => crypto.randomBytes(32).toString('hex')
const idStore = (t) => path.join(mkTmpDir(t), 'app-storage')
const v2flags = () => ({ identityKEK: kekHex() })
// The owner notices a folder's return on its presence sweep, once a minute.
const RETURN_MS = 120000

function sharedFolder(t) {
  const volume = path.join(mkTmpDir(t), 'volume')
  fs.mkdirSync(volume, { recursive: true })
  return {
    volume,
    unmount: () => fs.renameSync(volume, volume + '-away'),
    remount: () => fs.renameSync(volume + '-away', volume),
  }
}

const rowOf = (files, name) => files.find((e) => e.path === '/' + name)
const statusIs = (name, status) => (files) => rowOf(files, name)?.status === status

test('REGRESSION (loose source on a folder that is away): both sides read it missing, a download waits, and the return serves it',
  { timeout: scaled(300000) }, async (t) => {
    const bootstrap = await localTestnet(t)
    const A = await launchPeer(t, { bootstrap, displayName: 'Alice', storage: idStore(t), downloads: mkTmpDir(t), flags: v2flags() })
    const B = await launchPeer(t, { bootstrap, displayName: 'Bob', storage: idStore(t), downloads: mkTmpDir(t), flags: v2flags() })
    const spaceId = await connectInSpaceWithApproval(t, A, B)
    const aKey = (await A.request('profile:get')).personKey

    const folder = sharedFolder(t)
    const bytes = patternedBytes(64 * 1024, 3)
    fs.writeFileSync(path.join(folder.volume, 'grade.mov'), bytes)
    await A.request('files:add', { spaceId, filePath: path.join(folder.volume, 'grade.mov'), fileName: 'grade.mov', fileSize: bytes.length })
    await B.untilFiles(spaceId, statusIs('grade.mov', 'remote'), { ms: 60000 })

    folder.unmount()
    await A.untilFiles(spaceId, statusIs('grade.mov', 'source-missing'), { ms: 60000 })
    await B.untilFiles(spaceId, statusIs('grade.mov', 'source-missing'), { ms: 30000 })
    t.pass('the owner reads it missing on disk, the member reads why it is not available')

    const res = await B.request('files:download', { spaceId, path: '/grade.mov', ownerKey: aKey })
    t.ok(res?.queued, 'a download asked for meanwhile is kept, as for an offline owner')

    const done = B.waitFor('event:transfer-complete', (m) => m.path === '/grade.mov', RETURN_MS)
    folder.remount()
    await A.untilFiles(spaceId, statusIs('grade.mov', 'synced'), { ms: RETURN_MS })
    const completed = await done
    t.ok(fs.readFileSync(completed.localPath).equals(bytes), 'the kept download completes once the folder is back')
  })

test('REGRESSION (loose source on a folder that is away): an owner starting while the folder is away keeps the file shared',
  { timeout: scaled(300000) }, async (t) => {
    const bootstrap = await localTestnet(t)
    const aStore = idStore(t)
    const aFlags = v2flags()
    let A = await launchPeer(t, { bootstrap, displayName: 'Alice', storage: aStore, downloads: mkTmpDir(t), flags: aFlags })
    const B = await launchPeer(t, { bootstrap, displayName: 'Bob', storage: idStore(t), downloads: mkTmpDir(t), flags: v2flags() })
    const spaceId = await connectInSpaceWithApproval(t, A, B)
    const aKey = (await A.request('profile:get')).personKey

    const folder = sharedFolder(t)
    fs.writeFileSync(path.join(folder.volume, 'poster.png'), 'pixels')
    await A.request('files:add', { spaceId, filePath: path.join(folder.volume, 'poster.png'), fileName: 'poster.png', fileSize: 6 })
    await B.untilFiles(spaceId, statusIs('poster.png', 'remote'), { ms: 60000 })

    A.kill()
    await B.until('members:online', { spaceId }, (o) => !o.includes(aKey), { ms: 90000 })
    folder.unmount()
    A = await launchPeer(t, { bootstrap, displayName: 'Alice', storage: aStore, downloads: mkTmpDir(t), flags: aFlags })

    await A.untilFiles(spaceId, statusIs('poster.png', 'source-missing'), { ms: 60000 })
    await B.untilFiles(spaceId, statusIs('poster.png', 'source-missing'), { ms: 60000 })
    t.pass('still listed on both sides, marked missing')

    folder.remount()
    await B.untilFiles(spaceId, statusIs('poster.png', 'remote'), { ms: RETURN_MS })
    t.pass('available again once the folder is back')
  })

// A folder and a loose file read alike to a member: the owner's folder whose root is gone shows its
// card Not available and its files source-missing, where before they read Available.
test('a member reads an owner\'s folder whose root is gone as not available, card and rows alike',
  { timeout: scaled(300000) }, async (t) => {
    const bootstrap = await localTestnet(t)
    const A = await launchPeer(t, { bootstrap, displayName: 'Alice', storage: idStore(t), downloads: mkTmpDir(t), flags: v2flags() })
    const B = await launchPeer(t, { bootstrap, displayName: 'Bob', storage: idStore(t), downloads: mkTmpDir(t), flags: v2flags() })
    const spaceId = await connectInSpaceWithApproval(t, A, B)
    const aKey = (await A.request('profile:get')).personKey

    const folder = sharedFolder(t)
    fs.writeFileSync(path.join(folder.volume, 'cut.mov'), 'frames')
    const share = await A.request('share:create', { spaceId, name: 'Projects', contentMode: 'overlay' })
    const scanDone = A.waitFor('event:owned-folder-scan-completed', (m) => m.shareId === share.id)
    await A.request('owned-folder:mount', { spaceId, shareId: share.id, mountPath: folder.volume })
    await scanDone

    const listing = { spaceId, ownerKey: aKey, shareId: share.id }
    const rowIs = (status) => (list) => Array.isArray(list?.entries) && list.entries.some((e) => e.relPath === 'cut.mov' && e.status === status)
    const card = (missing) => (shares) => shares.some((s) => s.id === share.id && (s.sourceMissing === true) === missing)
    await B.until('share:list-files', listing, rowIs('remote'), { ms: 60000 })
    await B.until('share:list', { spaceId }, card(false), { ms: 30000 })

    folder.unmount()
    await B.until('share:list', { spaceId }, card(true), { ms: RETURN_MS })
    await B.until('share:list-files', listing, rowIs('source-missing'), { ms: 30000 })
    t.pass('the card and its rows say the owner cannot reach the folder')

    folder.remount()
    await B.until('share:list', { spaceId }, card(false), { ms: RETURN_MS })
    await B.until('share:list-files', listing, rowIs('remote'), { ms: 30000 })
    t.pass('and are available again once it is back')
  })
