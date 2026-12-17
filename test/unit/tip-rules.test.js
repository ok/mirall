import test from 'brittle'
import { dueTip, TIP_EVERY_MS, FIRST_USE_QUIET_MS, SPACED_MS } from '../../src/shared/tips/tip-rules.js'
import {
  freshState, noteDay, noteSpaceOpened, noteSingleDownload, noteTransfer, noteUsed, tipShown, tipDismissed,
  DAY_MS, LARGE_FILE_BYTES, LONG_TRANSFER_MS,
} from '../../src/shared/tips/tip-record.js'
import { SEVERAL_DAYS, MANY_SINGLE_DOWNLOADS } from '../../src/shared/tips/tip-conditions.js'
import { TIP, TIP_ORDER } from '../../src/shared/contract/tips.js'

const T0 = Date.UTC(2026, 9, 1, 12)
const space = (n, extra = {}) => ({
  spaceId: `s${n}`, name: `Space ${n}`, favorite: false, since: T0 - 100 * DAY_MS,
  members: 1, soleOwner: false, defaultIcon: false, downloadFolder: '', ...extra,
})
const facts = (extra = {}) => ({
  backupPromptDue: false, spaces: [space(1)], mirrors: 0, limited: false,
  ownedFolders: 0, hasPicture: true, storageBytes: null, openAtLogin: null, deliveredAlerts: null, ...extra,
})

// A person who has used the app on enough days for the palette tip, and never opened the palette.
function usedForDays(days = SEVERAL_DAYS, state = freshState()) {
  for (let i = 0; i < days; i++) state = noteDay(state, T0 - (days - i) * DAY_MS)
  return state
}
const idOf = (tip) => tip?.id ?? null

test('nothing shows while no condition holds', (t) => {
  t.is(dueTip({ now: T0, state: freshState(), facts: facts() }), null)
  t.is(dueTip({ now: T0, state: usedForDays(SEVERAL_DAYS - 1), facts: facts() }), null, 'two days of use is not several')
})

test('the backup question comes first', (t) => {
  const state = usedForDays()
  t.is(idOf(dueTip({ now: T0, state, facts: facts() })), TIP.PALETTE)
  t.is(dueTip({ now: T0, state, facts: facts({ backupPromptDue: true }) }), null)
})

test('no tip before there is a space, nor in the first week of use', (t) => {
  const state = usedForDays()
  t.is(dueTip({ now: T0, state, facts: facts({ spaces: [] }) }), null, 'no space')
  const fresh = { ...state, firstSeenAt: T0 - 2 * DAY_MS }
  const young = facts({ spaces: [space(1, { since: T0 - 2 * DAY_MS })] })
  t.is(dueTip({ now: T0, state: fresh, facts: young }), null, 'two days in')
  t.is(idOf(dueTip({ now: T0 - 2 * DAY_MS + FIRST_USE_QUIET_MS, state: fresh, facts: young })), TIP.PALETTE, 'a week in')
})

test('a space older than the record counts as first use', (t) => {
  const state = { ...usedForDays(), firstSeenAt: T0 }
  t.is(idOf(dueTip({ now: T0, state, facts: facts() })), TIP.PALETTE, 'an existing user does not wait a week after updating')
  t.is(dueTip({ now: T0, state, facts: facts({ spaces: [space(1, { since: null })] }) }), null, 'no date on the space: the record counts')
})

test('a shown tip stays for its week, then never returns', (t) => {
  let state = usedForDays()
  state = tipShown(state, TIP.PALETTE, T0)
  t.is(idOf(dueTip({ now: T0 + TIP_EVERY_MS - 1, state, facts: facts() })), TIP.PALETTE, 'still on screen within the week')
  t.is(dueTip({ now: T0 + TIP_EVERY_MS, state, facts: facts() }), null, 'gone when the week ends')
  t.is(dueTip({ now: T0 + 400 * DAY_MS, state, facts: facts() }), null, 'and it does not come back')
  t.is(tipShown(state, TIP.PALETTE, T0 + DAY_MS), state, 'showing it again does not restart its week')
})

test('"Got it" removes a tip at once and holds the week', (t) => {
  let state = noteTransfer(usedForDays(), { bytes: LARGE_FILE_BYTES, activeMs: 0 })
  state = tipDismissed(state, TIP.PALETTE, T0)
  t.is(dueTip({ now: T0 + DAY_MS, state, facts: facts() }), null, 'no second tip in the same week')
  t.is(idOf(dueTip({ now: T0 + TIP_EVERY_MS, state, facts: facts() })), TIP.CHECK_FILE, 'the next one a week later')
})

test('a tip leaves when its feature is used', (t) => {
  let state = tipShown(usedForDays(), TIP.PALETTE, T0)
  state = noteUsed(state, 'paletteOpened')
  t.is(dueTip({ now: T0 + DAY_MS, state, facts: facts() }), null)
})

test('a tip for a feature already used is never offered', (t) => {
  const state = noteUsed(usedForDays(), 'paletteOpened')
  t.is(dueTip({ now: T0, state, facts: facts() }), null)
})

test('favorites: three spaces, no favorite, one of them opened on several days', (t) => {
  const three = [space(1), space(2), space(3)]
  let state = freshState()
  for (let i = 0; i < SEVERAL_DAYS; i++) {
    state = noteSpaceOpened(state, 's2', T0 - (i + 1) * DAY_MS)
    state = noteSpaceOpened(state, 's2', T0 - (i + 1) * DAY_MS + 1000)
  }
  t.is(state.spaceOpens.s2.count, SEVERAL_DAYS, 'two opens on one day count once')
  const tip = dueTip({ now: T0, state, facts: facts({ spaces: three }) })
  t.alike(tip, { id: TIP.FAVORITES, context: { spaceId: 's2', spaceName: 'Space 2' } })
  t.is(dueTip({ now: T0, state, facts: facts({ spaces: three.slice(0, 2) }) }), null, 'two spaces')
  t.is(dueTip({ now: T0, state, facts: facts({ spaces: [space(1, { favorite: true }), space(2), space(3)] }) }), null, 'a favorite exists')
  t.is(dueTip({ now: T0, state, facts: facts({ spaces: [space(1), space(3), space(4)] }) }), null, 'the opened space is gone')
})

test('mirror: many single downloads from one folder, and nothing mirrored', (t) => {
  let state = freshState()
  for (let i = 0; i < MANY_SINGLE_DOWNLOADS - 1; i++) state = noteSingleDownload(state, { spaceId: 's1', shareId: 'f1', folder: 'Rushes' })
  state = noteSingleDownload(state, { spaceId: 's1', shareId: 'f2', folder: 'Stills' })
  t.is(dueTip({ now: T0, state, facts: facts() }), null, 'spread over two folders')
  state = noteSingleDownload(state, { spaceId: 's1', shareId: 'f1', folder: 'Rushes' })
  t.alike(dueTip({ now: T0, state, facts: facts() }), { id: TIP.MIRROR, context: { spaceId: 's1', spaceName: 'Space 1', folder: 'Rushes' } })
  t.is(dueTip({ now: T0, state, facts: facts({ mirrors: 1 }) }), null, 'already mirroring')
})

test('check a file: a large file received, none checked', (t) => {
  t.is(dueTip({ now: T0, state: noteTransfer(freshState(), { bytes: LARGE_FILE_BYTES - 1, activeMs: 0 }), facts: facts() }), null)
  const state = noteTransfer(freshState(), { bytes: LARGE_FILE_BYTES, activeMs: 0 })
  t.is(idOf(dueTip({ now: T0, state, facts: facts() })), TIP.CHECK_FILE)
  t.is(idOf(dueTip({ now: T0, state: noteUsed(state, 'fileChecked'), facts: facts() })), TIP.TRANSFER_DETAILS, 'the same signal also leads to Transfer Details')
  t.is(dueTip({ now: T0, state: noteUsed(noteUsed(state, 'fileChecked'), 'detailsOpened'), facts: facts() }), null)
})

test('two tips from the same signal are a month apart', (t) => {
  let state = noteTransfer(freshState(), { bytes: LARGE_FILE_BYTES, activeMs: 0 })
  state = tipShown(state, TIP.CHECK_FILE, T0)
  t.is(dueTip({ now: T0 + TIP_EVERY_MS, state, facts: facts() }), null, 'a week later is too soon')
  t.is(dueTip({ now: T0 + SPACED_MS - 1, state, facts: facts() }), null)
  t.is(idOf(dueTip({ now: T0 + SPACED_MS, state, facts: facts() })), TIP.TRANSFER_DETAILS)
})

test('limits: a long transfer, and no limit ever set', (t) => {
  t.is(dueTip({ now: T0, state: noteTransfer(freshState(), { bytes: 1, activeMs: LONG_TRANSFER_MS - 1 }), facts: facts() }), null)
  const state = noteTransfer(freshState(), { bytes: 1, activeMs: LONG_TRANSFER_MS })
  t.is(idOf(dueTip({ now: T0, state, facts: facts() })), TIP.LIMITS)
  t.is(dueTip({ now: T0, state, facts: facts({ limited: true }) }), null, 'a limit is in force')
  t.is(dueTip({ now: T0, state: noteUsed(state, 'limitSet'), facts: facts() }), null, 'a limit was set once')
})

test('tips come one a week, in order, each once', (t) => {
  let state = usedForDays()
  state = noteTransfer(state, { bytes: LARGE_FILE_BYTES, activeMs: LONG_TRANSFER_MS })
  const seen = []
  for (let week = 0; week < TIP_ORDER.length + 2; week++) {
    const now = T0 + week * TIP_EVERY_MS
    const tip = dueTip({ now, state, facts: facts() })
    if (!tip) continue
    seen.push(tip.id)
    state = tipShown(state, tip.id, now)
  }
  t.alike(seen, [TIP.CHECK_FILE, TIP.PALETTE, TIP.LIMITS, TIP.TRANSFER_DETAILS])
})
