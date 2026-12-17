import test from 'brittle'
import { CONDITIONS, OFTEN, SEVERAL_DAYS, MANY_SINGLE_DOWNLOADS, SOLE_OWNER_MS, INVITE_UNANSWERED_MS, LARGE_STORAGE_BYTES } from '../../src/shared/tips/tip-conditions.js'
import {
  freshState, noteUsed, noteCount, noteDayOf, notePlace, noteTransfer, noteFileAdded, noteFolderShared, noteFolderUnshared,
  noteLooseDownload, noteApproval, noteInvite, noteNotified, noteSoleOwners, keyOf,
  DAY_MS, ADD_GO_GAP_MS, APPROVAL_GAP_MS, RESHARE_WITHIN_MS, NOTIFICATIONS_A_DAY,
} from '../../src/shared/tips/tip-record.js'
import { TIP, TIP_ORDER } from '../../src/shared/contract/tips.js'

const T0 = Date.UTC(2026, 11, 1, 12)
const space = (n, extra = {}) => ({
  spaceId: `s${n}`, name: `Space ${n}`, favorite: false, since: T0 - 100 * DAY_MS,
  members: 1, soleOwner: false, defaultIcon: false, downloadFolder: '', ...extra,
})
const facts = (extra = {}) => ({
  backupPromptDue: false, spaces: [space(1)], mirrors: 0, limited: false,
  ownedFolders: 0, hasPicture: true, storageBytes: null, openAtLogin: null, deliveredAlerts: null, ...extra,
})
const holds = (id, state, f = facts(), now = T0) => CONDITIONS[id](state, f, now)
const repeat = (n, state, change) => Array.from({ length: n }).reduce((s, _, i) => change(s, i), state)
const IN_S1 = { spaceId: 's1', spaceName: 'Space 1' }

test('every tip has a condition, and nothing holds for a fresh record', (t) => {
  for (const id of TIP_ORDER) {
    t.is(typeof CONDITIONS[id], 'function', id)
    t.is(holds(id, freshState()), null, `${id} on a fresh record`)
  }
})

test('stay online: a member waited for you, and Mirall does not start at login', (t) => {
  const state = noteUsed(freshState(), 'waitedOn')
  t.alike(holds(TIP.STAY_ONLINE, state, facts({ openAtLogin: false })), {})
  t.is(holds(TIP.STAY_ONLINE, state, facts({ openAtLogin: true })), null, 'starts at login')
  t.is(holds(TIP.STAY_ONLINE, state, facts({ openAtLogin: null })), null, 'the window did not say')
})

test('device to device: the first download from another member', (t) => {
  t.is(holds(TIP.DEVICE_TO_DEVICE, noteTransfer(freshState(), { bytes: 10, activeMs: 1 })), null, 'a send is not a download')
  const state = noteTransfer(freshState(), { bytes: 10, activeMs: 1, received: true, spaceId: 's1' })
  t.alike(holds(TIP.DEVICE_TO_DEVICE, state), {})
  t.alike(state.downloadSpaces, ['s1'])
})

test('unsharing keeps files: the first unshare, of a file or a folder', (t) => {
  t.alike(holds(TIP.UNSHARE_KEEPS, noteUsed(freshState(), 'unshared')), {})
})

test('mirror edits: names the folder the edit was kept in, while its space is there', (t) => {
  const state = notePlace(freshState(), 'mirrorEdit', { spaceId: 's1', shareId: 'f1' })
  t.alike(holds(TIP.MIRROR_EDITS, state), { ...IN_S1, shareId: 'f1' })
  t.is(holds(TIP.MIRROR_EDITS, state, facts({ spaces: [space(2)] })), null)
})

test('second owner: the only owner of a large space for two weeks', (t) => {
  const state = noteSoleOwners(freshState(), ['s1'], T0)
  const large = facts({ spaces: [space(1, { members: 3, soleOwner: true })] })
  t.is(holds(TIP.SECOND_OWNER, state, large, T0 + SOLE_OWNER_MS - 1), null, 'not two weeks yet')
  t.alike(holds(TIP.SECOND_OWNER, state, large, T0 + SOLE_OWNER_MS), IN_S1)
  t.is(noteSoleOwners(state, ['s1'], T0 + DAY_MS), state, 'a later look keeps the start')
  t.alike(noteSoleOwners(state, [], T0 + DAY_MS).soleOwnerSince, {}, 'a second owner starts it over')
})

test('share a folder: separate goes from one folder on disk, and no folder shared', (t) => {
  const dirKey = keyOf('/Users/a/Rushes')
  let state = repeat(OFTEN - 1, freshState(), (s, i) => noteFileAdded(s, { spaceId: 's1', dirKey }, T0 + i * 2 * ADD_GO_GAP_MS))
  state = noteFileAdded(state, { spaceId: 's1', dirKey }, T0 + (OFTEN - 2) * 2 * ADD_GO_GAP_MS + 1000)
  t.is(holds(TIP.SHARE_FOLDER, state), null, 'files added in one go count once')
  state = noteFileAdded(state, { spaceId: 's1', dirKey }, T0 + OFTEN * 2 * ADD_GO_GAP_MS)
  t.alike(holds(TIP.SHARE_FOLDER, state), IN_S1)
  t.is(holds(TIP.SHARE_FOLDER, state, facts({ ownedFolders: 1 })), null, 'a folder is already shared')
  t.absent(JSON.stringify(state).includes('Rushes'), 'the path itself is never kept')
})

test('drag to share: shared with the picker often, never dropped', (t) => {
  const picked = (s) => noteCount(notePlace(s, 'sharePicked', { spaceId: 's1' }), 'sharePicked')
  const state = repeat(OFTEN, freshState(), picked)
  t.alike(holds(TIP.DRAG_TO_SHARE, state), IN_S1)
  t.is(holds(TIP.DRAG_TO_SHARE, noteUsed(state, 'shareDropped')), null)
})

test('move a folder: unshared and shared again under its name within a day', (t) => {
  const nameKey = keyOf('Rushes')
  const late = noteFolderShared(noteFolderUnshared(freshState(), nameKey, T0), { spaceId: 's1', nameKey }, T0 + RESHARE_WITHIN_MS + 1)
  t.is(holds(TIP.MOVE_FOLDER, late), null, 'a day later is a new share')
  const state = noteFolderShared(noteFolderUnshared(freshState(), nameKey, T0), { spaceId: 's1', nameKey }, T0 + DAY_MS / 2)
  t.alike(holds(TIP.MOVE_FOLDER, state), IN_S1)
  t.is(holds(TIP.MOVE_FOLDER, noteUsed(state, 'relocated')), null, 'already moved one in place')
})

test('recipients and the delivered alert', (t) => {
  const shared = noteFileAdded(freshState(), { spaceId: 's1', dirKey: 'k' }, T0)
  t.is(holds(TIP.RECIPIENTS, shared), null, 'a small space')
  const large = facts({ spaces: [space(1, { members: 3 })] })
  t.alike(holds(TIP.RECIPIENTS, shared, large), IN_S1)
  const checked = repeat(OFTEN, shared, (s) => noteCount(s, 'recipientsOpened'))
  t.is(holds(TIP.RECIPIENTS, checked, large), null, 'the list was opened')
  t.alike(holds(TIP.DELIVERED_ALERT, checked, facts({ deliveredAlerts: false })), {})
  t.is(holds(TIP.DELIVERED_ALERT, checked, facts({ deliveredAlerts: true })), null)
})

test('select many: loose files downloaded one at a time, no batch download', (t) => {
  const state = repeat(MANY_SINGLE_DOWNLOADS, freshState(), (s) => noteLooseDownload(s, 's1'))
  t.alike(holds(TIP.SELECT_MANY, state), IN_S1)
  t.is(holds(TIP.SELECT_MANY, noteUsed(state, 'manyDownloaded')), null)
})

test('download folder: two spaces download into one folder, and downloads are often revealed', (t) => {
  let state = noteTransfer(freshState(), { bytes: 1, activeMs: 1, received: true, spaceId: 's1' })
  state = noteTransfer(state, { bytes: 1, activeMs: 1, received: true, spaceId: 's2' })
  state = repeat(OFTEN, state, (s) => noteCount(s, 'reveals'))
  const same = facts({ spaces: [space(1, { downloadFolder: '/dl' }), space(2, { downloadFolder: '/dl' })] })
  t.alike(holds(TIP.DOWNLOAD_FOLDER, state, same), IN_S1)
  t.is(holds(TIP.DOWNLOAD_FOLDER, state, facts({ spaces: [space(1, { downloadFolder: '/a' }), space(2, { downloadFolder: '/b' })] })), null)
  t.is(holds(TIP.DOWNLOAD_FOLDER, noteUsed(state, 'downloadFolderSet'), same), null)
})

test('transfers, resuming downloads and transfer details', (t) => {
  t.alike(holds(TIP.TRANSFERS, noteUsed(freshState(), 'concurrent')), {})
  t.is(holds(TIP.TRANSFERS, noteUsed(noteUsed(freshState(), 'concurrent'), 'transfersOpened')), null)
  t.alike(holds(TIP.DOWNLOADS_RESUME, noteUsed(freshState(), 'cancelledWaiting')), {})
  t.alike(holds(TIP.TRANSFER_DETAILS, noteUsed(freshState(), 'largeReceived')), {})
})

test('auto-approve: approvals one by one, never an auto-approving invite', (t) => {
  const quick = repeat(OFTEN, freshState(), (s, i) => noteApproval(s, 's1', T0 + i * 1000))
  t.is(quick.approvals.count, 1, 'Approve all is one go')
  const state = repeat(OFTEN, freshState(), (s, i) => noteApproval(s, 's1', T0 + i * 2 * APPROVAL_GAP_MS))
  t.alike(holds(TIP.AUTO_APPROVE, state), IN_S1)
  t.is(holds(TIP.AUTO_APPROVE, noteInvite(state, { spaceId: 's1', autoAdmit: true, members: 1 }, T0)), null)
})

test('web link: nobody joined in the days after an invite', (t) => {
  const state = noteInvite(freshState(), { spaceId: 's1', autoAdmit: false, members: 2 }, T0)
  const two = facts({ spaces: [space(1, { members: 2 })] })
  t.is(holds(TIP.WEB_LINK, state, two, T0 + INVITE_UNANSWERED_MS - 1), null, 'too soon')
  t.alike(holds(TIP.WEB_LINK, state, two, T0 + INVITE_UNANSWERED_MS), IN_S1)
  t.is(holds(TIP.WEB_LINK, state, facts({ spaces: [space(1, { members: 3 })] }), T0 + INVITE_UNANSWERED_MS), null, 'someone joined')
  t.is(holds(TIP.WEB_LINK, noteUsed(state, 'webLinkUsed'), two, T0 + INVITE_UNANSWERED_MS), null)
})

test('space icons and the profile picture', (t) => {
  const plain = [1, 2, 3].map((n) => space(n, { defaultIcon: true }))
  t.alike(holds(TIP.SPACE_ICON, freshState(), facts({ spaces: plain })), IN_S1)
  t.is(holds(TIP.SPACE_ICON, freshState(), facts({ spaces: [...plain.slice(1), space(1)] })), null, 'one has an icon')
  t.alike(holds(TIP.PROFILE_PICTURE, freshState(), facts({ hasPicture: false, spaces: [space(1, { members: 3 })] })), {})
  t.is(holds(TIP.PROFILE_PICTURE, freshState(), facts({ hasPicture: false })), null, 'nobody to see it')
})

test('getting around: shortcuts, filtering, searching the log', (t) => {
  const days = (name) => repeat(SEVERAL_DAYS, freshState(), (s, i) => noteDayOf(s, name, T0 + i * DAY_MS))
  t.alike(holds(TIP.SHORTCUTS, days('palette')), {})
  t.is(holds(TIP.SHORTCUTS, noteUsed(days('palette'), 'shortcutsOpened')), null)
  const folder = notePlace(days('largeFolder'), 'largeFolder', { spaceId: 's1', shareId: 'f1' })
  t.alike(holds(TIP.FILTER, folder), { ...IN_S1, shareId: 'f1' })
  t.is(holds(TIP.FILTER, noteUsed(folder, 'folderFiltered')), null)
  t.alike(holds(TIP.ACTIVITY_SEARCH, days('activity')), {})
  t.is(holds(TIP.ACTIVITY_SEARCH, noteUsed(days('activity'), 'activitySearched')), null)
})

test('notifications: many on one day, settings never opened', (t) => {
  const many = repeat(NOTIFICATIONS_A_DAY - 1, freshState(), (s, i) => noteNotified(s, T0 + i))
  t.is(holds(TIP.NOTIFICATIONS, many), null)
  t.is(holds(TIP.NOTIFICATIONS, noteNotified(many, T0 + 2 * DAY_MS)), null, 'a new day starts over')
  const state = noteNotified(many, T0 + 1000)
  t.alike(holds(TIP.NOTIFICATIONS, state), {})
  t.is(holds(TIP.NOTIFICATIONS, noteUsed(state, 'notificationSettingsOpened')), null)
})

test('storage: a large store, Storage never opened', (t) => {
  t.is(holds(TIP.STORAGE, freshState(), facts({ storageBytes: LARGE_STORAGE_BYTES - 1 })), null)
  t.alike(holds(TIP.STORAGE, freshState(), facts({ storageBytes: LARGE_STORAGE_BYTES })), {})
  t.is(holds(TIP.STORAGE, noteUsed(freshState(), 'storageSettingsOpened'), facts({ storageBytes: LARGE_STORAGE_BYTES })), null)
})
