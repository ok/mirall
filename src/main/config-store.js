// The host's persistent config: one config.json in the Electron userData dir, holding the
// preferences main and the renderer act on. Main is the only writer — the renderer reads a
// snapshot synchronously at boot and sends patches over IPC. Writes are debounced and atomic
// (temp file + fsync + rename), so a crash never leaves a truncated config behind. The settings
// the data layer acts on live in the worker's own settings.json beside this file.
const fs = require('fs')
const path = require('path')
const { SETTINGS_FILE, MOVED_GROUPS } = require('../shared/contract/settings-file.js')
const { THEME_FAMILIES, DEFAULT_THEME_FAMILY, effectiveFamily, onlyVersion } = require('../shared/contract/themes.js')

const CONFIG_FILENAME = 'config.json'
const CONFIG_VERSION = 1
const PERSIST_DEBOUNCE_MS = 250

// Older releases wrote each setting to its own file (these five main-process files plus the
// worker's cache-budget file). The first load folds them into config.json once and deletes them.
// The download folder lands in the `downloads` group the worker imports from here on its first
// boot; the cache budget has no reader left and is only cleaned up.
const LEGACY_MAIN_FILES = ['zoom.json', 'window-bounds.json', 'theme.json', 'app-prefs.json', 'download-settings.json']
const LEGACY_CACHE_FILE = 'ondemand-cache.json'

function defaults() {
  return {
    version: CONFIG_VERSION,
    window: { bounds: null, zoom: 1 },
    // `theme` is the mode (light, dark or system); `family` is the theme family it picks a version of.
    appearance: { theme: 'system', family: DEFAULT_THEME_FAMILY, locale: null },
    general: { minimizeToTray: true, openAtLogin: false, firstHideNoticeShown: false, appMenuAutoHide: false, showTips: true },
    // A group of its own: see update-mode.js.
    updates: { mode: 'automatic' },
    notifications: null,
    ui: { lastSeenVersion: null, feedbackEmail: '' },
  }
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

// Overlay stored values onto the default tree so a config written by an older
// version self-heals: keys it never knew about appear with their defaults while
// the values it did set are preserved.
function mergeDefaults(base, override) {
  const out = { ...base }
  for (const key of Object.keys(override)) {
    const next = override[key]
    out[key] = isPlainObject(next) && isPlainObject(out[key]) ? mergeDefaults(out[key], next) : next
  }
  return out
}

function readJson(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

class ConfigStore {
  constructor(dataDir, opts = {}) {
    this._dataDir = dataDir
    this._storageDir = opts.storageDir || path.join(dataDir, 'app-storage')
    this._file = path.join(dataDir, CONFIG_FILENAME)
    this._data = defaults()
    this._dirty = false
    this._timer = null
  }

  load() {
    const stored = readJson(this._file)
    if (stored) {
      this._data = this._migrate(mergeDefaults(defaults(), stored))
      return this
    }
    this._data = this._importLegacy()
    // Persist durably before touching the per-setting files, so a crash
    // mid-migration can never leave both the unified file and the originals gone.
    this._writeSync()
    this._deleteLegacy()
    return this
  }

  // The groups the worker now owns stay in this file, unread, until the worker has written its own
  // settings.json beside it; then they are dropped. Scheduled rather than written here, and only
  // when there is something to drop: load() does not otherwise persist, and rewriting the file on
  // every boot to change nothing is worse than a dead group one more launch.
  _migrate(data) {
    data.version = CONFIG_VERSION
    if (!fs.existsSync(path.join(this._dataDir, SETTINGS_FILE))) return data
    for (const group of MOVED_GROUPS) {
      if (!(group in data)) continue
      delete data[group]
      this._schedule()
    }
    if ('storage' in data) {
      delete data.storage
      this._schedule()
    }
    return data
  }

  _importLegacy() {
    const data = defaults()
    const zoom = readJson(path.join(this._dataDir, 'zoom.json'))
    if (zoom && typeof zoom.factor === 'number') data.window.zoom = zoom.factor
    const bounds = readJson(path.join(this._dataDir, 'window-bounds.json'))
    if (bounds && typeof bounds.x === 'number' && typeof bounds.y === 'number' &&
        typeof bounds.width === 'number' && typeof bounds.height === 'number') {
      data.window.bounds = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
    }
    const theme = readJson(path.join(this._dataDir, 'theme.json'))
    if (theme && (theme.mode === 'light' || theme.mode === 'dark' || theme.mode === 'system')) {
      data.appearance.theme = theme.mode
    }
    const prefs = readJson(path.join(this._dataDir, 'app-prefs.json'))
    if (prefs) {
      for (const key of Object.keys(data.general)) {
        if (typeof prefs[key] === 'boolean') data.general[key] = prefs[key]
      }
    }
    const dl = readJson(path.join(this._dataDir, 'download-settings.json'))
    if (dl && typeof dl.folder === 'string' && dl.folder.length > 0) data.downloads = { folder: dl.folder }
    return data
  }

  _deleteLegacy() {
    for (const name of LEGACY_MAIN_FILES) {
      try { fs.rmSync(path.join(this._dataDir, name), { force: true }) } catch {}
    }
    try { fs.rmSync(path.join(this._storageDir, LEGACY_CACHE_FILE), { force: true }) } catch {}
  }

  get(keyPath) {
    let cur = this._data
    for (const part of keyPath.split('.')) {
      if (!isPlainObject(cur)) return undefined
      cur = cur[part]
    }
    return cur
  }

  set(keyPath, value) {
    const parts = keyPath.split('.')
    let cur = this._data
    for (let i = 0; i < parts.length - 1; i++) {
      if (!isPlainObject(cur[parts[i]])) cur[parts[i]] = {}
      cur = cur[parts[i]]
    }
    cur[parts[parts.length - 1]] = value
    this._schedule()
  }

  // The family is the one in effect today, not the stored choice: a season that ended reads as the
  // default family. `only` is the one version a family comes in, for the first paint, which runs
  // before the renderer can ask.
  rendererSnapshot() {
    const d = this._data
    const family = effectiveFamily(d.appearance.family, new Date())
    return {
      appearance: { theme: d.appearance.theme, family: family.id, only: onlyVersion(family), locale: d.appearance.locale },
      notifications: d.notifications,
      ui: { lastSeenVersion: d.ui.lastSeenVersion, feedbackEmail: d.ui.feedbackEmail },
    }
  }

  setRenderer(patch) {
    if (!isPlainObject(patch)) return
    if (isPlainObject(patch.appearance)) {
      const { theme, family, locale } = patch.appearance
      if (theme === 'light' || theme === 'dark' || theme === 'system') this._data.appearance.theme = theme
      if (THEME_FAMILIES.some((f) => f.id === family)) this._data.appearance.family = family
      if (typeof locale === 'string') this._data.appearance.locale = locale
    }
    if (patch.notifications === null || isPlainObject(patch.notifications)) {
      this._data.notifications = patch.notifications
    }
    if (isPlainObject(patch.ui)) {
      const { lastSeenVersion, feedbackEmail } = patch.ui
      if (typeof lastSeenVersion === 'string') this._data.ui.lastSeenVersion = lastSeenVersion
      if (typeof feedbackEmail === 'string') this._data.ui.feedbackEmail = feedbackEmail
    }
    this._schedule()
  }

  _schedule() {
    this._dirty = true
    if (this._timer) return
    this._timer = setTimeout(() => { this._timer = null; this.flush() }, PERSIST_DEBOUNCE_MS)
    this._timer.unref?.()
  }

  flush() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null }
    if (!this._dirty) return
    this._dirty = false
    this._writeSync()
  }

  // Atomic: write a sibling temp file, fsync it, then rename over the target so
  // a crash can never truncate config.json — a reader sees either the old whole
  // file or the new whole file.
  _writeSync() {
    const tmp = this._file + '.tmp'
    try {
      fs.mkdirSync(this._dataDir, { recursive: true })
      const fd = fs.openSync(tmp, 'w', 0o600)
      try {
        fs.writeSync(fd, JSON.stringify(this._data, null, 2))
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      fs.renameSync(tmp, this._file)
    } catch (err) {
      console.error('config write failed:', err && err.message ? err.message : err)
    }
  }
}

// test seam: CONFIG_VERSION is exported for tests only.
module.exports = { ConfigStore, CONFIG_VERSION }
