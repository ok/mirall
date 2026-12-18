import test from 'brittle'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { applyRestoredSettings, adoptLeftSettings, registerBackupIpc } from '../../src/main/backup-settings.js'
import { RESTORED_APP_SETTINGS_FILE, restoredAppGroups } from '../../src/shared/contract/backup-settings.js'
import { ConfigStore } from '../../src/main/config-store.js'

function freshStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirall-backup-settings-'))
  const store = new ConfigStore(dir).load()
  t.teardown(() => {
    store.flush()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return store
}

test('a restore puts back appearance and notifications, and leaves device choices alone', (t) => {
  const store = freshStore(t)
  const json = JSON.stringify({
    appearance: { theme: 'dark', locale: 'de' },
    notifications: { enabled: false },
    general: { openAtLogin: true, minimizeToTray: false },
    window: { zoom: 2 },
  })
  applyRestoredSettings(json, { store })
  t.is(store.get('appearance.theme'), 'dark')
  t.is(store.get('appearance.locale'), 'de')
  t.alike(store.get('notifications'), { enabled: false })
  t.is(store.get('general.openAtLogin'), false)
  t.is(store.get('general.minimizeToTray'), true)
  t.is(store.get('window.zoom'), 1)
})

test('the worker\'s groups are not written into config.json', (t) => {
  const store = freshStore(t)
  const json = JSON.stringify({ network: { downloadKBps: 500 }, downloads: { folder: '/elsewhere' }, backup: { folder: '/b' } })
  applyRestoredSettings(json, { store })
  t.is(store.get('network'), undefined)
  t.is(store.get('downloads'), undefined)
  t.is(store.get('backup'), undefined)
})

test('an unknown theme is refused by the store', (t) => {
  const store = freshStore(t)
  applyRestoredSettings(JSON.stringify({ appearance: { theme: 'neon' } }), { store })
  t.is(store.get('appearance.theme'), 'system')
})

test('anything that is not a settings object changes nothing', (t) => {
  for (const json of ['not json', '[1,2]', 'null', JSON.stringify({ appearance: 'dark', network: [1] })]) {
    const store = freshStore(t)
    applyRestoredSettings(json, { store })
    t.is(store.get('appearance.theme'), 'system', json)
  }
})

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirall-backup-folder-'))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

// The two handlers, registered as main registers them, with the picker answering `picked`.
function backupIpc(dataDir, picked = null) {
  const handlers = new Map()
  const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn) }
  registerBackupIpc({ ipcMain, config: () => null, pickDirectory: async () => picked, dataDir: () => dataDir })
  return {
    browse: () => handlers.get('backup:browse')({}, undefined),
    inspect: (folder) => handlers.get('backup:inspect')({}, folder),
  }
}

test('a typed backup folder gets the checks a picked one does', async (t) => {
  const dataDir = tmpDir(t)
  const empty = tmpDir(t)
  const cluttered = tmpDir(t)
  fs.writeFileSync(path.join(cluttered, 'notes.txt'), 'x')
  const ipc = backupIpc(dataDir, empty)
  t.alike(await ipc.inspect(empty), { folder: empty, sameDisk: true, otherFiles: false })
  t.alike(await ipc.inspect(empty), await ipc.browse(), 'typed and picked describe one folder alike')
  t.is((await ipc.inspect(cluttered)).otherFiles, true)
})

test('a typed path that is not an existing folder is no backup folder', async (t) => {
  const dir = tmpDir(t)
  const file = path.join(dir, 'file.txt')
  fs.writeFileSync(file, 'x')
  const ipc = backupIpc(dir)
  for (const typed of [path.join(dir, 'missing'), file, 'relative/folder', '', 42, undefined]) {
    t.is(await ipc.inspect(typed), null, String(typed))
  }
})

const leftFile = (dir) => path.join(dir, RESTORED_APP_SETTINGS_FILE)

function storeIn(t, dir) {
  const store = new ConfigStore(dir).load()
  t.teardown(() => store.flush())
  return store
}

test('only the app\'s groups of a backup\'s settings are the app\'s to apply', (t) => {
  const json = JSON.stringify({ version: 2, appearance: { theme: 'dark' }, notifications: { enabled: false }, network: { downloadKBps: 5 }, downloads: { folder: '/d' } })
  t.alike(restoredAppGroups(json), { appearance: { theme: 'dark' }, notifications: { enabled: false } })
  for (const none of [null, 'not json', '[1]', JSON.stringify({ network: { downloadKBps: 5 } }), JSON.stringify({ appearance: 'dark' })]) {
    t.alike(restoredAppGroups(none), {}, String(none))
  }
})

test('settings a restore left without the app are applied at the next start, once', (t) => {
  const dir = tmpDir(t)
  fs.writeFileSync(leftFile(dir), JSON.stringify({ appearance: { theme: 'dark', locale: 'de' }, notifications: { enabled: false } }))
  const store = storeIn(t, dir)
  t.is(adoptLeftSettings({ store, dataDir: dir }), true)
  t.is(store.get('appearance.theme'), 'dark')
  t.alike(store.get('notifications'), { enabled: false })
  t.absent(fs.existsSync(leftFile(dir)), 'the file is gone')
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf-8'))
  t.is(onDisk.appearance.theme, 'dark', 'config.json holds them before the file goes')

  store.setRenderer({ appearance: { theme: 'light' } })
  t.is(adoptLeftSettings({ store, dataDir: dir }), false, 'nothing is left to apply')
  t.is(store.get('appearance.theme'), 'light', 'a later choice stands')
})

test('a left file that holds no settings is removed and changes nothing', (t) => {
  const dir = tmpDir(t)
  fs.writeFileSync(leftFile(dir), 'not json')
  const store = storeIn(t, dir)
  t.is(adoptLeftSettings({ store, dataDir: dir }), true)
  t.is(store.get('appearance.theme'), 'system')
  t.absent(fs.existsSync(leftFile(dir)))
})

test('a window that applies a restore\'s settings itself leaves none for the next start', async (t) => {
  const dir = tmpDir(t)
  const json = JSON.stringify({ appearance: { theme: 'dark' } })
  fs.writeFileSync(leftFile(dir), json)
  const store = storeIn(t, dir)
  const handlers = new Map()
  registerBackupIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, config: () => store, pickDirectory: async () => null, dataDir: () => dir })
  const snapshot = await handlers.get('backup:apply-settings')({}, json)
  t.is(snapshot.appearance.theme, 'dark')
  t.absent(fs.existsSync(leftFile(dir)), 'the back end\'s copy is removed')
  t.is(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf-8')).appearance.theme, 'dark')
})
