// What the tips record holds about the person's own use, and how each thing they do changes it. Only
// flags, counts, times and space or folder ids are kept: a name or a path is reduced to a key first.
// Pure: the worker keeps the record (tips-state.js) and passes the clock in.

export const DAY_MS = 24 * 60 * 60 * 1000
export const LARGE_FILE_BYTES = 1e9
export const LONG_TRANSFER_MS = 30 * 60 * 1000
// Files added from one folder within this gap are one go; a longer pause starts the next.
export const ADD_GO_GAP_MS = 60 * 1000
// Approvals closer together than this are one go, as Approve all sends them.
export const APPROVAL_GAP_MS = 60 * 1000
export const RESHARE_WITHIN_MS = DAY_MS
export const NOTIFICATIONS_A_DAY = 20
const ADD_KEPT_MS = 30 * DAY_MS

export const TIP_FLAGS = /** @type {const} */ ([
  'paletteOpened', 'fileChecked', 'limitSet', 'largeReceived', 'longTransfer',
  'received', 'unshared', 'waitedOn', 'relocated', 'shareDropped', 'detailsOpened', 'autoAdmitUsed', 'webLinkUsed',
  'downloadFolderSet', 'manyDownloaded', 'transfersOpened', 'concurrent', 'cancelledWaiting', 'shortcutsOpened',
  'folderFiltered', 'activitySearched', 'notificationSettingsOpened', 'storageSettingsOpened', 'manyNotifications',
])
export const TIP_COUNTS = /** @type {const} */ (['sharePicked', 'recipientsOpened', 'reveals'])
export const TIP_DAY_COUNTS = /** @type {const} */ (['palette', 'activity', 'largeFolder'])
export const TIP_PLACES = /** @type {const} */ (['mirrorEdit', 'reshared', 'sharePicked', 'largeFolder', 'approved'])

/**
 * @typedef {(typeof TIP_FLAGS)[number]} TipFlag
 * @typedef {(typeof TIP_COUNTS)[number]} TipCount
 * @typedef {(typeof TIP_DAY_COUNTS)[number]} TipDayCount
 * @typedef {(typeof TIP_PLACES)[number]} TipPlaceName
 * @typedef {{ count: number, last: number }} DayCount  distinct local days, and the last one counted
 * @typedef {{ count: number, spaceId: string, folder: string }} FolderDownloads
 * @typedef {{ count: number, last: number, spaceId: string }} AddGoes
 * @typedef {{ spaceId: string, shareId?: string }} TipPlace
 * @typedef {{ spaceId: string, at: number, members: number }} InviteMade
 * @typedef {{
 *   firstSeenAt: number | null,
 *   shown: Record<string, number>,
 *   dismissed: string[],
 *   days: DayCount,
 *   spaceOpens: Record<string, DayCount>,
 *   singleDownloads: Record<string, FolderDownloads>,
 *   counts: Record<string, number>,
 *   dayCounts: Record<string, DayCount>,
 *   places: Record<string, TipPlace>,
 *   addGoes: Record<string, AddGoes>,
 *   folderUnshares: Record<string, number>,
 *   sharedSpaces: string[],
 *   downloadSpaces: string[],
 *   looseDownloads: Record<string, number>,
 *   approvals: { count: number, last: number },
 *   invite: InviteMade | null,
 *   soleOwnerSince: Record<string, number>,
 *   notified: { day: number, count: number },
 * } & Record<TipFlag, boolean>} TipsState
 */

/** @returns {TipsState} */
export function freshState() {
  const flags = /** @type {Record<TipFlag, boolean>} */ (Object.fromEntries(TIP_FLAGS.map((flag) => [flag, false])))
  return {
    firstSeenAt: null,
    shown: {},
    dismissed: [],
    days: { count: 0, last: 0 },
    spaceOpens: {},
    singleDownloads: {},
    counts: {},
    dayCounts: {},
    places: {},
    addGoes: {},
    folderUnshares: {},
    sharedSpaces: [],
    downloadSpaces: [],
    looseDownloads: {},
    approvals: { count: 0, last: 0 },
    invite: null,
    soleOwnerSince: {},
    notified: { day: 0, count: 0 },
    ...flags,
  }
}

/** A short key for a name or a path, so the record never holds the text. @param {string} text */
export function keyOf(text) {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(36)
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

/** @param {string[]} list @param {string} item */
const withItem = (list, item) => (list.includes(item) ? list : [...list, item])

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

/** @param {TipsState} state @param {TipDayCount} name @param {number} now @returns {TipsState} */
export function noteDayOf(state, name, now) {
  const counted = countDay(state.dayCounts[name], dayStamp(now))
  return counted === state.dayCounts[name] ? state : { ...state, dayCounts: { ...state.dayCounts, [name]: counted } }
}

/** @param {TipsState} state @param {TipCount} name @returns {TipsState} */
export function noteCount(state, name) {
  return { ...state, counts: { ...state.counts, [name]: (state.counts[name] ?? 0) + 1 } }
}

/** @param {TipsState} state @param {TipPlaceName} name @param {TipPlace} place @returns {TipsState} */
export function notePlace(state, name, place) {
  const kept = state.places[name]
  if (kept && kept.spaceId === place.spaceId && kept.shareId === place.shareId) return state
  return { ...state, places: { ...state.places, [name]: place } }
}

/** @param {TipsState} state @param {TipFlag} flag @returns {TipsState} */
export function noteUsed(state, flag) {
  return state[flag] ? state : { ...state, [flag]: true }
}

/** @param {TipsState} state @param {{ spaceId: string, shareId: string, folder: string }} download @returns {TipsState} */
export function noteSingleDownload(state, { spaceId, shareId, folder }) {
  const key = `${spaceId}:${shareId}`
  const count = (state.singleDownloads[key]?.count ?? 0) + 1
  return { ...state, singleDownloads: { ...state.singleDownloads, [key]: { count, spaceId, folder } } }
}

/** @param {TipsState} state @param {string} spaceId @returns {TipsState} */
export function noteLooseDownload(state, spaceId) {
  return { ...state, looseDownloads: { ...state.looseDownloads, [spaceId]: (state.looseDownloads[spaceId] ?? 0) + 1 } }
}

/**
 * A transfer that finished. One this device received also marks the first download from another
 * member and the space it came from.
 * @param {TipsState} state
 * @param {{ bytes: number, activeMs: number, received?: boolean, spaceId?: string }} transfer
 * @returns {TipsState}
 */
export function noteTransfer(state, { bytes, activeMs, received = false, spaceId }) {
  let next = state
  if (bytes >= LARGE_FILE_BYTES) next = noteUsed(next, 'largeReceived')
  if (activeMs >= LONG_TRANSFER_MS) next = noteUsed(next, 'longTransfer')
  if (!received) return next
  next = noteUsed(next, 'received')
  return spaceId && !next.downloadSpaces.includes(spaceId) ? { ...next, downloadSpaces: [...next.downloadSpaces, spaceId] } : next
}

/** @param {Record<string, AddGoes>} goes @param {number} now */
function recentGoes(goes, now) {
  return Object.fromEntries(Object.entries(goes).filter(([, go]) => now - go.last < ADD_KEPT_MS))
}

/** A loose file added from a folder on disk, named by its key. @param {TipsState} state @param {{ spaceId: string, dirKey: string }} added @param {number} now @returns {TipsState} */
export function noteFileAdded(state, { spaceId, dirKey }, now) {
  const kept = state.addGoes[dirKey]
  const count = !kept ? 1 : now - kept.last > ADD_GO_GAP_MS ? kept.count + 1 : kept.count
  const addGoes = { ...recentGoes(state.addGoes, now), [dirKey]: { count, last: now, spaceId } }
  return { ...state, addGoes, sharedSpaces: withItem(state.sharedSpaces, spaceId) }
}

/** @param {TipsState} state @param {{ spaceId: string, nameKey: string }} shared @param {number} now @returns {TipsState} */
export function noteFolderShared(state, { spaceId, nameKey }, now) {
  const next = { ...state, sharedSpaces: withItem(state.sharedSpaces, spaceId) }
  const unsharedAt = state.folderUnshares[nameKey]
  return unsharedAt != null && now - unsharedAt <= RESHARE_WITHIN_MS ? notePlace(next, 'reshared', { spaceId }) : next
}

/** @param {TipsState} state @param {string} nameKey @param {number} now @returns {TipsState} */
export function noteFolderUnshared(state, nameKey, now) {
  const recent = Object.entries(state.folderUnshares).filter(([, at]) => now - at <= RESHARE_WITHIN_MS)
  return { ...state, folderUnshares: { ...Object.fromEntries(recent), [nameKey]: now } }
}

/** @param {TipsState} state @param {string} spaceId @param {number} now @returns {TipsState} */
export function noteApproval(state, spaceId, now) {
  const apart = now - state.approvals.last > APPROVAL_GAP_MS
  const approvals = { count: state.approvals.count + (apart ? 1 : 0), last: now }
  return notePlace({ ...state, approvals }, 'approved', { spaceId })
}

/** @param {TipsState} state @param {{ spaceId: string, autoAdmit: boolean, members: number }} invite @param {number} now @returns {TipsState} */
export function noteInvite(state, { spaceId, autoAdmit, members }, now) {
  const next = { ...state, invite: { spaceId, at: now, members } }
  return autoAdmit ? noteUsed(next, 'autoAdmitUsed') : next
}

/** @param {TipsState} state @param {number} now @returns {TipsState} */
export function noteNotified(state, now) {
  const day = dayStamp(now)
  const count = state.notified.day === day ? state.notified.count + 1 : 1
  const next = { ...state, notified: { day, count } }
  return count >= NOTIFICATIONS_A_DAY ? noteUsed(next, 'manyNotifications') : next
}

/**
 * Since when each space has had the person as its only owner among enough members. A space that
 * stops qualifying starts over.
 * @param {TipsState} state
 * @param {string[]} soleOwned  the spaces that qualify now
 * @param {number} now
 * @returns {TipsState}
 */
export function noteSoleOwners(state, soleOwned, now) {
  const since = Object.fromEntries(soleOwned.map((spaceId) => [spaceId, state.soleOwnerSince[spaceId] ?? now]))
  const same = soleOwned.length === Object.keys(state.soleOwnerSince).length && soleOwned.every((id) => id in state.soleOwnerSince)
  return same ? state : { ...state, soleOwnerSince: since }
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
