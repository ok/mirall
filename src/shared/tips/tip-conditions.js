// When each tip applies: its context while the person's own use suggests the feature would help and
// they have not used it, null otherwise. Pure: the record and the live facts are passed in.
import { TIP } from '../contract/tips.js'
import { DAY_MS } from './tip-record.js'
/** @import { TipsState, TipPlace } from './tip-record.js' */

// What "several days", "many files", "often" and "a large space" mean.
export const SEVERAL_DAYS = 3
export const MANY_SINGLE_DOWNLOADS = 5
export const FAVORITES_MIN_SPACES = 3
export const OFTEN = 3
export const LARGE_SPACE_MEMBERS = 3
export const SOLE_OWNER_MS = 14 * DAY_MS
export const INVITE_UNANSWERED_MS = 3 * DAY_MS
export const ICONS_MIN_SPACES = 3
export const LARGE_STORAGE_BYTES = 5e9

/**
 * @typedef {{
 *   spaceId: string, name: string, favorite: boolean, since: number | null,
 *   members: number, soleOwner: boolean, defaultIcon: boolean, downloadFolder: string,
 * }} TipSpace
 * @typedef {{
 *   backupPromptDue: boolean, spaces: TipSpace[], mirrors: number, limited: boolean,
 *   ownedFolders: number, hasPicture: boolean, storageBytes: number | null,
 *   openAtLogin: boolean | null, deliveredAlerts: boolean | null,
 * }} TipFacts
 * @typedef {{ spaceId?: string, spaceName?: string, folder?: string, shareId?: string }} TipContext
 * @typedef {(state: TipsState, facts: TipFacts, now: number) => TipContext | null} TipCondition
 */

/** @param {TipFacts} facts @param {string | undefined} spaceId @param {string} [shareId] @returns {TipContext | null} */
function inSpace(facts, spaceId, shareId) {
  const space = spaceId ? facts.spaces.find((s) => s.spaceId === spaceId) : undefined
  if (!space) return null
  return shareId ? { spaceId: space.spaceId, spaceName: space.name, shareId } : { spaceId: space.spaceId, spaceName: space.name }
}

/** @param {TipFacts} facts @param {TipPlace | undefined} place */
const atPlace = (facts, place) => inSpace(facts, place?.spaceId, place?.shareId)

/** @param {boolean} holds @returns {TipContext | null} */
const when = (holds) => (holds ? {} : null)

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

/** @param {TipsState} state @param {TipFacts} facts @param {number} now @returns {TipContext | null} */
function secondOwnerContext(state, facts, now) {
  const since = Object.entries(state.soleOwnerSince).find(([, at]) => now - at >= SOLE_OWNER_MS)
  return since ? inSpace(facts, since[0]) : null
}

/** @param {TipsState} state @param {TipFacts} facts @returns {TipContext | null} */
function shareFolderContext(state, facts) {
  if (facts.ownedFolders > 0) return null
  const go = Object.values(state.addGoes).find((g) => g.count >= OFTEN && inSpace(facts, g.spaceId))
  return go ? inSpace(facts, go.spaceId) : null
}

/** @param {TipsState} state @param {TipFacts} facts @returns {TipContext | null} */
function recipientsContext(state, facts) {
  if ((state.counts.recipientsOpened ?? 0) > 0) return null
  const space = facts.spaces.find((s) => s.members >= LARGE_SPACE_MEMBERS && state.sharedSpaces.includes(s.spaceId))
  return space ? inSpace(facts, space.spaceId) : null
}

/** @param {TipsState} state @param {TipFacts} facts @returns {TipContext | null} */
function selectManyContext(state, facts) {
  if (state.manyDownloaded) return null
  const spaceId = Object.keys(state.looseDownloads).find((id) => state.looseDownloads[id] >= MANY_SINGLE_DOWNLOADS && inSpace(facts, id))
  return spaceId ? inSpace(facts, spaceId) : null
}

/** @param {TipsState} state @param {TipFacts} facts @returns {TipContext | null} */
function downloadFolderContext(state, facts) {
  if (state.downloadFolderSet || (state.counts.reveals ?? 0) < OFTEN) return null
  const downloaded = facts.spaces.filter((s) => state.downloadSpaces.includes(s.spaceId) && s.downloadFolder)
  const shared = downloaded.find((s) => downloaded.some((o) => o !== s && o.downloadFolder === s.downloadFolder))
  return shared ? inSpace(facts, shared.spaceId) : null
}

/** @param {TipsState} state @param {TipFacts} facts @returns {TipContext | null} */
function autoApproveContext(state, facts) {
  return state.approvals.count >= OFTEN && !state.autoAdmitUsed ? atPlace(facts, state.places.approved) : null
}

/** @param {TipsState} state @param {TipFacts} facts @param {number} now @returns {TipContext | null} */
function webLinkContext(state, facts, now) {
  const { invite } = state
  if (!invite || state.webLinkUsed || now - invite.at < INVITE_UNANSWERED_MS) return null
  const invitedTo = facts.spaces.find((s) => s.spaceId === invite.spaceId)
  return invitedTo && invitedTo.members <= invite.members ? inSpace(facts, invitedTo.spaceId) : null
}

/** @param {TipsState} state @param {TipFacts} facts @returns {TipContext | null} */
function spaceIconContext(state, facts) {
  if (facts.spaces.length < ICONS_MIN_SPACES || !facts.spaces.every((s) => s.defaultIcon)) return null
  const mostOpened = [...facts.spaces].sort((a, b) => (state.spaceOpens[b.spaceId]?.count ?? 0) - (state.spaceOpens[a.spaceId]?.count ?? 0))[0]
  return inSpace(facts, mostOpened.spaceId)
}

/** @param {TipsState} state @param {TipFacts} facts @returns {TipContext | null} */
function filterContext(state, facts) {
  return (state.dayCounts.largeFolder?.count ?? 0) >= SEVERAL_DAYS && !state.folderFiltered ? atPlace(facts, state.places.largeFolder) : null
}

/** @type {Record<string, TipCondition>} */
export const CONDITIONS = {
  [TIP.STAY_ONLINE]: (state, facts) => when(state.waitedOn && facts.openAtLogin === false),
  [TIP.DEVICE_TO_DEVICE]: (state) => when(state.received),
  [TIP.UNSHARE_KEEPS]: (state) => when(state.unshared),
  [TIP.MIRROR_EDITS]: (state, facts) => atPlace(facts, state.places.mirrorEdit),
  [TIP.SECOND_OWNER]: secondOwnerContext,
  [TIP.SHARE_FOLDER]: shareFolderContext,
  [TIP.DRAG_TO_SHARE]: (state, facts) => ((state.counts.sharePicked ?? 0) >= OFTEN && !state.shareDropped ? atPlace(facts, state.places.sharePicked) : null),
  [TIP.MOVE_FOLDER]: (state, facts) => (state.relocated ? null : atPlace(facts, state.places.reshared)),
  [TIP.RECIPIENTS]: recipientsContext,
  [TIP.DELIVERED_ALERT]: (state, facts) => when((state.counts.recipientsOpened ?? 0) >= OFTEN && facts.deliveredAlerts === false),
  [TIP.MIRROR]: mirrorContext,
  [TIP.SELECT_MANY]: selectManyContext,
  [TIP.DOWNLOAD_FOLDER]: downloadFolderContext,
  [TIP.TRANSFERS]: (state) => when(state.concurrent && !state.transfersOpened),
  [TIP.DOWNLOADS_RESUME]: (state) => when(state.cancelledWaiting),
  [TIP.CHECK_FILE]: (state) => when(state.largeReceived && !state.fileChecked),
  [TIP.TRANSFER_DETAILS]: (state) => when(state.largeReceived && !state.detailsOpened),
  [TIP.AUTO_APPROVE]: autoApproveContext,
  [TIP.WEB_LINK]: webLinkContext,
  [TIP.SPACE_ICON]: spaceIconContext,
  [TIP.PROFILE_PICTURE]: (_state, facts) => when(!facts.hasPicture && facts.spaces.some((s) => s.members >= LARGE_SPACE_MEMBERS)),
  [TIP.FAVORITES]: favoritesContext,
  [TIP.PALETTE]: (state) => when(!state.paletteOpened && state.days.count >= SEVERAL_DAYS),
  [TIP.SHORTCUTS]: (state) => when((state.dayCounts.palette?.count ?? 0) >= SEVERAL_DAYS && !state.shortcutsOpened),
  [TIP.FILTER]: filterContext,
  [TIP.ACTIVITY_SEARCH]: (state) => when((state.dayCounts.activity?.count ?? 0) >= SEVERAL_DAYS && !state.activitySearched),
  [TIP.LIMITS]: (state, facts) => when(state.longTransfer && !state.limitSet && !facts.limited),
  [TIP.NOTIFICATIONS]: (state) => when(state.manyNotifications && !state.notificationSettingsOpened),
  [TIP.STORAGE]: (state, facts) => when((facts.storageBytes ?? 0) >= LARGE_STORAGE_BYTES && !state.storageSettingsOpened),
}
