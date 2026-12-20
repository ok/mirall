'use strict'

// The backup's main-process side: the folder picker, and putting back the host's groups of the
// settings a restored backup carried. The
// worker puts back its own groups (downloads, network) when it stages the restore, and leaves the
// host's in a file beside the data: a window that made the restore applies them from the answer, and
// a start of the app applies what a restore made without it left behind.
const fs = require('fs')
const path = require('path')
const { RESTORED_APP_SETTINGS_FILE, restoredAppGroups } = require('../shared/contract/backup-settings.js')

function applyRestoredSettings(json, { store }) {
  const { appearance, notifications } = restoredAppGroups(json)
  store.setRenderer({ appearance, notifications })
}

const leftFile = (dataDir) => path.join(dataDir, RESTORED_APP_SETTINGS_FILE)

// The groups are on disk in config.json before the file goes, so a crash between the two leaves the
// file for the next start instead of losing them. A file that is not a settings object is removed
// unapplied; one that cannot be read stays.
function adoptLeftSettings({ store, dataDir }) {
  let json
  try {
    json = fs.readFileSync(leftFile(dataDir), 'utf-8')
  } catch {
    return false
  }
  applyRestoredSettings(json, { store })
  store.flush()
  fs.rmSync(leftFile(dataDir), { force: true })
  return true
}

// The window applied the same groups from the restore's answer. A file that stays would be applied
// again at the next start, over whatever was chosen since.
function dropLeftSettings(dataDir) {
  try {
    fs.rmSync(leftFile(dataDir), { force: true })
  } catch (err) {
    console.warn('[backup] could not remove the restored settings file:', err && err.message ? err.message : err)
  }
}

function registerBackupIpc({ ipcMain, config, pickDirectory, dataDir }) {
  ipcMain.handle('backup:browse', async (evt, defaultPath) => await pickDirectory(evt, defaultPath) ?? null)

  ipcMain.handle('backup:apply-settings', (_evt, json) => {
    if (typeof json !== 'string') throw new Error('Settings must be a string')
    applyRestoredSettings(json, { store: config() })
    config().flush()
    dropLeftSettings(dataDir())
    return config().rendererSnapshot()
  })
}

module.exports = { applyRestoredSettings, adoptLeftSettings, registerBackupIpc }
