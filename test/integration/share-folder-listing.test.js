import test from 'brittle'
import { freshPeer } from '../helpers/store.js'
import { makePeer, replicate, waitFor } from '../helpers/peer-bee.js'
import { getStore } from '../../src/shared/core/store.js'
import { createSpace } from '../../src/shared/spaces/space-lifecycle.js'
import { getLocalPublicKeyHex } from '../../src/shared/spaces/profile.js'
import { advertise, tombstone, ownCatalog, setMaterializedHash } from '../../src/shared/shares/own-catalog.js'
import { resetFolderSummaries, noteListingPoke } from '../../src/shared/shares/folder-summary-cache.js'
import { collectPeerShare } from '../../src/shared/shares/peer-catalog.js'
import { listShareFolder, listShareUnderWay, listOverlayShareFiles } from '../../src/shared/shares/share-listing.js'
import { listShareChanges, CHANGES_MAX_ROWS } from '../../src/shared/shares/share-changes.js'
import { resolveSelection } from '../../src/shared/shares/share-selection.js'
import { EMPTY_RULE, markFolder, markFile, markRun } from '../../src/shared/contract/selection-rule.js'
import { compareListingOrder } from '../../src/shared/contract/listing-order.js'
import { overlayBackend } from '../../src/shared/transfer/overlay/index.js'
import { markVerified, markDownloaded, forgetFileRecords, downloadRecordsVersion, listHoldMarks, diffHoldMarks, holdMarksAt, listVerifiedRecordsForShare, listDownloadClaimsForShare } from '../../src/shared/transfer/files.js'

const SHARE_ID = 's1'
const PATHS = ['b.txt', 'A.txt', 'a.txt', 'Docs/one.pdf', 'Docs/two.pdf', 'Docs/old/three.pdf', 'media/clip 2.mov', 'media/clip 10.mov', 'zeta']

const ownShare = () => ({ id: SHARE_ID, name: 'Folder', owner: getLocalPublicKeyHex() })

async function ownSetup(t, paths = PATHS) {
  await freshPeer(t)
  const space = await createSpace('Aurora')
  for (const relPath of paths) await advertise(space.spaceId, SHARE_ID, relPath, { size: 10, mtime: 1, contentHash: 'h' })
  return space.spaceId
}

// Every page of a folder, as the window would ask for them.
async function allPages(spaceId, share, page) {
  const pages = []
  let offset = 0
  let count = 0
  do {
    const res = await listShareFolder(spaceId, share, overlayBackend, { ...page, offset })
    pages.push(res)
    offset += res.entries.length
    count = res.count
  } while (offset < count && pages.at(-1).entries.length > 0)
  return pages
}

test('a folder lists its subfolders with their numbers, then its own files, by name', async (t) => {
  const spaceId = await ownSetup(t)
  const top = await listShareFolder(spaceId, ownShare(), overlayBackend)
  t.alike(top.folders, [
    { name: 'Docs', path: 'Docs', fileCount: 3, totalBytes: 30, folderCount: 1, preparing: 0, onDevice: 3, downloading: 0 },
    { name: 'media', path: 'media', fileCount: 2, totalBytes: 20, folderCount: 0, preparing: 0, onDevice: 2, downloading: 0 },
  ])
  t.alike(top.entries.map((e) => e.relPath), ['A.txt', 'a.txt', 'b.txt', 'zeta'], 'case ignored, nothing from below')
  t.alike([top.offset, top.count], [0, 4])
  t.is(top.total, PATHS.length)
  t.is(top.totalBytes, PATHS.length * 10)
  t.ok(top.complete)

  const docs = await listShareFolder(spaceId, ownShare(), overlayBackend, { dir: 'Docs' })
  t.alike(docs.folders.map((f) => f.path), ['Docs/old'])
  t.alike(docs.entries.map((e) => e.relPath), ['Docs/one.pdf', 'Docs/two.pdf'])
  const media = await listShareFolder(spaceId, ownShare(), overlayBackend, { dir: 'media' })
  t.alike(media.entries.map((e) => e.relPath), ['media/clip 2.mov', 'media/clip 10.mov'], 'digits as numbers, so 2 before 10')
})

test('the pages of a folder add up to the rows the whole-share listing gives for it', async (t) => {
  const paths = Array.from({ length: 57 }, (_, i) => `f${String(i).padStart(3, '0')}`).concat(['sub/x', 'sub/y'])
  const spaceId = await ownSetup(t, paths)
  const pages = await allPages(spaceId, ownShare(), { limit: 10 })
  t.is(pages.length, 6)
  t.ok(pages.every((p) => p.entries.length <= 10), 'no page holds more than it was asked for')
  t.alike(pages[0].folders.map((f) => f.name), ['sub'], 'the subfolders come with the first page')
  t.ok(pages.slice(1).every((p) => p.folders.length === 0), 'and only with it')
  const whole = await listOverlayShareFiles(spaceId, ownShare(), overlayBackend)
  const direct = whole.entries.filter((e) => !e.relPath.includes('/'))
  t.alike(pages.flatMap((p) => p.entries), direct, 'the same rows, field for field')
})

test('names are ordered as the window orders them today, whatever order the catalog holds them in', async (t) => {
  const names = ['Track 10.wav', 'track 2.wav', 'Track 1.wav', 'b.txt', 'A.txt', 'a.txt', 'Éte.txt', 'ete 2.txt', 'Z']
  const spaceId = await ownSetup(t, [...names, 'beta/x', 'Alpha/x', 'alpha 10/x', 'alpha 9/x'])
  const window = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  const pages = await allPages(spaceId, ownShare(), { limit: 4 })
  const listed = pages.flatMap((p) => p.entries.map((e) => e.relPath))
  t.alike(listed, ['A.txt', 'a.txt', 'b.txt', 'ete 2.txt', 'Éte.txt', 'Track 1.wav', 'track 2.wav', 'Track 10.wav', 'Z'])
  t.ok(listed.every((name, i) => i === 0 || window(listed[i - 1], name) <= 0), 'never against the window\'s own comparison')
  t.alike(pages[0].folders.map((f) => f.name), ['Alpha', 'alpha 9', 'alpha 10', 'beta'], 'folders too')
})

test('a filter keeps matching files and everything under a matching folder, with numbers for the matches', async (t) => {
  const spaceId = await ownSetup(t)
  const top = await listShareFolder(spaceId, ownShare(), overlayBackend, { filter: 'docs' })
  t.alike(top.folders, [{ name: 'Docs', path: 'Docs', fileCount: 3, totalBytes: 30, folderCount: 1, preparing: 0, onDevice: 3, downloading: 0 }])
  t.alike(top.entries, [], 'no top-level file matches')
  t.is(top.total, 3)
  const docs = await listShareFolder(spaceId, ownShare(), overlayBackend, { dir: 'Docs', filter: 'docs' })
  t.alike(docs.entries.map((e) => e.relPath), ['Docs/one.pdf', 'Docs/two.pdf'], 'a matching folder keeps its files')

  const byName = await listShareFolder(spaceId, ownShare(), overlayBackend, { filter: 'TWO' })
  t.alike(byName.folders, [{ name: 'Docs', path: 'Docs', fileCount: 1, totalBytes: 10, folderCount: 0, preparing: 0, onDevice: 1, downloading: 0 }], 'a folder stays for the match below it')
  const inside = await listShareFolder(spaceId, ownShare(), overlayBackend, { dir: 'Docs', filter: 'TWO' })
  t.alike(inside.entries.map((e) => e.relPath), ['Docs/two.pdf'])
  const gone = await listShareFolder(spaceId, ownShare(), overlayBackend, { dir: 'media', filter: 'TWO' })
  t.alike({ folders: gone.folders, entries: gone.entries, count: gone.count }, { folders: [], entries: [], count: 0 }, 'a folder with no match is empty')
})

test('a change to the catalog shows in the next read: the kept summary is for one version only', async (t) => {
  const spaceId = await ownSetup(t)
  t.is((await listShareFolder(spaceId, ownShare(), overlayBackend)).total, PATHS.length)
  await advertise(spaceId, SHARE_ID, 'Docs/new.pdf', { size: 5, mtime: 1 })
  await tombstone(spaceId, SHARE_ID, 'zeta')
  const top = await listShareFolder(spaceId, ownShare(), overlayBackend)
  t.is(top.total, PATHS.length, 'one added, one removed')
  t.alike(top.folders[0], { name: 'Docs', path: 'Docs', fileCount: 4, totalBytes: 35, folderCount: 1, preparing: 1, onDevice: 3, downloading: 0 }, 'the new file is counted, and as still being prepared')
  t.absent(top.entries.some((e) => e.relPath === 'zeta'), 'the removed file is gone')
})

test('a summary and a folder\'s names are read once for a version, however many pages are read', async (t) => {
  const paths = Array.from({ length: 40 }, (_, i) => `f${String(i).padStart(2, '0')}`)
  const spaceId = await ownSetup(t, paths)
  let passes = 0
  let nameReads = 0
  const counting = {
    ...overlayBackend,
    listOwn: (...args) => { passes += 1; return overlayBackend.listOwn(...args) },
    listOwnNames: (...args) => { nameReads += 1; return overlayBackend.listOwnNames(...args) },
  }
  for (const offset of [0, 10, 20, 30]) await listShareFolder(spaceId, ownShare(), counting, { limit: 10, offset })
  t.is(passes, 1, 'one pass over the catalog for four pages')
  t.is(nameReads, 1, 'and one read of the folder\'s names')
})

// Every folder of a share as the listing answers it: its rows and its files' names, by page.
async function wholeListing(spaceId, share, backend, deps) {
  const out = []
  const walk = async (dir) => {
    const pages = []
    let offset = 0
    let count = 0
    do {
      const res = await listShareFolder(spaceId, share, backend, { dir, offset, limit: 3 }, deps)
      pages.push(res)
      offset += res.entries.length
      count = res.count
    } while (offset < count && pages.at(-1).entries.length > 0)
    const top = pages[0]
    out.push({ dir, folders: top.folders, count, names: pages.flatMap((p) => p.entries.map((e) => [e.relPath, e.size, e.status])), totals: [top.total, top.totalBytes, top.onDevice, top.onDeviceBytes] })
    for (const folder of top.folders) await walk(folder.path)
  }
  await walk('')
  return out
}

test('a change is followed from what changed: no second pass over the catalog, no second read of a folder\'s names', async (t) => {
  const spaceId = await ownSetup(t)
  let passes = 0
  let nameReads = 0
  const counting = {
    ...overlayBackend,
    listOwn: (...args) => { passes += 1; return overlayBackend.listOwn(...args) },
    listOwnNames: (...args) => { nameReads += 1; return overlayBackend.listOwnNames(...args) },
  }
  await listShareFolder(spaceId, ownShare(), counting)
  await listShareFolder(spaceId, ownShare(), counting, { dir: 'Docs' })
  t.alike([passes, nameReads], [1, 2], 'precondition: one pass, and the names of the two folders read')

  await advertise(spaceId, SHARE_ID, 'Docs/new 2.pdf', { size: 5, mtime: 1 })
  await advertise(spaceId, SHARE_ID, 'Docs/New 10.pdf', { size: 6, mtime: 1, contentHash: 'h' })
  await advertise(spaceId, SHARE_ID, 'fresh/deep/x', { size: 7, mtime: 1, contentHash: 'h' })
  await tombstone(spaceId, SHARE_ID, 'Docs/old/three.pdf')
  await tombstone(spaceId, SHARE_ID, 'zeta')
  await setMaterializedHash(spaceId, SHARE_ID, 'Docs/new 2.pdf', 'h')
  await advertise(spaceId, 'another-share', 'elsewhere', { size: 1, mtime: 1, contentHash: 'h' })

  const top = await listShareFolder(spaceId, ownShare(), counting)
  const docs = await listShareFolder(spaceId, ownShare(), counting, { dir: 'Docs' })
  t.alike([passes, nameReads], [1, 2], 'neither is read again')
  t.alike(top.folders.map((f) => [f.path, f.fileCount, f.totalBytes, f.folderCount, f.preparing]), [['Docs', 4, 31, 0, 0], ['fresh', 1, 7, 1, 0], ['media', 2, 20, 0, 0]], 'a new folder is there, an emptied one gone')
  t.alike(top.entries.map((e) => e.relPath), ['A.txt', 'a.txt', 'b.txt'])
  t.alike(docs.entries.map((e) => e.relPath), ['Docs/new 2.pdf', 'Docs/New 10.pdf', 'Docs/one.pdf', 'Docs/two.pdf'], 'the new names sit where the listing orders them')
  t.is(top.total, PATHS.length + 1)

  const followed = await wholeListing(spaceId, ownShare(), overlayBackend)
  resetFolderSummaries()
  t.alike(followed, await wholeListing(spaceId, ownShare(), overlayBackend), 'the same answers a read from nothing gives')
})

test('readers that arrive together share one pass over the catalog', async (t) => {
  const spaceId = await ownSetup(t)
  let passes = 0
  const counting = { ...overlayBackend, listOwn: (...args) => { passes += 1; return overlayBackend.listOwn(...args) } }
  const pages = await Promise.all([0, 1, 2, 3].map((offset) => listShareFolder(spaceId, ownShare(), counting, { limit: 1, offset })))
  t.is(passes, 1)
  t.alike(pages.map((p) => p.entries[0].relPath), ['A.txt', 'a.txt', 'b.txt', 'zeta'])
})

test('a member\'s summary follows the owner\'s catalog and this device\'s records, for a browser and for a mirror', async (t) => {
  for (const mirrored of [false, true]) {
    resetFolderSummaries()
    const { spaceId, share, B } = await peerShare(t)
    let passes = 0
    const counting = { ...overlayBackend, listPeerWithMeta: (...args) => { passes += 1; return overlayBackend.listPeerWithMeta(...args) } }
    const deps = { ...spyDeps([]), getForeignMount: async () => (mirrored ? { enabled: false, mountPath: '/nowhere', spaceId, shareId: SHARE_ID } : null) }
    const hold = (relPath, hash = 'h'.repeat(64)) => (mirrored ? markVerified(spaceId, SHARE_ID + '|' + relPath, hash) : markDownloaded(spaceId, '/Folder/' + relPath, '/tmp/x', { hash }))
    const numbers = (res) => [res.total, res.onDevice, res.onDeviceBytes, ...res.folders.map((f) => [f.path, f.fileCount, f.onDevice].join(' '))]
    await hold('Docs/one.pdf')
    t.alike(numbers(await listShareFolder(spaceId, share, counting, {}, deps)), [9, 1, 10, 'Docs 3 1', 'media 2 0'])
    // The first read arms the watch on the owner's catalog; from then on its version is known.
    await listShareFolder(spaceId, share, counting, {}, deps)
    const before = passes

    await hold('media/clip 2.mov')
    await hold('b.txt', 'x'.repeat(64))
    t.alike(numbers(await listShareFolder(spaceId, share, counting, {}, deps)), [9, 2, 20, 'Docs 3 1', 'media 2 1'], 'a record for other content holds nothing')

    await B.bee.put('file/' + SHARE_ID + '/Docs/one.pdf', { size: 40, mtime: 2, contentHash: 'n'.repeat(64) })
    await B.bee.put('file/' + SHARE_ID + '/b.txt', { size: 10, mtime: 2, contentHash: 'x'.repeat(64) })
    await B.bee.put('file/' + SHARE_ID + '/media/new.mov', { size: 3, mtime: 2, contentHash: 'h'.repeat(64) })
    await B.bee.put('file/' + SHARE_ID + '/zeta', { size: 10, mtime: 1, contentHash: 'h'.repeat(64), deletedAt: 5 })
    const want = [9, 2, 20, 'Docs 3 0', 'media 3 1']
    t.ok(await waitFor(async () => JSON.stringify(numbers(await listShareFolder(spaceId, share, counting, {}, deps))) === JSON.stringify(want)), 'the owner\'s changes are counted: new content is not held, content a record names is')
    t.is(passes, before, mirrored ? 'a mirror reads the catalog whole once' : 'a browser reads the catalog whole once')

    const followed = await wholeListing(spaceId, share, overlayBackend, deps)
    resetFolderSummaries()
    t.alike(followed, await wholeListing(spaceId, share, overlayBackend, deps), 'the same answers a read from nothing gives')
  }
})

const changed = (res) => ({ kind: res.kind, rows: res.rows.map((r) => [r.relPath, r.status]).sort(), folders: res.folders.map((f) => [f.path, f.fileCount, f.preparing]).sort(), relisted: [...res.relisted].sort() })

test('a reader is handed the rows that changed since its token, and the folders to read again', async (t) => {
  const spaceId = await ownSetup(t)
  const ask = (since, filter = '') => listShareChanges(spaceId, ownShare(), overlayBackend, { since, filter })
  const start = await ask('')
  t.alike([start.kind, start.rows, start.total], ['unknown', [], PATHS.length], 'no token: nothing to follow from yet, and the share\'s numbers')
  t.alike(changed(await ask(start.token)), { kind: 'rows', rows: [], folders: [], relisted: [] }, 'nothing changed')

  await advertise(spaceId, SHARE_ID, 'Docs/one.pdf', { size: 10, mtime: 2 })
  const edit = await ask(start.token)
  t.alike(changed(edit), { kind: 'rows', rows: [['Docs/one.pdf', 'publishing']], folders: [['Docs', 3, 1]], relisted: [] }, 'a file changed in place: its row and the folder above it')

  await advertise(spaceId, SHARE_ID, 'Docs/new/deep/x', { size: 1, mtime: 1, contentHash: 'h' })
  await tombstone(spaceId, SHARE_ID, 'zeta')
  await advertise(spaceId, 'another-share', 'elsewhere', { size: 1, mtime: 1, contentHash: 'h' })
  const moved = await ask(edit.token)
  t.alike(changed(moved), {
    kind: 'rows',
    rows: [['Docs/new/deep/x', 'synced']],
    folders: [['Docs', 4, 1], ['Docs/new', 1, 0], ['Docs/new/deep', 1, 0]],
    relisted: ['', 'Docs', 'Docs/new', 'Docs/new/deep'],
  }, 'a file that came or went names its folder, and a new folder the one it appeared in')
  t.alike([moved.total, moved.totalBytes], [PATHS.length, 81])
  t.alike(changed(await ask(start.token)).rows, [['Docs/new/deep/x', 'synced'], ['Docs/one.pdf', 'publishing']], 'an older token gets everything since, each row as it is now')

  await setMaterializedHash(spaceId, SHARE_ID, 'Docs/one.pdf', 'h')
  t.alike(changed(await ask(moved.token, 'deep')), { kind: 'unknown', rows: [], folders: [], relisted: [] }, 'a token is for the filter it was given under')
  const filtered = await ask('', 'deep')
  await setMaterializedHash(spaceId, SHARE_ID, 'media/clip 2.mov', 'h2')
  await advertise(spaceId, SHARE_ID, 'Docs/new/deep/y', { size: 2, mtime: 1 })
  t.alike(changed(await ask(filtered.token, 'deep')).rows, [['Docs/new/deep/y', 'publishing']], 'under a filter, only what it keeps')
})

test('a reader is told to read again when too much changed, or something no change names', async (t) => {
  const spaceId = await ownSetup(t)
  const ask = (since) => listShareChanges(spaceId, ownShare(), overlayBackend, { since })
  const start = await ask('')
  const batch = (await ownCatalog(spaceId)).batch()
  for (let i = 0; i <= CHANGES_MAX_ROWS; i++) await batch.put('file/' + SHARE_ID + '/bulk/f' + i, { size: 1, mtime: 1, contentHash: 'h' })
  await batch.flush()
  const many = await ask(start.token)
  t.alike([many.kind, many.rows.length, many.total], ['many', 0, PATHS.length + CHANGES_MAX_ROWS + 1], 'more than one answer lists: the numbers alone')
  t.is((await ask(many.token)).kind, 'rows', 'and followed again from there')

  const poke = (shareId, payload, space = spaceId) => noteListingPoke({ kind: 'share-files', spaceId: space, shareId }, payload)
  poke(SHARE_ID, { cause: 'catalog' })
  poke('another-share', {})
  poke(undefined, {}, 'another-space')
  noteListingPoke({ kind: 'members', spaceId }, {})
  t.is((await ask(many.token)).kind, 'rows', 'a change that says where it is recorded, or is another listing\'s, is followed')
  for (const shareId of [SHARE_ID, undefined]) {
    const before = await ask('')
    poke(shareId, {})
    const after = await ask(before.token)
    t.is(after.kind, 'unknown', shareId ? 'a poke of the share that names no record' : 'and one of every listing in the space')
    t.is((await ask(after.token)).kind, 'rows')
  }

  const held = await ask('')
  resetFolderSummaries()
  t.is((await ask(held.token)).kind, 'unknown', 'a summary read anew starts a new journal')
})

test('a member is handed the rows its own transfers and records change', async (t) => {
  const { spaceId, share, B } = await peerShare(t)
  let slots = []
  const deps = { ...spyDeps([]), activeShareDownloads: () => slots, transferPhase: (id) => (slots.some((relPath) => id.endsWith(relPath)) ? 'fetching' : null) }
  const ask = (since) => listShareChanges(spaceId, share, overlayBackend, { since }, deps)
  // The first read arms the watch on the owner's catalog; from then on its version is known.
  await ask('')
  const start = await ask('')
  t.is(start.kind, 'unknown')

  slots = ['Docs/two.pdf']
  const fetching = await ask(start.token)
  t.alike(changed(fetching), { kind: 'rows', rows: [['Docs/two.pdf', 'downloading']], folders: [['Docs', 3, 0]], relisted: [] }, 'a download that started')
  t.is(fetching.folders[0].downloading, 1)

  slots = []
  await markDownloaded(spaceId, '/Folder/Docs/two.pdf', '/tmp/x', { hash: 'h'.repeat(64) })
  const landed = await ask(fetching.token)
  t.alike([landed.kind, landed.rows.map((r) => r.relPath), landed.onDevice, landed.folders.map((f) => [f.path, f.onDevice, f.downloading])], ['rows', ['Docs/two.pdf'], 1, [['Docs', 1, 0]]], 'and landed: the record counts it as held')

  await B.bee.put('file/' + SHARE_ID + '/media/clip 2.mov', { size: 10, mtime: 2, contentHash: null })
  t.ok(await waitFor(async () => (await ask(landed.token)).rows.length === 1), 'the owner\'s change arrives')
  t.alike(changed(await ask(landed.token)), { kind: 'rows', rows: [['media/clip 2.mov', 'preparing']], folders: [['media', 2, 1]], relisted: [] })
})

test('a peer\'s folder pages the same way', async (t) => {
  await freshPeer(t)
  const space = await createSpace('Aurora')
  const B = await makePeer(t)
  for (const relPath of PATHS) await B.bee.put('file/' + SHARE_ID + '/' + relPath, { size: 10, mtime: 1, contentHash: 'h'.repeat(64) })
  replicate(getStore(), B.store, t)
  t.ok(await waitFor(async () => (await collectPeerShare(B.key, SHARE_ID)).total === PATHS.length), 'the peer catalog replicated')
  const share = { id: SHARE_ID, name: 'Folder', owner: 'b'.repeat(64), catalogKey: B.key }
  await markVerified(space.spaceId, SHARE_ID + '|Docs/one.pdf', 'h'.repeat(64))

  const top = await listShareFolder(space.spaceId, share, overlayBackend)
  t.alike(top.folders.map((f) => [f.path, f.fileCount]), [['Docs', 3], ['media', 2]])
  t.alike(top.entries.map((e) => e.relPath), ['A.txt', 'a.txt', 'b.txt', 'zeta'])
  t.ok(top.complete)
  t.ok(top.entries.every((e) => typeof e.transferId === 'string'), 'a peer row names its transfer')
  const pages = await allPages(space.spaceId, share, { dir: 'Docs', limit: 1 })
  t.alike(pages.flatMap((p) => p.entries.map((e) => e.relPath)), ['Docs/one.pdf', 'Docs/two.pdf'])
})

test('a page reads the row state of its own span of paths, not of the share', async (t) => {
  await freshPeer(t)
  const space = await createSpace('Aurora')
  for (const relPath of ['a', 'b', 'c', 'd', 'sub/x']) {
    await markVerified(space.spaceId, SHARE_ID + '|' + relPath, 'h'.repeat(64))
    await markDownloaded(space.spaceId, '/Folder/' + relPath, '/tmp/' + relPath, { hash: 'h'.repeat(64) })
  }
  const span = { first: 'b', last: 'c' }
  t.alike([...(await listVerifiedRecordsForShare(space.spaceId, SHARE_ID, { span })).keys()], ['b', 'c'])
  t.alike([...(await listDownloadClaimsForShare(space.spaceId, 'Folder', { span })).keys()], ['/Folder/b', '/Folder/c'])
  t.is((await listVerifiedRecordsForShare(space.spaceId, SHARE_ID)).size, 5, 'without a span, the share')

  const B = await makePeer(t)
  for (const relPath of ['a', 'b', 'c', 'd', 'sub/x']) await B.bee.put('file/' + SHARE_ID + '/' + relPath, { size: 10, mtime: 1, contentHash: 'h'.repeat(64) })
  replicate(getStore(), B.store, t)
  t.ok(await waitFor(async () => (await collectPeerShare(B.key, SHARE_ID)).total === 5), 'the peer catalog replicated')
  const share = { id: SHARE_ID, name: 'Folder', owner: 'b'.repeat(64), catalogKey: B.key }
  const spans = []
  const first = await listShareFolder(space.spaceId, share, overlayBackend, { limit: 2 }, spyDeps(spans))
  t.alike(first.entries.map((e) => e.relPath), ['a', 'b'])
  t.alike(spans, [{ first: 'a', last: 'b' }, { first: 'a', last: 'b' }], 'both scans are asked for the page\'s span')
})

// The production reads with the span each scan was asked for recorded.
function spyDeps(spans) {
  return {
    getLocalPublicKeyHex,
    isOwnerOnline: () => true,
    ownerFolderMissing: () => false,
    getOwnedMount: async () => null,
    getForeignMount: async () => null,
    listPendingForSpace: async () => [],
    foreignFetchActive: () => false,
    requestMirrorWalk: () => {},
    transferPhase: () => null,
    claimedPathFor: (drivePath, rec) => rec?.localPath ?? null,
    verdictForClaim: () => ({ downloaded: false, prune: false, reason: null }),
    listVerifiedRecordsForShare: async (spaceId, shareId, opts = {}) => { if (opts.span) spans.push(opts.span); return await listVerifiedRecordsForShare(spaceId, shareId, opts) },
    listDownloadClaimsForShare: async (spaceId, shareName, opts = {}) => { if (opts.span) spans.push(opts.span); return await listDownloadClaimsForShare(spaceId, shareName, opts) },
    downloadRecordsVersion,
    listHoldMarks,
    diffHoldMarks,
    holdMarksAt,
    foreignFetchPath: () => null,
    activeShareDownloads: () => [],
    downloadsNotStarted: () => ({ files: 0, bytes: 0 }),
    downloadRun: () => null,
    pruneDownloadClaims: async () => 0,
  }
}

test('a 20,000-file folder is summarised without holding its rows, and read a page at a time', async (t) => {
  await freshPeer(t)
  const space = await createSpace('Aurora')
  const batch = (await ownCatalog(space.spaceId)).batch()
  for (let i = 0; i < 20000; i++) await batch.put('file/' + SHARE_ID + '/frames/f' + String(i).padStart(5, '0') + '.exr', { size: 3, mtime: 1, contentHash: 'h' })
  await batch.flush()
  let held = 0
  const counting = { ...overlayBackend, listOwn: async (...args) => { const read = await overlayBackend.listOwn(...args); held = Math.max(held, read.entries.length); return read } }
  const top = await listShareFolder(space.spaceId, ownShare(), counting)
  t.is(held, 0, 'the pass that counts keeps no rows')
  t.alike(top.folders, [{ name: 'frames', path: 'frames', fileCount: 20000, totalBytes: 60000, folderCount: 0, preparing: 0, onDevice: 20000, downloading: 0 }])
  const page = await listShareFolder(space.spaceId, ownShare(), counting, { dir: 'frames', limit: 200 })
  t.is(page.entries.length, 200)
  t.is(page.count, 20000)
  t.ok(page.complete)
  const far = await listShareFolder(space.spaceId, ownShare(), counting, { dir: 'frames', limit: 200, offset: 19900 })
  t.alike([far.entries[0].relPath, far.entries.length, far.folders.length], ['frames/f19900.exr', 100, 0], 'any page can be asked for, without the ones before it')
  const past = await listShareFolder(space.spaceId, ownShare(), counting, { dir: 'frames', limit: 200, offset: 99999 })
  t.alike([past.entries.length, past.offset], [0, 20000], 'past the end is empty')
  const over = await listShareFolder(space.spaceId, ownShare(), counting, { dir: 'frames', limit: 100000 })
  t.is(over.entries.length, 500, 'a request cannot ask for more than the page ceiling')
})

test('a member\'s folder rows count what this device holds and is fetching, for the matches under a filter', async (t) => {
  await freshPeer(t)
  const space = await createSpace('Aurora')
  const B = await makePeer(t)
  for (const relPath of PATHS) await B.bee.put('file/' + SHARE_ID + '/' + relPath, { size: 10, mtime: 1, contentHash: 'h'.repeat(64) })
  replicate(getStore(), B.store, t)
  t.ok(await waitFor(async () => (await collectPeerShare(B.key, SHARE_ID)).total === PATHS.length), 'the peer catalog replicated')
  const share = { id: SHARE_ID, name: 'Folder', owner: 'b'.repeat(64), catalogKey: B.key }
  for (const relPath of ['Docs/one.pdf', 'Docs/old/three.pdf', 'a.txt', 'Docs/gone.pdf']) await markDownloaded(space.spaceId, '/Folder/' + relPath, '/tmp/x', { hash: 'h'.repeat(64) })
  const fetching = ['media/clip 2.mov', 'Docs/two.pdf', 'b.txt']
  const deps = { ...spyDeps([]), activeShareDownloads: () => fetching }
  const numbers = (res) => res.folders.map((f) => [f.path, f.onDevice, f.downloading])

  const top = await listShareFolder(space.spaceId, share, overlayBackend, {}, deps)
  t.alike(numbers(top), [['Docs', 2, 1], ['media', 0, 1]], 'what is held below each folder; a record for a file that is gone counts for nothing')
  t.alike([top.onDevice, top.onDeviceBytes], [3, 30], 'and in the whole share')
  const docs = await listShareFolder(space.spaceId, share, overlayBackend, { dir: 'Docs' }, deps)
  t.alike(numbers(docs), [['Docs/old', 1, 0]])
  const filtered = await listShareFolder(space.spaceId, share, overlayBackend, { filter: 'one' }, deps)
  t.alike(numbers(filtered), [['Docs', 1, 0]], 'only the matches are counted')

  await forgetFileRecords(space.spaceId, '/Folder/Docs/one.pdf')
  const after = await listShareFolder(space.spaceId, share, overlayBackend, {}, deps)
  t.alike(numbers(after)[0], ['Docs', 1, 1], 'a record that went is no longer counted')
})

test('a mirror counts the files it verified at their current content, and a limit of 0 asks for the numbers alone', async (t) => {
  await freshPeer(t)
  const space = await createSpace('Aurora')
  const B = await makePeer(t)
  for (const relPath of PATHS) await B.bee.put('file/' + SHARE_ID + '/' + relPath, { size: 10, mtime: 1, contentHash: 'h'.repeat(64) })
  replicate(getStore(), B.store, t)
  t.ok(await waitFor(async () => (await collectPeerShare(B.key, SHARE_ID)).total === PATHS.length), 'the peer catalog replicated')
  const share = { id: SHARE_ID, name: 'Folder', owner: 'b'.repeat(64), catalogKey: B.key }
  await markVerified(space.spaceId, SHARE_ID + '|Docs/one.pdf', 'h'.repeat(64))
  await markVerified(space.spaceId, SHARE_ID + '|media/clip 2.mov', 'h'.repeat(64))
  await markVerified(space.spaceId, SHARE_ID + '|Docs/two.pdf', 'x'.repeat(64))
  const deps = { ...spyDeps([]), getForeignMount: async () => ({ enabled: true, mountPath: '/nowhere', spaceId: space.spaceId, shareId: SHARE_ID }) }
  const numbers = await listShareFolder(space.spaceId, share, overlayBackend, { limit: 0 }, deps)
  t.alike(numbers.entries, [], 'no file rows')
  t.alike([numbers.count, numbers.total, numbers.onDevice, numbers.onDeviceBytes], [4, PATHS.length, 2, 20], 'a copy of older content is not held')
  t.alike(numbers.folders.map((f) => [f.path, f.onDevice]), [['Docs', 1], ['media', 1]])
})

// REGRESSION (FIX-PAUSED-MIRROR-COUNT): a paused mirror counted nothing as on this device, since
// the count fell back to download records a mirror never writes. Pausing does not remove a file.
test('REGRESSION (FIX-PAUSED-MIRROR-COUNT): a paused mirror still counts the files it verified', async (t) => {
  await freshPeer(t)
  const space = await createSpace('Aurora')
  const B = await makePeer(t)
  for (const relPath of PATHS) await B.bee.put('file/' + SHARE_ID + '/' + relPath, { size: 10, mtime: 1, contentHash: 'h'.repeat(64) })
  replicate(getStore(), B.store, t)
  t.ok(await waitFor(async () => (await collectPeerShare(B.key, SHARE_ID)).total === PATHS.length), 'the peer catalog replicated')
  const share = { id: SHARE_ID, name: 'Folder', owner: 'b'.repeat(64), catalogKey: B.key }
  await markVerified(space.spaceId, SHARE_ID + '|Docs/one.pdf', 'h'.repeat(64))
  await markVerified(space.spaceId, SHARE_ID + '|media/clip 2.mov', 'h'.repeat(64))
  const deps = { ...spyDeps([]), getForeignMount: async () => ({ enabled: false, mountPath: '/nowhere', spaceId: space.spaceId, shareId: SHARE_ID }) }
  const numbers = await listShareFolder(space.spaceId, share, overlayBackend, { limit: 0 }, deps)
  t.alike([numbers.total, numbers.onDevice, numbers.onDeviceBytes], [PATHS.length, 2, 20])
})

// A download and a mirror write a path's verified record under one key; `local` says whose it is.
test('REGRESSION (FIX-803: a mirror counted files a download had fetched elsewhere): a mirror holds only what it placed in its own folder, and its count follows each file it places', async (t) => {
  await freshPeer(t)
  const space = await createSpace('Aurora')
  const B = await makePeer(t)
  for (const relPath of PATHS) await B.bee.put('file/' + SHARE_ID + '/' + relPath, { size: 10, mtime: 1, contentHash: 'h'.repeat(64) })
  replicate(getStore(), B.store, t)
  t.ok(await waitFor(async () => (await collectPeerShare(B.key, SHARE_ID)).total === PATHS.length), 'the peer catalog replicated')
  const share = { id: SHARE_ID, name: 'Folder', owner: 'b'.repeat(64), catalogKey: B.key }
  const downloaded = (relPath) => markVerified(space.spaceId, SHARE_ID + '|' + relPath, 'h'.repeat(64), { local: '/Users/me/Downloads/Aurora/Folder/' + relPath })
  const placed = (relPath) => markVerified(space.spaceId, SHARE_ID + '|' + relPath, 'h'.repeat(64), { local: relPath })
  for (const relPath of ['Docs/one.pdf', 'Docs/two.pdf', 'media/clip 2.mov', 'zeta']) await downloaded(relPath)
  await placed('a.txt')
  const deps = { ...spyDeps([]), getForeignMount: async () => ({ enabled: true, mountPath: '/nowhere', spaceId: space.spaceId, shareId: SHARE_ID }) }
  const numbers = async () => {
    const res = await listShareFolder(space.spaceId, share, overlayBackend, { limit: 0 }, deps)
    return [res.total, res.onDevice, res.onDeviceBytes, ...res.folders.map((f) => f.path + ' ' + f.onDevice)]
  }
  t.alike(await numbers(), [PATHS.length, 1, 10, 'Docs 0', 'media 0'], 'the downloaded copies are not in the mirror folder')
  // The second read follows the records from the kept summary instead of reading the share whole.
  await numbers()
  await placed('Docs/one.pdf')
  await placed('zeta')
  t.alike(await numbers(), [PATHS.length, 3, 30, 'Docs 1', 'media 0'], 'a file placed from content already downloaded is counted when it lands')
})

async function peerShare(t, entryOf = () => ({ size: 10, mtime: 1, contentHash: 'h'.repeat(64) })) {
  await freshPeer(t)
  const space = await createSpace('Aurora')
  const B = await makePeer(t)
  for (const relPath of PATHS) await B.bee.put('file/' + SHARE_ID + '/' + relPath, entryOf(relPath))
  replicate(getStore(), B.store, t)
  t.ok(await waitFor(async () => (await collectPeerShare(B.key, SHARE_ID)).total === PATHS.length), 'the peer catalog replicated')
  return { spaceId: space.spaceId, B, share: { id: SHARE_ID, name: 'Folder', owner: 'b'.repeat(64), catalogKey: B.key } }
}

test('a selection rule is resolved against the catalog: folders, exceptions, runs and the filter', async (t) => {
  const { spaceId, share } = await peerShare(t)
  await markDownloaded(spaceId, '/Folder/Docs/one.pdf', '/tmp/one.pdf', { hash: 'h'.repeat(64) })
  let rule = markFolder(EMPTY_RULE, 'Docs', true, '')
  rule = markFile(rule, 'Docs/two.pdf', false, '')
  rule = markRun(rule, { dir: '', from: 'a.txt', to: 'b.txt' }, '', compareListingOrder)
  const deps = { ...spyDeps([]), activeShareDownloads: () => ['b.txt'] }
  const res = await resolveSelection(spaceId, share, overlayBackend, { rule, filter: 'pdf' }, deps)
  t.alike([...res.relPaths].sort(), ['Docs/old/three.pdf', 'Docs/one.pdf', 'a.txt', 'b.txt'], 'the run is the top folder\'s files from a.txt to b.txt, in the listing\'s order')
  t.alike([res.count, res.bytes, res.complete], [4, 40, true])
  t.is(res.hidden, 2, 'two covered files the filter does not show')
  t.is(res.onDevice, 1, 'by this device\'s records')
  t.alike([res.download, res.downloadBytes], [2, 20], 'not the one held, not the one already under way')

  const whole = await resolveSelection(spaceId, share, overlayBackend, { rule: markFolder(EMPTY_RULE, '', true, 'clip') }, deps)
  t.alike([...whole.relPaths].sort(), ['media/clip 10.mov', 'media/clip 2.mov'], 'ticked under a filter: its matches')
  const none = await resolveSelection(spaceId, share, overlayBackend, { rule: EMPTY_RULE }, deps)
  t.alike([none.count, none.relPaths], [0, []])
})

test('a file its owner is still preparing is covered by no rule', async (t) => {
  const { spaceId, share } = await peerShare(t, (relPath) => ({ size: 10, mtime: 1, contentHash: relPath === 'zeta' ? null : 'h'.repeat(64) }))
  const res = await resolveSelection(spaceId, share, overlayBackend, { rule: markFolder(EMPTY_RULE, '', true, '') }, spyDeps([]))
  t.is(res.count, PATHS.length - 1)
  t.absent(res.relPaths.includes('zeta'))
  t.is(res.preparing, 1, 'and is counted apart, so an answer can say it was left out')
})

test('the rows under way are read by path, from the engine\'s slots and the downloads kept', async (t) => {
  const { spaceId, share } = await peerShare(t)
  const deps = {
    ...spyDeps([]),
    activeShareDownloads: () => ['Docs/one.pdf'],
    listPendingForSpace: async () => [{ spaceId, filePath: '/Folder/media/clip 2.mov' }, { spaceId, filePath: '/Other/x' }, { spaceId, filePath: '/Folder/gone.bin' }],
  }
  const res = await listShareUnderWay(spaceId, share, overlayBackend, {}, deps)
  t.alike(res.entries.map((e) => e.relPath).sort(), ['Docs/one.pdf', 'media/clip 2.mov'], 'another share\'s download and a file that left the catalog are not rows')
  t.alike(res.notStarted, { files: 0, bytes: 0 }, 'with no batch still starting its files')
  const handing = await listShareUnderWay(spaceId, share, overlayBackend, {}, { ...deps, downloadsNotStarted: () => ({ files: 7, bytes: 70 }) })
  t.alike([handing.entries.length, handing.notStarted], [2, { files: 7, bytes: 70 }], 'the files a batch has not started yet are counted beside the rows')
  const none = { entries: [], notStarted: { files: 0, bytes: 0 }, run: null }
  t.alike(await listShareUnderWay(spaceId, share, overlayBackend, {}, spyDeps([])), none, 'nothing under way reads nothing')
  t.alike(await listShareUnderWay(spaceId, { ...share, owner: getLocalPublicKeyHex() }, overlayBackend, {}, deps), none, 'an own folder downloads nothing')
})
