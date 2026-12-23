import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer, connectInSpace } from '../helpers/peer.js'
import { mkTmpDir, patternedBytes, mkStoreDir } from '../helpers/fixtures.js'
import { scaled } from '../helpers/timing.js'
import { EMPTY_RULE, markFolder, markFile } from '../../src/shared/contract/selection-rule.js'
import { BATCH_MAX_ITEMS } from '../../src/shared/contract/limits.js'

// A selection is a rule the worker resolves against the catalog: a member ticks a folder it never
// opened, and its files download with their folders kept. The window holds only the rows in view,
// so neither the summary nor the batch may depend on rows it loaded.
const FILES = { 'a.txt': 1, 'Contracts/a.txt': 2, 'Contracts/b.txt': 3, 'Photos/raw/x.bin': 4 }

test('a ticked folder downloads everything below it, by rule',
  { timeout: scaled(180000) }, async (t) => {
    const bootstrap = await localTestnet(t)
    const A = await launchPeer(t, { bootstrap, displayName: 'Alice', storage: mkStoreDir(t) })
    const B = await launchPeer(t, { bootstrap, displayName: 'Bob', downloads: mkTmpDir(t) })
    const spaceId = await connectInSpace(t, A, B)
    const aKey = (await A.request('profile:get')).personKey

    const share = await A.request('share:create', { spaceId, name: 'Handover', contentMode: 'overlay' })
    const folder = mkTmpDir(t)
    const bytes = {}
    for (const [rel, seed] of Object.entries(FILES)) {
      const abs = path.join(folder, ...rel.split('/'))
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      bytes[rel] = patternedBytes(64 * 1024 + seed, seed)
      fs.writeFileSync(abs, bytes[rel])
    }
    const scanDone = A.waitFor('event:owned-folder-scan-completed', (m) => m.shareId === share.id)
    await A.request('owned-folder:mount', { spaceId, shareId: share.id, mountPath: folder })
    await scanDone

    const listing = { spaceId, ownerKey: aKey, shareId: share.id }
    const top = { ...listing, dir: '', filter: '', offset: 0, limit: 100 }
    await B.until('share:list-folder', top, (res) => res?.complete && res.total === 4 && res.folders.every((f) => f.preparing === 0), { ms: 60000 })

    // Contracts ticked, one file in it unticked: the folder's rows were never read.
    const rule = JSON.stringify(markFile(markFolder(EMPTY_RULE, 'Contracts', true, ''), 'Contracts/b.txt', false, ''))
    const before = await B.request('share:selection-summary', { ...listing, rule, filter: '' })
    t.alike(before, { count: 1, bytes: bytes['Contracts/a.txt'].length, hidden: 0, onDevice: 0, download: 1, downloadBytes: bytes['Contracts/a.txt'].length, complete: true })

    const landed = B.waitFor('event:transfer-complete', (m) => m.path === '/Handover/Contracts/a.txt', 120000)
    const named = B.waitFor('event:download-batch-progress', (m) => m.shareId === share.id, 120000)
    const res = await B.request('share:read-selection', { ...listing, rule })
    const batch = await named
    t.alike([batch.spaceId, batch.relPaths, batch.bytes], [spaceId, ['Contracts/a.txt'], bytes['Contracts/a.txt'].length], 'the caller is told what the batch holds before its files start')
    t.alike(res, { started: 1, alreadyHere: 0, waitingOnOwner: 0, removed: 0, failed: 0, relPaths: ['Contracts/a.txt'], bytes: bytes['Contracts/a.txt'].length })
    await landed
    const expected = path.join(B.downloads, 'Handover', 'Contracts', 'a.txt')
    t.ok(fs.readFileSync(expected).equals(bytes['Contracts/a.txt']), 'the ticked file landed under its folder')
    t.absent(fs.existsSync(path.join(B.downloads, 'Handover', 'Contracts', 'b.txt')), 'the unticked one did not')

    await B.until('share:selection-summary', { ...listing, rule, filter: '' }, (s) => s?.onDevice === 1 && s.download === 0, { ms: 60000 })
    const after = await B.until('share:list-folder', top, (r) => r?.onDevice === 1, { ms: 60000 })
    t.alike(after.folders.map((f) => [f.path, f.onDevice]), [['Contracts', 1], ['Photos', 0]], 'the folder row counts what landed')
    t.alike(await B.request('share:list-under-way', listing), { entries: [], notStarted: { files: 0, bytes: 0 }, run: null }, 'nothing is under way any more')

    // Everything, by the top box: what is here already starts nothing.
    const all = JSON.stringify(markFolder(EMPTY_RULE, '', true, ''))
    const completions = ['a.txt', 'Contracts/b.txt', 'Photos/raw/x.bin'].map((rel) => B.waitFor('event:transfer-complete', (m) => m.path === '/Handover/' + rel, 120000))
    const rest = await B.request('share:read-selection', { ...listing, rule: all })
    t.alike([rest.started, rest.alreadyHere, rest.relPaths.length], [3, 1, 4])
    await Promise.all(completions)
    t.ok(fs.readFileSync(path.join(B.downloads, 'Handover', 'Photos', 'raw', 'x.bin')).equals(bytes['Photos/raw/x.bin']), 'a nested file keeps its path')

    t.is((await B.request('share:read-selection', { ...listing, rule: JSON.stringify(EMPTY_RULE) })).started, 0, 'an empty rule asks for nothing')
    await t.exception(B.request('share:read-selection', { ...listing, rule: '{"dirs":1}' }), /not a rule/, 'a malformed rule is refused')
    await t.exception(A.request('share:selection-summary', { ...listing, rule: all, filter: '' }), /own folder/, 'an owner has nothing to select for download')

    A.kill()
  })

// A rule names no file, so the cap on a request that lists its files does not bind it: the top box
// of a folder larger than that cap is taken as one batch, and every file of it arrives.
test('ticking a folder larger than a named batch starts all of it',
  { timeout: scaled(240000) }, async (t) => {
    const bootstrap = await localTestnet(t)
    const A = await launchPeer(t, { bootstrap, displayName: 'Alice', storage: mkStoreDir(t) })
    const B = await launchPeer(t, { bootstrap, displayName: 'Bob', downloads: mkTmpDir(t) })
    const spaceId = await connectInSpace(t, A, B)
    const aKey = (await A.request('profile:get')).personKey

    const N = BATCH_MAX_ITEMS + 1
    const share = await A.request('share:create', { spaceId, name: 'Plates', contentMode: 'overlay' })
    const folder = mkTmpDir(t)
    for (let i = 0; i < N; i++) fs.writeFileSync(path.join(folder, 'f' + String(i).padStart(5, '0') + '.txt'), 'plate-' + i)
    let statusFrames = 0
    B.on('event:decoration', (m) => { if (m.phase === 'preparing') statusFrames++ })
    const scanDone = A.waitFor('event:owned-folder-scan-completed', (m) => m.shareId === share.id, 120000)
    await A.request('owned-folder:mount', { spaceId, shareId: share.id, mountPath: folder })
    await scanDone

    const listing = { spaceId, ownerKey: aKey, shareId: share.id }
    const top = { ...listing, dir: '', filter: '', offset: 0, limit: 1 }
    await B.until('share:list-folder', top, (res) => res?.complete && res.total === N, { ms: 120000 })
    // REGRESSION (FIX-792: an owner sent a member two status frames for every file it indexed,
    // however small. A large folder outran the member's frame budget, and the member could cut
    // the owner off as a flood and never see the folder.)
    t.ok(statusFrames < 64, 'the member got a handful of status frames, not two per file: ' + statusFrames)

    const all = JSON.stringify(markFolder(EMPTY_RULE, '', true, ''))
    const summary = await B.request('share:selection-summary', { ...listing, rule: all, filter: '' })
    t.alike([summary.count, summary.download], [N, N], 'the rule covers every file')
    const res = await B.request('share:read-selection', { ...listing, rule: all })
    t.alike([res.started, res.failed, res.relPaths.length], [N, 0, N], 'one batch takes every file')
    // REGRESSION (FIX-793: the owner admitted 32 file requests and dropped the rest unanswered, so
    // each one waited out the member's 30 s stall timeout and a batch landed 32 files per 30 s.)
    await B.until('share:list-folder', top, (r) => r?.onDevice === N, { ms: 150000, every: 1000 })

    A.kill()
  })
