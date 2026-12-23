import test from 'brittle'
import { batchAnnouncementKey, deriveDownloadProgress, deriveShareProgress } from '../../src/renderer/model/batch-progress.js'

const rowsOf = (list) => list.map(([key, status, size, got = 0]) => ({ key, status, size, got, transferId: `t-${key}` }))
const args = (list, opts = {}) => ({ rows: rowsOf(list), keyOf: (r) => r.key, bytesOf: (r) => r.got, ...opts })

test('a batch: all waiting → pct 0 and every file counted', (t) => {
  const p = deriveDownloadProgress(args([['a', 'waiting', 100], ['b', 'waiting', 100], ['c', 'waiting', 100]], { batchKeys: ['a', 'b', 'c'] }))
  t.alike(p, { files: 3, done: 0, bytesLeft: 300, pct: 0, moving: true, batchLive: true, transferIds: ['t-a', 't-b', 't-c'] })
})

test('a batch: its finished files count as done, in the files and the percentage', (t) => {
  const p = deriveDownloadProgress(args([['a', 'downloaded', 100], ['b', 'downloading', 100, 50], ['c', 'waiting', 100]], { batchKeys: ['a', 'b', 'c'] }))
  t.alike(p, { files: 3, done: 1, bytesLeft: 150, pct: 50, moving: true, batchLive: true, transferIds: ['t-b', 't-c'] })
})

test('a batch key that left the listing is skipped', (t) => {
  const p = deriveDownloadProgress(args([['a', 'downloading', 100, 10]], { batchKeys: ['a', 'gone'] }))
  t.alike(p, { files: 1, done: 0, bytesLeft: 90, pct: 10, moving: true, batchLive: true, transferIds: ['t-a'] })
})

test('nothing under way → null, which is also the everything-failed and everything-done case', (t) => {
  t.is(deriveDownloadProgress(args([['a', 'error', 100], ['b', 'downloaded', 100]], { batchKeys: ['a', 'b'] })), null)
  t.is(deriveDownloadProgress(args([['a', 'remote', 100]], { batchKeys: ['a'] })), null, 'an available row is not under way once the start window has passed')
  t.is(deriveDownloadProgress(args([])), null)
})

test('right after a start an available batch row counts, so the strip shows at once', (t) => {
  const p = deriveDownloadProgress(args([['a', 'remote', 100], ['b', 'downloaded', 100]], { batchKeys: ['a', 'b'], recent: true }))
  t.alike(p, { files: 2, done: 1, bytesLeft: 100, pct: 50, moving: true, batchLive: true, transferIds: ['t-a'] },
    'its transfer id rides along: the engine has already started it, so Cancel All must reach it')
})

test('a zero-byte batch gives no NaN', (t) => {
  t.alike(deriveDownloadProgress(args([['a', 'waiting', 0]], { batchKeys: ['a'] })).pct, 0)
})

test('REGRESSION (FIX-STRIP-LIVE-1: a restart lost the batch): downloads under way show with no batch at all', (t) => {
  const p = deriveDownloadProgress(args([['a', 'downloading', 100, 40], ['b', 'waiting', 100], ['c', 'downloaded', 100], ['d', 'remote', 100]]))
  t.alike(p, { files: 2, done: 0, bytesLeft: 160, pct: 20, moving: true, batchLive: false, transferIds: ['t-a', 't-b'] },
    'only the files under way count: a finished or available file is not part of it without a batch')
})

test('REGRESSION (FIX-STRIP-LIVE-2: an owner going offline retired the strip): paused downloads keep it, and say so', (t) => {
  const p = deriveDownloadProgress(args([['a', 'paused-offline', 100, 30], ['b', 'paused-interrupted', 100]], { batchKeys: ['a', 'b'] }))
  t.alike(p, { files: 2, done: 0, bytesLeft: 170, pct: 15, moving: false, batchLive: true, transferIds: ['t-a', 't-b'] })
  t.is(deriveDownloadProgress(args([['a', 'paused-offline', 100], ['b', 'downloading', 100]])).moving, true, 'one moving file makes it moving')
})

test('REGRESSION (FIX-STRIP-LIVE-3: clicked files never had a strip): two clicked downloads show, one does not', (t) => {
  t.is(deriveDownloadProgress(args([['a', 'downloading', 100], ['b', 'remote', 100]])), null, 'one file has its own row; no strip')
  t.ok(deriveDownloadProgress(args([['a', 'downloading', 100], ['b', 'waiting', 100]])), 'two files under way get the strip')
  t.ok(deriveDownloadProgress(args([['a', 'downloading', 100]], { batchKeys: ['a'] })), 'a one-file batch the user started keeps its strip')
})

test('a batch whose files all finished, beside other downloads, is no longer live', (t) => {
  const p = deriveDownloadProgress(args([['a', 'downloaded', 100], ['x', 'downloading', 100], ['y', 'waiting', 100]], { batchKeys: ['a'] }))
  t.is(p.batchLive, false, 'the batch can be retired')
  t.is(p.files, 3, 'while it is still recorded, its done file counts')
})

test('REGRESSION (FIX-801: a cancelled batch was announced as finished): the end of a batch says whether it finished or was cancelled', (t) => {
  t.is(batchAnnouncementKey({ live: false, ended: true, cancelled: true }), 'batch.progressCancelled')
  t.is(batchAnnouncementKey({ live: false, ended: true, cancelled: false }), 'batch.progressEnded')
  t.is(batchAnnouncementKey({ live: true, ended: false, cancelled: false }), 'batch.progressAnnounce')
  t.is(batchAnnouncementKey({ live: true, ended: false, cancelled: true }), 'batch.progressAnnounce', 'downloads still stopping are not yet cancelled')
  t.is(batchAnnouncementKey({ live: false, ended: false, cancelled: false }), null, 'nothing has run: nothing is said')
})

test('a batch still handing over counts every picked file from the press', (t) => {
  const keys = ['a', 'b', 'c', 'd']
  const at = (list) => deriveDownloadProgress(args(list, { batchKeys: keys, recent: true }))
  const steps = [
    at([['a', 'remote', 100], ['b', 'remote', 100], ['c', 'remote', 100], ['d', 'remote', 100]]),
    at([['a', 'downloading', 100, 50], ['b', 'waiting', 100], ['c', 'remote', 100], ['d', 'remote', 100]]),
    at([['a', 'downloaded', 100], ['b', 'downloading', 100, 50], ['c', 'waiting', 100], ['d', 'remote', 100]]),
  ]
  t.alike(steps.map((p) => [p.files, p.done, p.bytesLeft, p.pct]), [[4, 0, 400, 0], [4, 0, 350, 12], [4, 1, 250, 37]])
})

test('REGRESSION (FIX-STRIP-ANY-CLIENT: a batch this window did not ask for stayed at 0%): the worker\'s count of the run says what finished', (t) => {
  const rows = Array.from({ length: 200 }, (_, i) => ({ relPath: 'f' + i, status: i < 32 ? 'downloading' : 'waiting', size: 100, transferId: 't' + i }))
  const run = { files: 300, bytes: 30000, finished: 100, finishedBytes: 10000 }
  const p = deriveShareProgress({ rows, bytesOf: () => 0, run })
  t.alike([p.files, p.done, p.pct, p.bytesLeft, p.batchLive], [300, 100, 33, 20000, true])
  const starting = deriveShareProgress({ rows: rows.slice(0, 40), bytesOf: () => 0, run, notStarted: { files: 160, bytes: 16000 } })
  t.alike([starting.files, starting.done, starting.pct], [300, 100, 33], 'files not started yet are part of the run')
  const last = deriveShareProgress({ rows: rows.slice(0, 1), bytesOf: () => 50, run: { files: 300, bytes: 30000, finished: 299, finishedBytes: 29900 } })
  t.alike([last.files, last.done, last.pct], [300, 299, 99], 'the strip stays for the last file')
  t.is(deriveShareProgress({ rows: [], bytesOf: () => 0, run }), null, 'and nothing under way shows none')
})

test('a window\'s own batch goes before the worker\'s count', (t) => {
  const rows = [{ relPath: 'a', status: 'downloading', size: 100, transferId: 't-a' }]
  const p = deriveShareProgress({ rows, bytesOf: () => 0, batch: { keys: ['a', 'b'], bytes: 200 }, run: { files: 9, bytes: 900, finished: 5, finishedBytes: 500 } })
  t.alike([p.files, p.done], [2, 1])
})
