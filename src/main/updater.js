// The embedded pear-runtime and the OTA updater it carries.
//
// The runtime is constructed lazily: building it opens drives and joins a swarm, which a run that
// never spawns a worker has no reason to pay for. applyUpdate is wrapped rather than called
// directly — the update lands inside an asar window that has to be opened and closed around it,
// and the applied build needs its executable bit back on the platforms that lose it.
//
// The user's update mode decides how far a pass goes (update-mode.js): every pass is gated and every
// apply is checked.

const path = require('path')
const fs = require('fs')
const { app, ipcMain } = require('electron')
const PearRuntime = require('pear-runtime')
const Hyperswarm = require('hyperswarm')
const Corestore = require('corestore')
const debounceify = require('debounceify')
const { isMac, isWindows, isLinux } = require('which-runtime')
const { isDebug } = require('./debug-gate.js')
const { relaunchArgs } = require('./boot-argv.js')
const { loadRedactLine } = require('./logging.js')
const applyErrors = require('./apply-error.js')
const updateCache = require('./update-cache.js')
const { trackUpdateDownload } = require('./update-progress.js')
const { initialUpdateStatus, createUpdateStatus } = require('./update-status.js')
const { createUpdateModeControl } = require('./update-mode.js')
const { createPreviewUpdater } = require('./update-preview.js')
const { UPDATE_MODES } = require('../shared/contract/update-status.js')

const pkg = require('../../package.json')
const appName = pkg.productName || pkg.name
const version = pkg.version
const upgrade = pkg.upgrade

let pear = null
// Update passes and prunes take turns: a prune never runs while a pass mirrors or prefetches.
let cacheTurn = Promise.resolve()
let passRunning = false
let manualCheck = false
// The download of the pass in flight, from its first block to the end of the pass.
let download = null
// How long a check the user asked for waits for a peer of the update drive before it runs anyway.
const PEER_WAIT_MS = 15_000

function withCacheTurn(fn) {
  const run = cacheTurn.catch(() => {}).then(fn)
  cacheTurn = run
  return run
}

function pruneInTurn(updater) {
  return withCacheTurn(() => updateCache.pruneUpdateCache({ updater, prefix: appPrefix(), log: console }))
}

// Bound by the entry: the data directory is resolved after userData is redirected, and the
// update-enabled flag comes from argv and the install kind. The reason names what turned updates
// off so a manual check can say so instead of triggering a lookup nothing will apply.
let getDataDir = null
let updatesEnabled = false
let updatesOffReason = null
let updateStatus = createUpdateStatus(initialUpdateStatus({ offReason: null, canRestart: false }))
// Built with the entry's bindings; reads the stored mode on every decision.
let modeControl = null
// The version a development run pretends the update drive offers, or null.
let previewVersion = null

function initUpdater(d) {
  getDataDir = d.getDataDir
  updatesEnabled = d.updatesEnabled
  updatesOffReason = d.updatesOffReason ?? null
  previewVersion = d.previewVersion ?? null
  updateStatus = createUpdateStatus(initialUpdateStatus({ offReason: updatesOffReason, canRestart: canRelaunchIntoUpdate(), canQuitToUpdate: canQuitIntoUpdate() }))
  modeControl = createUpdateModeControl({
    running: version,
    config: d.config,
    status: updateStatus,
    getUpdater: () => pear?.updater ?? null,
    prestages: isWindows || isLinux,
    runUserPass,
  })
}

// macOS swaps the bundle at quit and an AppImage is swapped in place, so a relaunch starts the new
// build from the same path. An MSIX relaunched from its old package folder can start the version it
// is replacing.
function canRelaunchIntoUpdate() {
  return app.isPackaged && (isMac || (isLinux && !!process.env.APPIMAGE))
}

// An MSIX is swapped by the system once every process of the old package has ended, so quitting is
// what finishes its update; the person opens Mirall again.
function canQuitIntoUpdate() {
  return app.isPackaged && isWindows
}

function getAppPath() {
  if (!app.isPackaged) return null
  // app.getAppPath returns ".../Mirall.app/Contents/Resources/app" — three
  // levels up gets us the .app bundle root, which is what fsx.swap needs to
  // atomically replace during OTA. Two levels lands inside Contents/ and
  // produces a nested-bundle frankenswap.
  if (isMac) return path.join(app.getAppPath(), '..', '..', '..')
  if (isLinux && process.env.APPIMAGE) return process.env.APPIMAGE
  // Windows OTA goes through msix-manager.addPackage(nextApp), which doesn't
  // need a path to the currently-installed package — the swap is null here.
  return null
}

function getRuntimeName() {
  if (isMac) return appName + '.app'
  if (isWindows) return appName + '.msix'
  if (isLinux) return appName + '.AppImage'
  return appName
}

// Where this platform's build sits in the update drive, as the updater mirrors it.
function appPrefix() {
  return `/by-arch/${process.platform}-${process.arch}/app/${getRuntimeName()}`
}

function getPear() {
  if (pear) return pear
  const dir = getDataDir()
  fs.mkdirSync(dir, { recursive: true })

  // Dev / source path: no UPGRADE_KEY is baked into package.json, so the OTA
  // updater can't be constructed (PearRuntimeUpdater throws on missing
  // upgrade). Return a minimal shim that supports worker spawning + storage
  // path lookup. `updater` is null so the few code paths that touch it stay
  // guarded by `if (updatesEnabled)` or `if (!p.updater)`.
  if (!upgrade || previewVersion) {
    pear = {
      storage: path.join(dir, 'app-storage'),
      updater: previewVersion ? createPreviewUpdater({ version: previewVersion, status: updateStatus, control: modeControl }) : null,
      run: (entrypoint, args = [], opts = {}) => PearRuntime.run(entrypoint, args, opts),
    }
    if (pear.updater) {
      modeControl.syncStatus()
      pear.updater._debouncedUpdate().catch((err) => console.error('update pass failed:', err))
    }
    return pear
  }

  const store = new Corestore(path.join(dir, 'pear-runtime', 'corestore'))
  const swarm = new Hyperswarm()
  pear = new PearRuntime({
    dir,
    app: getAppPath(),
    // pear-runtime-updater derives `bundled` from `!!opts.app` unless overridden.
    // On Windows getAppPath is null (msix-manager doesn't need it), which
    // would leave the updater dormant — no initial check, no append listener,
    // no banner. Pass `bundled: app.isPackaged` explicitly on Windows so the
    // updater runs whenever the user is on the installed MSIX.
    bundled: isWindows ? app.isPackaged : undefined,
    updates: updatesEnabled,
    skipUpdate: modeControl.gatePass,
    version,
    upgrade,
    name: getRuntimeName(),
    store,
    swarm,
  })
  // Electron's asar-fs wrapper intercepts any path matching /\.asar/i and
  // tries to mount it as an archive. The OTA mirror writes the staged
  // app.asar at .../next/<id>/by-arch/darwin-arm64/app/Mirall.app/Contents/
  // Resources/app.asar — Electron sees the .asar in the destination, can't
  // open the not-yet-written file as an archive, and throws "Invalid package
  // <path>". Setting process.noAsar = true tells splitPath to short-circuit
  // and treat the path as a regular file. We can't enable it globally — our
  // own requires into the running app.asar go through the same wrapper —
  // so we scope it to the updater's _update and applyUpdate calls.
  const wrapWithNoAsar = (fn) => async (...args) => {
    const prev = process.noAsar
    process.noAsar = true
    try { return await fn(...args) } finally { process.noAsar = prev }
  }
  const u = pear.updater
  const pass = wrapWithNoAsar(u._update.bind(u))
  // Every pass is followed by a prune, whether the pass succeeded or not: the prune keeps the latest
  // version only when it is whole on this device. A failed prune never fails the pass.
  u._update = async () => {
    passRunning = true
    const manual = manualCheck
    manualCheck = false
    try {
      await withCacheTurn(pass)
      updateStatus.dispatch({ type: 'pass-end', reached: u.drive.core.peers.length > 0, manual })
    } catch (err) {
      updateStatus.dispatch({ type: 'pass-failed' })
      throw err
    } finally {
      passRunning = false
      download?.stop()
      download = null
      await pruneInTurn(u).catch((err) => console.error('update cache prune failed:', err))
    }
  }
  u._debouncedUpdate = debounceify(u._update)
  // fsx.swap (renameat2 RENAME_EXCHANGE) swaps directory entries, so the
  // user-visible AppImage ends up pointing at the staged inode and inherits
  // its mode. localdrive only writes 0o755 when the source Hyperdrive entry
  // has executable=true; if that flag is missing we'd leave the user with a
  // non-executable AppImage after every OTA. chmod the staged file before
  // the swap to guarantee the post-swap mode regardless of seed metadata.
  const applyWithNoAsar = wrapWithNoAsar(u.applyUpdate.bind(u))
  u.applyUpdate = async () => {
    if (isLinux && u.updated && !u.applied && u.next) {
      const nextApp = path.join(u.next, 'by-arch', `linux-${process.arch}`, 'app', u.name)
      try { await fs.promises.chmod(nextApp, 0o755) } catch (err) {
        console.error('chmod staged AppImage failed:', err.message)
      }
    }
    try {
      const result = await applyWithNoAsar()
      applyErrors.clearApplyError(getDataDir())
      return result
    } catch (err) {
      applyErrors.recordApplyError(getDataDir(), err, { version, platform: process.platform })
      throw err
    }
  }
  if (updatesEnabled) {
    swarm.on('connection', (connection) => store.replicate(connection))
    swarm.join(u.drive.core.discoveryKey, { client: true, server: false })
    modeControl.syncStatus()
    u.on('error', (err) => console.error('pear updater error:', err))
    u.on('updating', () => {
      download?.stop()
      download = trackUpdateDownload(u.checkout, appPrefix())
      updateStatus.dispatch({ type: 'downloading' })
    })
    // The updater's monitor sets the pace and counts the peers; the fraction is the app's own.
    u.on('updating-progress', (stats) => {
      if (download) updateStatus.dispatch({ type: 'progress', fraction: download.fraction(), peers: stats.peers })
    })
    // Windows and Linux put a staged update in place as soon as it may install. msix-manager's
    // addPackage takes seconds and, left to the quit sequence, races the user's relaunch and fails
    // when the .msix is locked by the process still running; on Linux a staged AppImage would sit
    // unused until a clean quit. macOS keeps the at-quit path: a swap mid-session would let a later
    // disk read see new-version files beside old in-memory code.
    u.on('updated', () => modeControl.staged())
    // The boot pass usually runs before any peer is connected, so the first peer gets a pass of its
    // own: that is the check that tells whether this build is current.
    if (u.bundled) {
      u.drive.core.once('peer-add', () => {
        u._debouncedUpdate().catch((err) => console.error('update pass failed:', err))
      })
    }
  }
  pear.on('error', (err) => console.error('pear error:', err))
  return pear
}

// The quit sequence's apply step. Reads the runtime binding directly rather than through getPear:
// a run that never built one has no update to apply, and constructing it here — mid-teardown, to
// open drives and join a swarm — is the opposite of what quitting means.
function applyPendingUpdate() {
  if (!updatesEnabled) return null
  if (!pear?.updater?.updated || pear.updater.applied) return null
  if (!modeControl.mayApply()) return null
  return pear.updater.applyUpdate()
}

// What a quit finds: an update it will put in place (`staged`), or one this run already has
// (`applied`). Read off the binding, as applyPendingUpdate does.
function updateAtQuit() {
  const u = updatesEnabled ? pear?.updater : null
  if (!u?.updated) return { staged: false, applied: false }
  return { staged: !u.applied && modeControl.mayApply(), applied: Boolean(u.applied) }
}

function relaunch() {
  const args = relaunchArgs(process.argv)
  app.relaunch(isLinux ? { execPath: process.env.APPIMAGE, args } : { args })
  app.quit()
}

// Restarts the app into `next` when this run has already put that version in place, as a Linux
// update is while the app runs.
/** @param {string | null} next */
function relaunchInto(next) {
  if (!updatesEnabled || !modeControl.inPlace(next) || !canRelaunchIntoUpdate()) return false
  console.log('restarting into the update already in place:', next)
  relaunch()
  return true
}

function waitForPeer(core, ms) {
  if (core.peers.length > 0) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      core.off('peer-add', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    core.on('peer-add', done)
  })
}

// A pass the user asked for: a check, or the download of a version they approved.
async function runUserPass(updater) {
  manualCheck = true
  await waitForPeer(updater.drive.core, PEER_WAIT_MS)
  await updater._debouncedUpdate()
}

async function runManualCheck(updater) {
  updateStatus.dispatch({ type: 'pass-start' })
  await runUserPass(updater)
}

// The updater whose drive is on this device. A previewed updater has no store to measure or prune.
function storedUpdater() {
  return previewVersion ? null : getPear().updater
}

function onUpdateStatus(listener) {
  return updateStatus.subscribe(listener)
}

function registerUpdater() {
  ipcMain.handle('pear:appVersion', async () => {
    const p = getPear()
    if (!p?.updater?.drive) return { length: 0, fork: 0, semver: null }
    const length = p.updater.drive.core.length
    const fork = p.updater.drive.core.fork
    let semver = null
    try {
      if (length > 0) {
        const co = p.updater.drive.checkout(length)
        const manifest = await co.get('/package.json')
        await co.close()
        if (manifest) semver = JSON.parse(manifest.toString()).version ?? null
      }
    } catch {}
    return { length, fork, semver }
  })

  ipcMain.handle('diagnostics:lastApplyError', async (_evt, opts) => {
    const redactLine = opts?.redact !== false ? await loadRedactLine() : null
    if (opts?.redact !== false && !redactLine) return null
    return applyErrors.readLiveApplyError(getDataDir(), { version, redactLine })
  })

  ipcMain.handle('app:getChangelog', async () => {
    const file = app.isPackaged
      ? path.join(process.resourcesPath, 'CHANGELOG.md')
      : path.join(__dirname, '..', '..', 'CHANGELOG.md')
    try {
      return await fs.promises.readFile(file, 'utf8')
    } catch (err) {
      if (isDebug()) console.error('app:getChangelog read failed:', err.message)
      return ''
    }
  })

  ipcMain.handle('updater:cache-info', async () => {
    return updateCache.updateCacheInfo({ updater: storedUpdater(), dataDir: getDataDir(), prefix: appPrefix() })
  })

  // Never starts a pass, and never waits on one: a pass in flight (a download can take minutes) ends
  // in its own prune.
  ipcMain.handle('updater:prune', async () => {
    const updater = storedUpdater()
    if (!updater || passRunning) return { clearedBlocks: 0 }
    return pruneInTurn(updater)
  })

  ipcMain.handle('pear:updateStatus', () => updateStatus.get())

  // Returns once the check has started; how it ends arrives on the status stream.
  ipcMain.handle('pear:checkForUpdate', () => {
    if (!updatesEnabled) return { triggered: false, reason: updatesOffReason ?? 'updates disabled' }
    const p = getPear()
    if (!p.updater) return { triggered: false, reason: 'updater disabled' }
    runManualCheck(p.updater).catch((err) => console.error('update check failed:', err))
    return { triggered: true }
  })

  ipcMain.handle('pear:installUpdate', () => {
    if (!updatesEnabled) return { triggered: false, reason: updatesOffReason ?? 'updates disabled' }
    const p = getPear()
    if (!p.updater) return { triggered: false, reason: 'updater disabled' }
    return modeControl.install() ? { triggered: true } : { triggered: false, reason: 'no update waiting' }
  })

  ipcMain.handle('pear:setUpdateMode', (_evt, mode) => {
    if (!UPDATE_MODES.includes(mode)) throw new Error(`unknown update mode: ${mode}`)
    modeControl.changeMode(mode)
    return updateStatus.get()
  })

  // The quit sequence applies a staged macOS update before the process exits, so the relaunched
  // process starts the new bundle.
  ipcMain.handle('app:relaunch', () => {
    if (!updateStatus.get().canRestart) return false
    relaunch()
    return true
  })

  ipcMain.handle('app:quitToUpdate', () => {
    if (!updateStatus.get().canQuitToUpdate) return false
    app.quit()
    return true
  })
}

module.exports = { initUpdater, registerUpdater, getPear, getAppPath, applyPendingUpdate, updateAtQuit, relaunchInto, onUpdateStatus }
