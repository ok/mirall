import test from 'brittle'
import { mirrorRowView } from '../../src/renderer/model/transfer-mirror-row.js'
import { mirrorSyncOf } from '../../src/renderer/model/mirror-sync.js'

const mirror = (state, over = {}) => ({ shareId: 'm', ownerKey: 'o', ownerName: 'Maya', name: 'Dailies', state, faultCode: null, blocked: 0, ...over })
const numbers = (over = {}) => ({ total: 100, totalBytes: 1000, onDevice: 38, onDeviceBytes: 380, complete: true, ...over })
const keys = (view) => view.phrases.map((p) => p.key)

test('a syncing folder says how many files are to come, from whom, and how much', (t) => {
  const view = mirrorRowView(mirror('syncing'), mirrorSyncOf(numbers()))
  t.alike(view.phrases, [{ key: 'folder.syncingSummaryPeer', count: 62, owner: 'Maya' }, { key: 'folder.syncingFetchSize', bytes: 620 }])
  t.alike([view.badge.labelKey, view.verb, view.icon, view.verbLabelKey], ['folder.statusSyncing', 'pause', 'pause', 'shortcuts.folderPause'])
  t.alike([view.pct, view.indeterminate, view.alert], [38, false, null])
})

test('a folder row carries a share of the folder, never a speed or a time remaining', (t) => {
  for (const state of ['syncing', 'waiting', 'paused', 'fault']) {
    const view = mirrorRowView(mirror(state), mirrorSyncOf(numbers()))
    t.alike(Object.keys(view).sort(), ['alert', 'badge', 'icon', 'indeterminate', 'pct', 'phrases', 'verb', 'verbLabelKey'], state)
  }
})

test('before its count is read, and on a read that is not whole, the bar does not claim a share', (t) => {
  const unread = mirrorRowView(mirror('syncing'), null)
  t.alike([unread.indeterminate, keys(unread)], [true, ['transfers.mirrorSyncingFrom']])
  const partial = mirrorRowView(mirror('syncing'), mirrorSyncOf(numbers({ complete: false })))
  t.alike([partial.indeterminate, partial.phrases[0].count], [true, 62], 'the files left are still named')
})

test('a folder waiting for its owner names the owner, and can still be paused', (t) => {
  const view = mirrorRowView(mirror('waiting'), mirrorSyncOf(numbers()))
  t.alike(view.phrases, [{ key: 'transfers.mirrorFilesLeft', count: 62 }, { key: 'transfers.mirrorOwnerOffline', owner: 'Maya' }])
  t.alike([view.badge.labelKey, view.verb], ['status.ownerOffline', 'pause'])
})

test('a paused folder keeps its share and offers Resume', (t) => {
  const view = mirrorRowView(mirror('paused'), mirrorSyncOf(numbers()))
  t.alike(view.phrases, [{ key: 'folder.statusPaused' }, { key: 'transfers.mirrorFilesLeftFrom', count: 62, owner: 'Maya' }])
  t.alike([view.badge.labelKey, view.verb, view.icon, view.verbLabelKey, view.pct], ['folder.statusPaused', 'resume', 'play_arrow', 'shortcuts.folderResume', 38])
})

test('a stopped folder names its reason and how Try again lifts it', (t) => {
  const disk = mirrorRowView(mirror('fault', { faultCode: 'TRANSFER_DISK_FULL' }), mirrorSyncOf(numbers()))
  t.alike(disk.alert, { key: 'transfers.mirrorStopped', faultCode: 'TRANSFER_DISK_FULL' })
  t.alike([disk.badge.labelKey, disk.verb, disk.icon, keys(disk)], ['folder.statusFault', 'enable', 'refresh', ['transfers.mirrorFilesLeft']])
  const stuck = mirrorRowView(mirror('fault', { blocked: 2 }), mirrorSyncOf(numbers()))
  t.alike(stuck.alert, { key: 'transfers.mirrorBlocked', count: 2 })
  t.is(stuck.verb, 'retry', 'the mirror is running: only the files it gave up on are asked for again')
})
