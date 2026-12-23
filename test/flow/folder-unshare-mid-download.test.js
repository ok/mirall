import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer, connectInSpace } from '../helpers/peer.js'
import { mkTmpDir, patternedBytes, mkStoreDir } from '../helpers/fixtures.js'
import { scaled } from '../helpers/timing.js'

// The folder twin of loose-unshare-mid-download. A removed folder is a tombstone in the owner's
// profile bee and no change to its catalog, so the member ends its downloads from the profile.
test('REGRESSION (FIX-REMOVED-SHARE: a download outlived its folder): an owner who stops sharing ends the member\'s downloads',
  { timeout: scaled(150000) }, async (t) => {
    const bootstrap = await localTestnet(t)
    const A = await launchPeer(t, { bootstrap, displayName: 'Alice', storage: mkStoreDir(t) })
    const B = await launchPeer(t, { bootstrap, displayName: 'Bob', downloads: mkTmpDir(t) })
    const spaceId = await connectInSpace(t, A, B)
    const aKey = (await A.request('profile:get')).personKey
    const share = await A.request('share:create', { spaceId, name: 'Vault', contentMode: 'overlay' })
    const folder = mkTmpDir(t)
    const names = ['one.bin', 'two.bin', 'three.bin']
    names.forEach((name, i) => fs.writeFileSync(path.join(folder, name), patternedBytes(24 * 1024 * 1024, 70 + i)))
    const scanDone = A.waitFor('event:owned-folder-scan-completed', (m) => m.shareId === share.id)
    await A.request('owned-folder:mount', { spaceId, shareId: share.id, mountPath: folder })
    await scanDone
    const listing = { spaceId, ownerKey: aKey, shareId: share.id }
    await B.until('share:list-files', listing, (l) => names.every((n) => l?.entries?.some((e) => e.relPath === n && e.status === 'remote')), { ms: 60000 })

    // Slow enough that nothing can finish before the owner stops sharing.
    await B.request('settings:set-bandwidth', { downloadKBps: 512, uploadKBps: 0 })
    let completed = 0
    B.on('event:transfer-complete', () => { completed++ })
    const flowing = new Promise((resolve) => {
      B.on('event:decoration', (m) => { if (m.channel === 'transfer' && m.bytes > 0) resolve() })
    })
    await B.request('share:read-files', { ...listing, relPaths: names })
    await flowing
    t.is((await B.request('transfers:list', {}))[0]?.downloads.length, 3, 'three downloads under way')

    await A.request('owned-folder:delete', { spaceId, shareId: share.id })
    await B.until('transfers:list', {}, (groups) => groups.every((g) => g.downloads.length === 0), { ms: 20000 })
    t.is(completed, 0, 'none of them finished')
    t.alike(fs.readdirSync(B.downloads, { recursive: true }).filter((f) => String(f).includes('.bin')), [], 'and no partial is left')
    A.kill()
  })
