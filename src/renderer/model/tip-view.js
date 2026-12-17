// What each feature tip says and the one action that leads to its feature. The worker decides which
// tip is due; this only words it. A tip the table does not know reads as no tip, so a worker newer
// than this window never produces an empty card.
import { TIP } from '../../shared/contract/tips.js'
/** @import { TipStatus } from '../../shared/contract/responses.js' */

export const TIP_ACTIONS = /** @type {const} */ ({
  NONE: 'none',
  FAVORITE: 'favorite',
  PALETTE: 'palette',
  SHORTCUTS: 'shortcuts',
  OPEN_SPACE: 'open-space',
  OPEN_FOLDER: 'open-folder',
  SHARE_FOLDER: 'share-folder',
  INVITE: 'invite',
  EDIT_SPACE: 'edit-space',
  ACTIVITY_LOG: 'activity-log',
  TRANSFERS: 'transfers',
  PROFILE: 'profile',
  DOCS: 'docs',
  GENERAL_SETTINGS: 'general-settings',
  NETWORK_SETTINGS: 'network-settings',
  NOTIFICATION_SETTINGS: 'notification-settings',
  STORAGE_SETTINGS: 'storage-settings',
})

/** @typedef {(typeof TIP_ACTIONS)[keyof typeof TIP_ACTIONS]} TipActionKind */
/** @typedef {{ titleKey: string, bodyKey: string, actionKey: string | null, action: TipActionKind }} TipWording */

/** @param {string} name @param {TipActionKind} action @param {string | null} actionKey @returns {TipWording} */
const words = (name, action, actionKey) => ({ titleKey: `tips.${name}Title`, bodyKey: `tips.${name}Body`, actionKey, action })

/** @type {Record<string, TipWording>} */
const WORDING = {
  [TIP.STAY_ONLINE]: words('stayOnline', TIP_ACTIONS.GENERAL_SETTINGS, 'shortcuts.openGeneralSettings'),
  [TIP.DEVICE_TO_DEVICE]: words('deviceToDevice', TIP_ACTIONS.DOCS, 'shortcuts.openDocs'),
  [TIP.UNSHARE_KEEPS]: words('unshareKeeps', TIP_ACTIONS.NONE, null),
  [TIP.MIRROR_EDITS]: words('mirrorEdits', TIP_ACTIONS.OPEN_FOLDER, 'tips.openFolder'),
  [TIP.SECOND_OWNER]: words('secondOwner', TIP_ACTIONS.OPEN_SPACE, 'tips.openSpace'),
  [TIP.SHARE_FOLDER]: words('shareFolder', TIP_ACTIONS.SHARE_FOLDER, 'tips.shareFolder'),
  [TIP.DRAG_TO_SHARE]: words('dragToShare', TIP_ACTIONS.OPEN_SPACE, 'tips.openSpace'),
  [TIP.MOVE_FOLDER]: words('moveFolder', TIP_ACTIONS.OPEN_SPACE, 'tips.openSpace'),
  [TIP.RECIPIENTS]: words('recipients', TIP_ACTIONS.OPEN_SPACE, 'tips.openSpace'),
  [TIP.DELIVERED_ALERT]: words('deliveredAlert', TIP_ACTIONS.NOTIFICATION_SETTINGS, 'shortcuts.openNotificationSettings'),
  [TIP.MIRROR]: words('mirror', TIP_ACTIONS.OPEN_SPACE, 'tips.openSpace'),
  [TIP.SELECT_MANY]: words('selectMany', TIP_ACTIONS.OPEN_SPACE, 'tips.openSpace'),
  [TIP.DOWNLOAD_FOLDER]: words('downloadFolder', TIP_ACTIONS.OPEN_SPACE, 'tips.openSpace'),
  [TIP.TRANSFERS]: words('transfers', TIP_ACTIONS.TRANSFERS, 'shortcuts.openTransfers'),
  [TIP.DOWNLOADS_RESUME]: words('downloadsResume', TIP_ACTIONS.NONE, null),
  [TIP.CHECK_FILE]: words('checkFile', TIP_ACTIONS.ACTIVITY_LOG, 'shortcuts.openActivityLog'),
  [TIP.TRANSFER_DETAILS]: words('transferDetails', TIP_ACTIONS.ACTIVITY_LOG, 'shortcuts.openActivityLog'),
  [TIP.AUTO_APPROVE]: words('autoApprove', TIP_ACTIONS.INVITE, 'space.invite'),
  [TIP.WEB_LINK]: words('webLink', TIP_ACTIONS.INVITE, 'space.invite'),
  [TIP.SPACE_ICON]: words('spaceIcon', TIP_ACTIONS.EDIT_SPACE, 'space.edit'),
  [TIP.PROFILE_PICTURE]: words('profilePicture', TIP_ACTIONS.PROFILE, 'shortcuts.openProfile'),
  [TIP.FAVORITES]: words('favorites', TIP_ACTIONS.FAVORITE, 'space.addFavorite'),
  [TIP.PALETTE]: words('palette', TIP_ACTIONS.PALETTE, 'shortcuts.openPalette'),
  [TIP.SHORTCUTS]: words('shortcuts', TIP_ACTIONS.SHORTCUTS, 'shortcuts.showShortcuts'),
  [TIP.FILTER]: words('filter', TIP_ACTIONS.OPEN_FOLDER, 'tips.openFolder'),
  [TIP.ACTIVITY_SEARCH]: words('activitySearch', TIP_ACTIONS.ACTIVITY_LOG, 'shortcuts.openActivityLog'),
  [TIP.LIMITS]: words('limits', TIP_ACTIONS.NETWORK_SETTINGS, 'shortcuts.openNetworkSettings'),
  [TIP.NOTIFICATIONS]: words('notifications', TIP_ACTIONS.NOTIFICATION_SETTINGS, 'shortcuts.openNotificationSettings'),
  [TIP.STORAGE]: words('storage', TIP_ACTIONS.STORAGE_SETTINGS, 'shortcuts.openStorageSettings'),
}

/** @type {ReadonlySet<TipActionKind>} */
const NEEDS_SPACE = new Set([TIP_ACTIONS.FAVORITE, TIP_ACTIONS.OPEN_SPACE, TIP_ACTIONS.SHARE_FOLDER, TIP_ACTIONS.INVITE, TIP_ACTIONS.EDIT_SPACE, TIP_ACTIONS.OPEN_FOLDER])

/**
 * @typedef {TipWording & {
 *   id: NonNullable<TipStatus['tip']>, spaceId: string | null, shareId: string | null, params: { space: string, folder: string },
 * }} TipView
 */

/**
 * The tip to render, or null: none is due, tips are switched off, or the preference has not loaded.
 * @param {TipStatus | undefined} status
 * @param {boolean | undefined} showTips
 * @returns {TipView | null}
 */
export function tipView(status, showTips) {
  if (showTips !== true || !status?.tip) return null
  const wording = WORDING[status.tip]
  if (!wording) return null
  const { spaceId = null, spaceName = '', folder = '', shareId = null } = status.context
  // A tip about a space or a folder is nothing without the place to act on.
  if (NEEDS_SPACE.has(wording.action) && !spaceId) return null
  if (wording.action === TIP_ACTIONS.OPEN_FOLDER && !shareId) return null
  return { ...wording, id: status.tip, spaceId, shareId, params: { space: spaceName, folder } }
}
