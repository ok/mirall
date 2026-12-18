// The config.json groups a backup carries and a restore puts back: the preferences that follow the
// user to a new device. Device choices (login item, tray, cache size), window placement, view state,
// the relay (its seed is bound to the device) and the backup's own bookkeeping stay behind.
export const BACKUP_SETTING_GROUPS = Object.freeze(['appearance', 'downloads', 'network', 'notifications'])

// Of those, the groups that are the app's own, kept in its config.json; the rest are the back end's.
const APP_SETTING_GROUPS = Object.freeze(['appearance', 'notifications'])

// Beside the data: the app's groups of a restored backup, left there by the back end for the app,
// which applies and removes the file. A restore made with no app running loses nothing this way.
export const RESTORED_APP_SETTINGS_FILE = 'restored-app-settings.json'

/** @param {object | null} value */
const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

// The app's groups in the settings json a backup carried; empty when it carried none or cannot be read.
/** @param {string | null} json @returns {Record<string, object>} */
export function restoredAppGroups(json) {
  let parsed
  try {
    parsed = JSON.parse(json ?? 'null')
  } catch {
    return {}
  }
  if (!isPlainObject(parsed)) return {}
  return Object.fromEntries(APP_SETTING_GROUPS.filter((group) => isPlainObject(parsed[group])).map((group) => [group, parsed[group]]))
}
