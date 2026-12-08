import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer, connectInSpace } from '../helpers/peer.js'
import { mkTmpDir, patternedBytes } from '../helpers/fixtures.js'
import { scaled } from '../helpers/timing.js'

// The transfers list shows everything moving, a mirrored folder included: one row for the folder
// while files of it are still to come, in the state a single download would be in, and no row once
// the folder is whole.
//
// The mirror is mounted while its owner is away, so the folder stays short of files for as long as
// the test needs it to: on loopback a mirror of a reachable owner is whole within a poll.
test('a mirrored folder is listed while it is short of files, and gone once it is whole',
  { timeout: scaled(240000) }, async (t) => {
    const bootstrap = await localTestnet(t)
    const aStore = path.join(mkTmpDir(t), 'app-storage')
    const A = await launchPeer(t, { bootstrap, displayName: 'Alice', storage: aStore })
    const B = await launchPeer(t, { bootstrap, displayName: 'Bob' })
    const spaceId = await connectInSpace(t, A, B)
    const aKey = (await A.request('profile:get')).personKey

    const share = await A.request('share:create', { spaceId, name: 'Set' })
    const folder = mkTmpDir(t)
    const names = ['1.bin', '2.bin', '3.bin']
    for (const [i, n] of names.entries()) fs.writeFileSync(path.join(folder, n), patternedBytes(8 * 1024, i + 3))
    const scanDone = A.waitFor('event:owned-folder-scan-completed', (m) => m.shareId === share.id)
    await A.request('owned-folder:mount', { spaceId, shareId: share.id, mountPath: folder })
    await scanDone
    await B.until('share:list-files', { spaceId, ownerKey: aKey, shareId: share.id },
      (f) => names.every((n) => f?.entries?.some((e) => e.relPath === n)), { ms: 60000, every: 250 })
    t.alike(await B.request('transfers:list', {}), [], 'a folder that is only browsed is no transfer')

    await A.request('shutdown').catch(() => {})
    await B.until('members:online', { spaceId }, (o) => !o.includes(aKey), { ms: 90000 })

    const mirrorDir = mkTmpDir(t)
    await B.request('foreign-folder:mount', { spaceId, shareId: share.id, ownerKey: aKey, mountPath: mirrorDir })
    const rowsOf = (groups) => (groups || []).flatMap((g) => g.mirrors.map((m) => ({ ...m, spaceId: g.spaceId })))
    const stateIs = (state) => (groups) => rowsOf(groups)[0]?.state === state

    const waiting = rowsOf(await B.until('transfers:list', {}, stateIs('waiting'), { ms: 60000, every: 250 }))
    t.is(waiting.length, 1, 'one row for the folder, not one per file')
    t.alike([waiting[0].spaceId, waiting[0].shareId, waiting[0].name, waiting[0].ownerName, waiting[0].ownerKey], [spaceId, share.id, 'Set', 'Alice', aKey])

    t.alike(await B.request('transfers:pause-all', {}), { count: 1 }, 'Pause Downloads reaches the folder')
    await B.until('transfers:list', {}, stateIs('paused'), { ms: 30000, every: 250 })
    t.alike(await B.request('transfers:resume-all', {}), { count: 1 }, 'and Resume Downloads brings it back')
    await B.until('transfers:list', {}, stateIs('waiting'), { ms: 30000, every: 250 })

    await launchPeer(t, { bootstrap, displayName: 'Alice', storage: aStore })
    await B.until('members:online', { spaceId }, (o) => o.includes(aKey), { ms: 90000 })
    await B.until('transfers:list', {}, (groups) => rowsOf(groups).length === 0, { ms: 90000, every: 250 })
    for (const n of names) t.ok(fs.existsSync(path.join(mirrorDir, n)), `${n} is on this device`)
  })
