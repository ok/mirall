import test from 'brittle'
import { foldPage, keepRowIdentity, isTerminalListingError } from '../../src/renderer/model/folder-pages.js'
import { deriveShareProgress } from '../../src/renderer/model/batch-progress.js'
import { mirrorSyncOf } from '../../src/renderer/model/mirror-sync.js'
import { fetchingBytesOf } from '../../src/renderer/model/row-view.js'

const page = (complete, n) => ({ dir: '', folders: [], entries: Array.from({ length: n }, (_, i) => ({ relPath: 'f' + i })), offset: 0, count: n, complete, total: n, totalBytes: 0, onDevice: 0, onDeviceBytes: 0 })

test('a page never goes from a complete answer back to a partial one', (t) => {
  const full = page(true, 5)
  const partial = page(false, 2)
  t.is(foldPage(null, partial), partial, 'a first partial answer is shown: something beats nothing')
  t.is(foldPage(partial, page(false, 3)).count, 3, 'a later partial one replaces it: the list is filling in')
  t.is(foldPage(partial, full).count, 5)
  t.is(foldPage(full, partial), full, 'REGRESSION (FIX-NEVER-BLANK): the owner going quiet does not shrink the page')
  const newer = page(true, 4)
  t.is(foldPage(full, newer).count, 4, 'a complete answer always wins, smaller or not')
  t.is(foldPage(full, null), full)
})

test('a re-read keeps the object of every row that did not change', (t) => {
  const r = (relPath, status = 'remote') => ({ relPath, size: 1, hash: 'h', mtime: 0, status, localPath: null, verified: false, mirrored: false })
  const prev = [r('a'), r('b'), r('c')]
  const next = keepRowIdentity(prev, [r('a'), r('b', 'downloading'), r('d')])
  t.is(next[0], prev[0], 'unchanged: the same object')
  t.not(next[1], prev[1], 'changed: the fresh one')
  t.alike(next.map((x) => [x.relPath, x.status]), [['a', 'remote'], ['b', 'downloading'], ['d', 'remote']], 'and always the fresh content')
  const folded = foldPage({ ...page(true, 0), entries: prev }, { ...page(true, 0), entries: [r('a'), r('b'), r('c')] })
  t.ok(folded.entries.every((row, i) => row === prev[i]), 'a page folds the same way')
})

test('only a gone or revoked share is a terminal failure', (t) => {
  t.ok(isTerminalListingError(Object.assign(new Error('x'), { code: 'SHARE_NOT_FOUND' })))
  t.ok(isTerminalListingError(Object.assign(new Error('x'), { code: 'EOWNERSHIP' })))
  t.absent(isTerminalListingError(Object.assign(new Error('x'), { code: 'ETIMEDOUT' })))
  t.absent(isTerminalListingError(null))
})

const row = (relPath, status, size, transferId = 't-' + relPath) => ({ relPath, status, size, transferId })
const half = (r) => r.size / 2

test('the strip over the rows under way: a batch file in none of them has finished', (t) => {
  const rows = [row('a', 'downloading', 100), row('b', 'waiting', 100)]
  const batch = { keys: ['a', 'b', 'c', 'd'], bytes: 400 }
  t.alike(deriveShareProgress({ rows, bytesOf: half, batch }), {
    files: 4, done: 2, bytesLeft: 100, pct: 75, moving: true, batchLive: true, transferIds: ['t-a', 't-b'],
  })
})

test('inside the start window a batch file not under way has not started yet', (t) => {
  const batch = { keys: ['a', 'b', 'c'], bytes: 300 }
  const p = deriveShareProgress({ rows: [row('a', 'downloading', 100)], bytesOf: half, batch, recent: true })
  t.alike([p.files, p.done, p.bytesLeft, p.pct, p.moving, p.batchLive], [3, 0, 250, 16, true, true])
  const none = deriveShareProgress({ rows: [], bytesOf: half, batch, recent: true })
  t.alike([none.files, none.done, none.batchLive], [3, 0, true], 'the strip shows at once')
})

// A batch of ten 100-byte files as its request hands them to the engine: `started` have been
// reached, of which `finished` are done and the rest are half fetched. The worker has counted the
// batch, so its start window no longer applies.
function handover(started, finished) {
  const keys = Array.from({ length: 10 }, (_, i) => 'f' + i)
  const rows = keys.slice(finished, started).map((key) => row(key, 'downloading', 100))
  const notStarted = { files: 10 - started, bytes: (10 - started) * 100 }
  return deriveShareProgress({ rows, bytesOf: half, batch: { keys, bytes: 1000 }, notStarted })
}

test('REGRESSION (FIX-802: the strip counted the queue while a batch was still starting): the strip covers the whole batch from the press', (t) => {
  const steps = [handover(2, 0), handover(4, 1), handover(6, 4), handover(10, 7)]
  t.alike(steps.map((p) => p.files), [10, 10, 10, 10], 'every file of the batch, started or not')
  t.alike(steps.map((p) => p.done), [0, 1, 4, 7], 'a file that left the rows after it started has finished')
  t.alike(steps.map((p) => p.bytesLeft), [900, 750, 500, 150], 'the bytes left only shrink')
  t.alike(steps.map((p) => p.pct), [10, 25, 50, 85], 'and the percentage only grows')
  t.ok(steps.every((p) => p.batchLive && p.moving), 'the batch is live for as long as a file has not started')
})

test('a batch whose files are still being read has started none and fetched nothing', (t) => {
  const batch = { keys: ['a', 'b', 'c', 'd'], bytes: 400 }
  const reading = deriveShareProgress({ rows: [], bytesOf: half, batch, recent: true, notStarted: { files: 3, bytes: null } })
  t.alike([reading.files, reading.done, reading.bytesLeft, reading.pct], [4, 1, 400, 0], 'a file already here is done; its bytes wait for the count')
  const stale = deriveShareProgress({ rows: [], bytesOf: half, batch, recent: true, notStarted: { files: 0, bytes: 0 } })
  t.alike([stale.files, stale.done, stale.bytesLeft], [4, 0, 400], 'a reading from before the press counts nothing started')
  const over = deriveShareProgress({ rows: [row('a', 'downloading', 100)], bytesOf: half, batch, notStarted: { files: 0, bytes: 0 } })
  t.alike([over.files, over.done, over.bytesLeft, over.pct], [4, 3, 50, 87], 'once every file was started, a file in no row has finished')
})

test('no strip once nothing is under way, nor for one lone download outside a batch', (t) => {
  t.is(deriveShareProgress({ rows: [], bytesOf: half, batch: { keys: ['a'], bytes: 10 } }), null, 'the batch has finished')
  t.is(deriveShareProgress({ rows: [row('a', 'downloading', 10)], bytesOf: half }), null)
  t.is(deriveShareProgress({ rows: [row('a', 'downloaded', 10), row('b', 'remote', 10)], bytesOf: half }), null, 'rows at rest count for nothing')
  const two = deriveShareProgress({ rows: [row('a', 'downloading', 10), row('b', 'paused-offline', 10)], bytesOf: half })
  t.alike([two.files, two.done, two.moving, two.batchLive], [2, 0, true, false])
  const held = deriveShareProgress({ rows: [row('a', 'paused-interrupted', 10), row('b', 'paused-offline', 10)], bytesOf: half })
  t.is(held.moving, false, 'held rows alone do not move')
})

const numbers = (over = {}) => ({ total: 10, totalBytes: 1000, onDevice: 4, onDeviceBytes: 400, complete: true, ...over })

test('a mirror\'s sync from the share\'s numbers', (t) => {
  t.alike(mirrorSyncOf(numbers(), { fetchingBytes: 50 }), { active: true, files: 6, onDevice: 4, bytesRemaining: 550, pct: 45, indeterminate: false })
  t.alike(mirrorSyncOf(numbers({ onDevice: 10, onDeviceBytes: 1000 })), { active: false, files: 0, onDevice: 10, bytesRemaining: 0, pct: null, indeterminate: false })
  t.is(mirrorSyncOf(numbers(), { enabled: false }).active, false, 'a paused mirror is not syncing')
  t.alike([mirrorSyncOf(numbers({ complete: false })).pct, mirrorSyncOf(numbers({ complete: false })).indeterminate], [null, true], 'a partial read cannot be measured against')
  t.is(mirrorSyncOf(numbers(), { fetchingBytes: 5000 }).bytesRemaining, 0, 'never below zero')
  t.is(mirrorSyncOf(null).active, false)
})

test('the bytes on their way are the download frames only', (t) => {
  t.is(fetchingBytesOf([{ bytes: 10, phase: 'downloading' }, { bytes: 5 }, { bytes: 99, phase: 'publishing' }, { bytes: 99, phase: 'preparing' }]), 15)
})
