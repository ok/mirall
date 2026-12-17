// The feature tips' vocabulary: which tips exist and what a client can answer one with. The order of
// TIP_ORDER is the order tips are offered in: how Mirall differs from cloud storage first, then
// sharing, downloads, people, getting around and comfort.
export const TIP = Object.freeze({
  STAY_ONLINE: 'stay-online',
  DEVICE_TO_DEVICE: 'device-to-device',
  UNSHARE_KEEPS: 'unshare-keeps',
  MIRROR_EDITS: 'mirror-edits',
  SECOND_OWNER: 'second-owner',
  SHARE_FOLDER: 'share-folder',
  DRAG_TO_SHARE: 'drag-to-share',
  MOVE_FOLDER: 'move-folder',
  RECIPIENTS: 'recipients',
  DELIVERED_ALERT: 'delivered-alert',
  MIRROR: 'mirror',
  SELECT_MANY: 'select-many',
  DOWNLOAD_FOLDER: 'download-folder',
  TRANSFERS: 'transfers',
  DOWNLOADS_RESUME: 'downloads-resume',
  CHECK_FILE: 'check-file',
  TRANSFER_DETAILS: 'transfer-details',
  AUTO_APPROVE: 'auto-approve',
  WEB_LINK: 'web-link',
  SPACE_ICON: 'space-icon',
  PROFILE_PICTURE: 'profile-picture',
  FAVORITES: 'favorites',
  PALETTE: 'palette',
  SHORTCUTS: 'shortcuts',
  FILTER: 'filter',
  ACTIVITY_SEARCH: 'activity-search',
  LIMITS: 'limits',
  NOTIFICATIONS: 'notifications',
  STORAGE: 'storage',
})

export const TIP_ORDER = Object.freeze(/** @type {const} */ ([
  TIP.STAY_ONLINE, TIP.DEVICE_TO_DEVICE, TIP.UNSHARE_KEEPS, TIP.MIRROR_EDITS, TIP.SECOND_OWNER,
  TIP.SHARE_FOLDER, TIP.DRAG_TO_SHARE, TIP.MOVE_FOLDER, TIP.RECIPIENTS, TIP.DELIVERED_ALERT,
  TIP.MIRROR, TIP.SELECT_MANY, TIP.DOWNLOAD_FOLDER, TIP.TRANSFERS, TIP.DOWNLOADS_RESUME, TIP.CHECK_FILE, TIP.TRANSFER_DETAILS,
  TIP.AUTO_APPROVE, TIP.WEB_LINK, TIP.SPACE_ICON, TIP.PROFILE_PICTURE,
  TIP.FAVORITES, TIP.PALETTE, TIP.SHORTCUTS, TIP.FILTER, TIP.ACTIVITY_SEARCH,
  TIP.LIMITS, TIP.NOTIFICATIONS, TIP.STORAGE,
]))
/** @typedef {(typeof TIP_ORDER)[number]} TipId */

export const TIP_ACTION = Object.freeze({ SHOWN: 'shown', DISMISS: 'dismiss' })

// What only a window sees the person do, told to the tips record with `tips:noted`.
export const TIP_NOTE = Object.freeze({
  SHARE_DROPPED: 'share-dropped',
  SHARE_PICKED: 'share-picked',
  RECIPIENTS_OPENED: 'recipients-opened',
  DETAILS_OPENED: 'details-opened',
  TRANSFERS_OPENED: 'transfers-opened',
  SHORTCUTS_OPENED: 'shortcuts-opened',
  LARGE_FOLDER_OPENED: 'large-folder-opened',
  FOLDER_FILTERED: 'folder-filtered',
  ACTIVITY_OPENED: 'activity-opened',
  ACTIVITY_SEARCHED: 'activity-searched',
  NOTIFICATION_SETTINGS_OPENED: 'notification-settings-opened',
  STORAGE_SETTINGS_OPENED: 'storage-settings-opened',
  NOTIFIED: 'notified',
  WEB_LINK_MADE: 'web-link-made',
})
export const TIP_NOTES = Object.freeze(Object.values(TIP_NOTE))
/** @typedef {(typeof TIP_NOTES)[number]} TipNote */

// A folder this large is where filtering pays; the window notes opening one.
export const LARGE_FOLDER_FILES = 200
