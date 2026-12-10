// When the app offers a feature tip, and when it stays quiet. A tip names one feature the person has
// not used and that their own use suggests would help. At most one a week, each tip once, none while
// the backup question is due, none before there is a space or in the first week of use. A tip that
// was shown stays for its week unless it is dismissed or its feature gets used, and never returns.
// Pure: the worker keeps the record (tips-state.js) and passes the clock and the live facts in.
import { TIP, TIP_ORDER } from '../contract/tips.js'

export const DAY_MS = 24 * 60 * 60 * 1000
export const TIP_EVERY_MS = 7 * DAY_MS
export const FIRST_USE_QUIET_MS = 7 * DAY_MS
// What "several days", "many files", "a large file" and "a long stretch" mean.
export const SEVERAL_DAYS = 3
export const MANY_SINGLE_DOWNLOADS = 5
export const LARGE_FILE_BYTES = 1e9
export const LONG_TRANSFER_MS = 30 * 60 * 1000
export const FAVORITES_MIN_SPACES = 3

/**
 * @typedef {{ count: number, last: number }} DayCount  distinct local days, and the last one counted
 * @typedef {{ count: number, spaceId: string, folder: string }} FolderDownloads
 * @typedef {{
 *   firstSeenAt: number | null,
 *   shown: Record<string, number>,
 *   dismissed: string[],
 *   days: DayCount,
 *   spaceOpens: Record<string, DayCount>,
 *   singleDownloads: Record<string, FolderDownloads>,
 *   paletteOpened: boolean, fileChecked: boolean, limitSet: boolean, largeReceived: boolean, longTransfer: boolean,
 * }} TipsState
 * @typedef {{ spaceId: string, name: string, favorite: boolean, since: number | null }} TipSpace
 * @typedef {{ backupPromptDue: boolean, spaces: TipSpace[], mirrors: number, limited: boolean }} TipFacts
 * @typedef {{ spaceId?: string, spaceName?: string, folder?: string }} TipContext
 * @typedef {{ id: string, context: TipContext }} DueTip
 */

/** @returns {TipsState} */
export function freshState() {
  return {
    firstSeenAt: null,
    shown: {},
    dismissed: [],
    days: { count: 0, last: 0 },
    spaceOpens: {},
    singleDownloads: {},
    paletteOpened: false,
    fileChecked: false,
    limitSet: false,
    largeReceived: false,
    longTransfer: false,
  }
}

/** The local calendar day of a time, as one comparable number. @param {number} now */
export function dayStamp(now) {
  const d = new Date(now)
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate()
}

/** @param {DayCount | undefined} counted @param {number} day @returns {DayCount} */
function countDay(counted, day) {
  if (!counted) return { count: 1, last: day }
  return counted.last === day ? counted : { count: counted.count + 1, last: day }
}

/** @param {TipsState} state @param {number} now @returns {TipsState} */
export function noteDay(state, now) {
  const days = countDay(state.days.count ? state.days : undefined, dayStamp(now))
  const firstSeenAt = state.firstSeenAt ?? now
  return days === state.days && firstSeenAt === state.firstSeenAt ? state : { ...state, days, firstSeenAt }
}

/** @param {TipsState} state @param {string} spaceId @param {number} now @returns {TipsState} */
export function noteSpaceOpened(state, spaceId, now) {
  const opens = countDay(state.spaceOpens[spaceId], dayStamp(now))
  return opens === state.spaceOpens[spaceId] ? state : { ...state, spaceOpens: { ...state.spaceOpens, [spaceId]: opens } }
}

/** @param {TipsState} state @param {{ spaceId: string, shareId: string, folder: string }} download @returns {TipsState} */
export function noteSingleDownload(state, { spaceId, shareId, folder }) {
  const key = `${spaceId}:${shareId}`
  const count = (state.singleDownloads[key]?.count ?? 0) + 1
  return { ...state, singleDownloads: { ...state.singleDownloads, [key]: { count, spaceId, folder } } }
}

/** @param {TipsState} state @param {{ bytes: number, activeMs: number }} transfer @returns {TipsState} */
export function noteTransfer(state, { bytes, activeMs }) {
  const largeReceived = state.largeReceived || bytes >= LARGE_FILE_BYTES
  const longTransfer = state.longTransfer || activeMs >= LONG_TRANSFER_MS
  return largeReceived === state.largeReceived && longTransfer === state.longTransfer ? state : { ...state, largeReceived, longTransfer }
}

/** @param {TipsState} state @param {'paletteOpened' | 'fileChecked' | 'limitSet'} flag @returns {TipsState} */
export function noteUsed(state, flag) {
  return state[flag] ? state : { ...state, [flag]: true }
}

/** @param {TipsState} state @param {string} id @param {number} now @returns {TipsState} */
export function tipShown(state, id, now) {
  return id in state.shown ? state : { ...state, shown: { ...state.shown, [id]: now } }
}

/** @param {TipsState} state @param {string} id @param {number} now @returns {TipsState} */
export function tipDismissed(state, id, now) {
  const seen = tipShown(state, id, now)
  return seen.dismissed.includes(id) ? seen : { ...seen, dismissed: [...seen.dismissed, id] }
}

/** @param {TipsState} state @param {TipFacts} facts @returns {TipContext | null} */
function favoritesContext(state, facts) {
  if (facts.spaces.length < FAVORITES_MIN_SPACES || facts.spaces.some((s) => s.favorite)) return null
  const opened = facts.spaces
    .map((space) => ({ space, days: state.spaceOpens[space.spaceId]?.count ?? 0 }))
    .filter((o) => o.days >= SEVERAL_DAYS)
    .sort((a, b) => b.days - a.days)[0]
  return opened ? { spaceId: opened.space.spaceId, spaceName: opened.space.name } : null
}

/** @param {TipsState} state @param {TipFacts} facts @returns {TipContext | null} */
function mirrorContext(state, facts) {
  if (facts.mirrors > 0) return null
  for (const { count, spaceId, folder } of Object.values(state.singleDownloads)) {
    const space = facts.spaces.find((s) => s.spaceId === spaceId)
    if (count >= MANY_SINGLE_DOWNLOADS && space) return { spaceId, spaceName: space.name, folder }
  }
  return null
}

/** The condition of one tip: its context while it holds, null once it does not. @type {Record<string, (state: TipsState, facts: TipFacts) => TipContext | null>} */
const CONDITIONS = {
  [TIP.FAVORITES]: favoritesContext,
  [TIP.PALETTE]: (state) => (!state.paletteOpened && state.days.count >= SEVERAL_DAYS ? {} : null),
  [TIP.MIRROR]: mirrorContext,
  [TIP.CHECK_FILE]: (state) => (state.largeReceived && !state.fileChecked ? {} : null),
  [TIP.LIMITS]: (state, facts) => (state.longTransfer && !state.limitSet && !facts.limited ? {} : null),
}

/** @param {string} id @param {TipsState} state @param {TipFacts} facts @returns {DueTip | null} */
function holding(id, state, facts) {
  const context = CONDITIONS[id]?.(state, facts)
  return context ? { id, context } : null
}

/** People who used the app before it kept this record count from their oldest space. @param {TipsState} state @param {TipFacts} facts @param {number} now */
function firstUse(state, facts, now) {
  const since = facts.spaces.map((s) => s.since).filter((t) => typeof t === 'number')
  return Math.min(state.firstSeenAt ?? now, ...since)
}

/**
 * @param {{ now: number, state: TipsState, facts: TipFacts }} input
 * @returns {DueTip | null}
 */
export function dueTip({ now, state, facts }) {
  if (facts.backupPromptDue || facts.spaces.length === 0) return null
  if (now - firstUse(state, facts, now) < FIRST_USE_QUIET_MS) return null
  const [latest] = Object.entries(state.shown).sort((a, b) => b[1] - a[1])
  if (latest && now - latest[1] < TIP_EVERY_MS) {
    return state.dismissed.includes(latest[0]) ? null : holding(latest[0], state, facts)
  }
  for (const id of TIP_ORDER) {
    const tip = id in state.shown ? null : holding(id, state, facts)
    if (tip) return tip
  }
  return null
}
