import test from 'brittle'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer, connectInSpace } from '../helpers/peer.js'
import { mkTmpDir, patternedBytes, waitForSize } from '../helpers/fixtures.js'
import { scaled } from '../helpers/timing.js'

const SYSTEM_PATH = {
  darwin: '/System/Library/x',
  linux: '/proc/x',
  win32: 'C:\\Windows\\x',
}[os.platform()] || '/proc/x'

// Relocate re-points an owned folder at a new on-disk location (after the source
// was moved/renamed). The hash-based reconcile must recognize identical content
// at the new path and upload NOTHING — that "no churn" is the whole reason
// relocate beats delete-and-re-add: mirror peers see no drive change.
test('relocating to an identical copy uploads nothing (no mirror churn)', { timeout: scaled(150000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const A = await launchPeer(t, { bootstrap, displayName: 'Alice' })
  const spaceId = (await A.request('space:create', { name: 'Aurora' })).spaceId

  const share = await A.request('share:create', { spaceId, name: 'Notes' })
  const folder = mkTmpDir(t)
  fs.writeFileSync(path.join(folder, 'one.txt'), 'hello')
  fs.writeFileSync(path.join(folder, 'two.txt'), 'world')
  const firstScan = A.waitFor('event:owned-folder-scan-completed', (m) => m.shareId === share.id)
  await A.request('owned-folder:mount', { spaceId, shareId: share.id, mountPath: folder })
  t.is((await firstScan).uploaded, 2, 'initial mount publishes both files')

  // An identical copy at a new location.
  const moved = mkTmpDir(t)
  fs.writeFileSync(path.join(moved, 'one.txt'), 'hello')
  fs.writeFileSync(path.join(moved, 'two.txt'), 'world')

  const reScan = A.waitFor('event:owned-folder-scan-completed', (m) => m.shareId === share.id)
  await A.request('owned-folder:relocate', { spaceId, shareId: share.id, mountPath: moved })
  const r = await reScan
  t.is(r.uploaded, 0, 'identical content at the new path uploads nothing')
  t.is(r.deleted, 0, 'and deletes nothing')

  const mount = await A.request('owned-folder:get', { spaceId, shareId: share.id })
  t.not(mount.mountPath, folder, 'mount no longer points at the old path')
  t.is(path.basename(mount.mountPath), path.basename(moved), 'mount now points at the new path')

  const files = await A.request('share:list-files', { spaceId, ownerKey: (await A.request('profile:get')).personKey, shareId: share.id })
  t.alike(files.entries.map((f) => f.relPath).sort(), ['one.txt', 'two.txt'], 'drive contents unchanged')
})

test('relocating to a forbidden path is rejected and the original mount is unchanged', { timeout: scaled(150000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const A = await launchPeer(t, { bootstrap, displayName: 'Alice' })
  const spaceId = (await A.request('space:create', { name: 'Aurora' })).spaceId

  const share = await A.request('share:create', { spaceId, name: 'Notes' })
  const folder = mkTmpDir(t)
  fs.writeFileSync(path.join(folder, 'keep.txt'), 'data')
  const scanDone = A.waitFor('event:owned-folder-scan-completed', (m) => m.shareId === share.id)
  await A.request('owned-folder:mount', { spaceId, shareId: share.id, mountPath: folder })
  await scanDone
  const original = (await A.request('owned-folder:get', { spaceId, shareId: share.id })).mountPath

  await t.exception(
    A.request('owned-folder:relocate', { spaceId, shareId: share.id, mountPath: SYSTEM_PATH }),
    'relocate to a system folder is rejected',
  )
  const after = await A.request('owned-folder:get', { spaceId, shareId: share.id })
  t.is(after.mountPath, original, 'mount path is left untouched after a rejected relocate')
})

// Two peers in one space, A sharing a folder with one file large enough that B, capped, is still
// fetching it when A relocates. `relocate` moves A to an identical copy under a new mtime and
// resolves once the entry the pass re-wrote has reached B.
async function midTransferSetup(t) {
  const bootstrap = await localTestnet(t)
  const A = await launchPeer(t, { bootstrap, displayName: 'Alice' })
  const B = await launchPeer(t, { bootstrap, displayName: 'Bob', downloads: mkTmpDir(t) })
  const spaceId = await connectInSpace(t, A, B)
  const aKey = (await A.request('profile:get')).personKey
  await B.request('settings:set-bandwidth', { downloadKBps: 512 })

  const share = await A.request('share:create', { spaceId, name: 'Docs' })
  const folder = mkTmpDir(t)
  const bytes = patternedBytes(8 * 1024 * 1024, 29)
  fs.writeFileSync(path.join(folder, 'big.bin'), bytes)
  const scanned = A.waitFor('event:owned-folder-scan-completed', (m) => m.shareId === share.id)
  await A.request('owned-folder:mount', { spaceId, shareId: share.id, mountPath: folder })
  await scanned

  const listing = { spaceId, ownerKey: aKey, shareId: share.id }
  const bigRow = async (peer) => (await peer.request('share:list-files', listing)).entries.find((e) => e.relPath === 'big.bin')
  await B.until('share:list-files', listing, (l) => l.entries.some((e) => e.relPath === 'big.bin' && e.hash), { ms: 60000 })

  const frames = []
  let onFlowing
  const flowing = new Promise((resolve) => { onFlowing = resolve })
  B.on('event:decoration', (m) => {
    if (m.channel !== 'transfer' || m.key !== share.id + ':big.bin' || m.done) return
    frames.push(m.bytes)
    if (m.bytes > 0) onFlowing()
  })

  async function relocate() {
    const moved = mkTmpDir(t)
    fs.writeFileSync(path.join(moved, 'big.bin'), bytes)
    const later = new Date(Date.now() + 60000)
    fs.utimesSync(path.join(moved, 'big.bin'), later, later)
    const before = (await bigRow(A)).mtime
    const rescanned = A.waitFor('event:owned-folder-scan-completed', (m) => m.shareId === share.id)
    await A.request('owned-folder:relocate', { spaceId, shareId: share.id, mountPath: moved })
    t.is((await rescanned).uploaded, 0, 'the relocate uploads nothing')
    const after = (await bigRow(A)).mtime
    t.not(after, before, 'precondition: the pass re-wrote the entry under the new mtime')
    await B.until('share:list-files', listing, (l) => l.entries.some((e) => e.relPath === 'big.bin' && e.mtime === after), { ms: 60000 })
  }

  return { B, spaceId, aKey, share, bytes, listing, bigRow, frames, flowing, relocate }
}

// REGRESSION (FIX-REFRESH-DROP: the entry a relocate re-writes for an unchanged file reached a
// member as a remove and re-add, and its running download of that file was dropped as "no longer
// shared by owner".)
test('REGRESSION (FIX-REFRESH-DROP): a download in progress carries on through the owner\'s relocate', { timeout: scaled(180000) }, async (t) => {
  const { B, bytes, listing, bigRow, flowing, relocate } = await midTransferSetup(t)
  const removed = []
  B.on('event:transfer-removed', (m) => removed.push(m))
  const done = B.waitFor('event:transfer-complete', (m) => m.path === '/Docs/big.bin', 120000)
  const started = await B.request('share:read-file', { ...listing, relPath: 'big.bin' })
  await flowing

  await relocate()
  t.is((await bigRow(B)).status, 'downloading', 'the download is still running once the re-written entry has arrived')

  await B.request('settings:set-bandwidth', { downloadKBps: 0 })
  const completed = await done
  t.is(completed.localPath, started.finalPath, 'it finishes where it started')
  t.alike(fs.readFileSync(completed.localPath), bytes, 'byte for byte')
  t.is(removed.length, 0, 'and B was never told the owner stopped sharing the file')
})

// The same relocate under a mirror that is still fetching: the fetch is by content hash, so the
// re-written entry leaves it alone.
test('a mirror in progress carries on through the owner\'s relocate', { timeout: scaled(180000) }, async (t) => {
  const { B, spaceId, aKey, share, bytes, bigRow, frames, flowing, relocate } = await midTransferSetup(t)
  const mirrorDir = mkTmpDir(t)
  await B.request('foreign-folder:mount', { spaceId, shareId: share.id, ownerKey: aKey, mountPath: mirrorDir })
  await flowing

  await relocate()
  t.is((await bigRow(B)).status, 'downloading', 'the mirror is still fetching once the re-written entry has arrived')

  await B.request('settings:set-bandwidth', { downloadKBps: 0 })
  await waitForSize(path.join(mirrorDir, 'big.bin'), bytes.length, { ms: 120000 })
  t.alike(fs.readFileSync(path.join(mirrorDir, 'big.bin')), bytes, 'the file lands byte for byte')
  t.ok(frames.every((n, i) => i === 0 || n >= frames[i - 1]), 'in one fetch: its progress never starts over')
})
