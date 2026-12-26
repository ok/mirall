import test from 'brittle'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer, connectInSpaceWithApproval } from '../helpers/peer.js'
import { mkTmpDir } from '../helpers/fixtures.js'
import { scaled } from '../helpers/timing.js'

// The shared-folder half of loose-source-unavailable. Each case waits out the owner's sweep, so the
// two are files of their own and CI runs them side by side.
const kekHex = () => crypto.randomBytes(32).toString('hex')
const idStore = (t) => path.join(mkTmpDir(t), 'app-storage')
const v2flags = () => ({ identityKEK: kekHex() })
// The owner notices a folder leaving and returning on its presence sweep, once a minute.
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
