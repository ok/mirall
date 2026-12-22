// Electron main process — the host. Owns the BrowserWindow, tray, native
// notifications, and deep links; embeds pear-runtime as a library for OTA
// updates; spawns the Bare worker (all P2P and data logic) and bridges each
// window's bytes to its own connection on the worker's socket. Main holds no durable
// application state — that lives in the worker's store (preferences aside,
// which are main's config.json); what main keeps in memory is session-only.
// First, before any sibling module can load bare-sidecar: see asar-spawn.js.
require('./asar-spawn.js').installAsarSpawnFix()
const { app, BrowserWindow, dialog, ipcMain, protocol: electronProtocol } = require('electron')
const { envOverride } = require('./env-overrides.js')
const path = require('path')
const fs = require('fs')
const os = require('os')
const { logRing } = require('./log-ring')
const { readBackendLogTail } = require('./backend-log.js')
const { sendToAll, loadRedactLine, installMainLogForwarding } = require('./logging.js')
const { initPrefs, getPrefs } = require('./prefs.js')
const { markQuitting } = require('./quit-state.js')
const { preloadAsarCache, registerAppProtocol } = require('./app-protocol.js')
const { hardenStorageDirs } = require('./storage-perms.js')
const { registerNetOnline, startNetOnlineWatch } = require('./net-online.js')
const { parseDeepLink } = require('./deeplink')
const { initUpdater, registerUpdater, getPear, applyPendingUpdate, updateAtQuit, relaunchInto, onUpdateStatus } = require('./updater.js')
const { loadBootModules } = require('./boot-modules.js')
const {
  initWorkerHost,
  registerWorkerHost,
  stopWorkers,
  stopServedBackend,
  handToService,
  takeFromService,
  revealRoots,
  workerIsLocal,
  isAttached,
  retryUnlock,
  workerStatus,
} = require('./worker-host.js')
const { registerIdentityRetry } = require('./identity-retry.js')
const { MAIN_WORKER_SPEC } = require('../shared/contract/workers.js')
const {
  initWindow,
  registerWindow,
  createWindow,
  targetWindow,
  revealWindow,
  zoomByDirection,
} = require('./window.js')
const {
  initMenus,
  registerMenus,
  createTray,
  destroyTray,
  refreshAppMenu,
  refreshTrayMenu,
  applyAppMenuVisibility,
  sendKeyboardCommand,
} = require('./menus.js')
const {
  initSettings,
  registerSettingsIpc,
} = require('./settings-ipc.js')
const { createQuitSequence } = require('./lifecycle.js')

// Custom app:// scheme. Registered as standard+secure so the renderer
// document gets a stable origin across webContents.reload — file://
// otherwise becomes opaque on reload, which causes CSP `'self'` to stop
// matching the document's own scripts/styles and the page comes back
// blank. Must be registered before app.ready (hence module-top scope).
electronProtocol.registerSchemesAsPrivileged([{
  scheme: 'app',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
}])

const { isMac, isLinux, isWindows } = require('which-runtime')
const { parseBootArgv, extractDeepLinks } = require('./boot-argv.js')
const { ConfigStore } = require('./config-store.js')
const { adoptLeftSettings } = require('./backup-settings.js')
const { initDebugGate, setVerbose } = require('./debug-gate.js')
const { integrateXdgLinux, retireXdgAppImageEntry } = require('./xdg-integration.js')
const { linuxInstallKind, updatesOffReason } = require('./install-kind.js')

installMainLogForwarding()

const pkg = require('../../package.json')
const appName = pkg.productName || pkg.name
const protocol = pkg.name
const version = pkg.version
const upgrade = pkg.upgrade

// Deep links arrive as a positional in our own argv on Win/Linux, so they are
// peeled off here rather than parsed — see boot-argv.js for why a strict parse
// at module top is fatal. boot.deepLinks is dispatched once the instance lock is
// known to be ours, further down.
const boot = parseBootArgv(app.isPackaged ? process.argv.slice(1) : process.argv.slice(2), {
  name: appName,
  protocol,
})
for (const w of boot.warnings) console.warn('[argv] ignored:', w)
const customStorage = boot.flags.storage
// OTA is off without an upgrade key (pear-runtime-updater throws otherwise), under --no-updates,
// and on a .deb install, whose updates come from the package manager (install-kind.js).
const installKind = linuxInstallKind({ isLinux, isPackaged: app.isPackaged })
// MIRALL_UPDATE_PREVIEW=<version> has a development run offer that version through a stand-in
// updater (update-preview.js), so the update screens can be seen without an update drive.
const previewVersion = envOverride('MIRALL_UPDATE_PREVIEW') || null
const offReason = previewVersion ? null : updatesOffReason({ installKind, updatesFlag: boot.flags.updates, upgrade })
const updatesEnabled = offReason === null
if (installKind === 'deb') console.log('[updater] deb install: updates come from the package manager')
const startHiddenFlag = !!boot.flags.hidden

// With --storage, redirect Electron's userData too, so config.json, the corestore and the
// applied-version marker share one directory: two instances pointed at separate stores must not
// share (and clobber) one userData.
if (customStorage) app.setPath('userData', customStorage)

// The data-dir tripwire, armed as soon as the profile path is settled (--storage moves it), and
// before the updater or the worker host can touch the disk. getDataDir is a thunk
// because app.getPath is only meaningful after the line above. See src/main/dir-tripwire.js.
require('./dir-tripwire.js').installDataDirTripwire({ getDataDir: () => app.getPath('userData') })

// Test hook: force Chromium to always build the renderer accessibility tree.
// Without this, a backgrounded/secondary instance's web-content AX tree may
// never activate (lazy per-process), leaving automation snapshots empty. Enabled through the API
// (in whenReady) rather than the `force-renderer-accessibility` switch: only the API makes the
// app report AXManualAccessibility as true, and automation that reads the flag back after setting
// it treats a false as a failed activation.
const forceA11y = envOverride('MIRALL_FORCE_A11Y') === '1'

// Test hook: the frontend harness drives this window while another app stays frontmost. Chromium
// otherwise throttles an occluded or unfocused window's renderer and timers, which stalls the
// screen the harness is waiting on.
if (envOverride('MIRALL_FE_BACKGROUND') === '1') {
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.commandLine.appendSwitch('disable-background-timer-throttling')
}

if (isWindows) app.setAppUserModelId(pkg.build?.appId || pkg.name)

app.setAboutPanelOptions({
  applicationName: appName,
  applicationVersion: version,
  copyright: `© ${new Date().getFullYear()} ${pkg.author}. ${pkg.license}.`,
  credits: pkg.description,
  iconPath: path.join(__dirname, '..', '..', 'resources', 'linux', 'icons', '256x256.png'),
  authors: [pkg.author],
  website: 'https://mirall.app',
})

const isDev = !app.isPackaged
// The gate reads false until this runs, which only suppresses forwarding to the renderer — there
// is no renderer this early, and the log ring is written either way. See debug-gate.js.
initDebugGate({ isDev, env: { MIRALL_VERBOSE: envOverride('MIRALL_VERBOSE') } })

let identityKEKHex = null
let identityProtection = 'disabled'

process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection:', reason && (reason.stack || reason.message || reason))
})

function getDataDir() {
  if (customStorage) return customStorage
  return app.getPath('userData')
}

let configStore = null
// Lazily opened on first read/write — by then app paths are resolved. load
// folds single-setting files written by older releases into config.json and
// removes them (see config-store.js).
function config() {
  if (!configStore) {
    configStore = new ConfigStore(getDataDir()).load()
    adoptLeftSettings({ store: configStore, dataDir: getDataDir() })
  }
  return configStore
}

// The command this build's login service runs, or null where there is no installed build.
function loginServiceCommand() {
  const { bareBinary, msixAliasPath, serviceCommand } = require('./backend-service.js')
  const { fixAsarPath } = require('./asar-spawn.js')
  const { entrypointFor, bareSidecarRoot } = require('./worker-entrypoints.js')
  const root = fixAsarPath(bareSidecarRoot())
  const bare = bareBinary({ root, platform: process.platform, arch: process.arch, exists: fs.existsSync })
  return serviceCommand({
    isPackaged: app.isPackaged,
    installKind,
    appImage: process.env.APPIMAGE,
    msixAlias: msixAliasPath({ windowsStore: process.windowsStore, localAppData: process.env.LOCALAPPDATA }),
    bare,
    entry: entrypointFor(MAIN_WORKER_SPEC),
    dataDir: getDataDir(),
    dataDirNamed: Boolean(customStorage),
  })
}

let loginServiceHandle = null
function loginService() {
  loginServiceHandle ??= require('./backend-service.js').createLoginService({ command: loginServiceCommand(), askStop: stopServedBackend })
  return loginServiceHandle
}

initUpdater({
  getDataDir,
  updatesEnabled,
  updatesOffReason: offReason,
  previewVersion,
  config,
})
initSettings({ config, installKind })
initWorkerHost({ getPear, isDev, identityKEK: () => identityKEKHex, identityWeak: () => identityProtection === 'weak', restartService: () => loginService().restart(), serviceInstalled: () => loginService().installed(), resumeService: () => loginService().resume(), relaunchInto })
initMenus({ revealWindow, targetWindow, zoomByDirection, appName, isDev, sharingService: { on: () => serviceSwitch().status().on, stopAndQuit: stopSharingAndQuit } })
initWindow({
  config,
  refreshAppMenu,
  applyAppMenuVisibility,
  sendKeyboardCommand,
  getPear,
  onUpdateStatus,
  updatesEnabled,
  startHiddenFlag,
})

// === Download folder + bandwidth settings ===

// === Renderer IPC handlers + quit hooks ===

ipcMain.on('pkg', (evt) => { evt.returnValue = pkg })
ipcMain.on('app:isDev', (evt) => { evt.returnValue = isDev })

registerMenus()
ipcMain.on('app:getLocale', (evt) => { evt.returnValue = app.getLocale() })

// Renderer config lives in the same unified config.json (main is the only
// writer). The snapshot is read synchronously at renderer boot so theme/locale
// are known before first paint; writes are async patches.
ipcMain.on('config:get', (evt) => { evt.returnValue = config().rendererSnapshot() })
// Returns the post-write snapshot: main sanitizes on write (relay dedupe, cap, label
// length), so the renderer must adopt what was stored rather than its optimistic copy.
ipcMain.handle('config:set', (_evt, patch) => { config().setRenderer(patch); return config().rendererSnapshot() })

registerNetOnline()

registerUpdater()

ipcMain.handle('app:identityProtection', () => identityProtection)
registerIdentityRetry({
  workerStatus: () => workerStatus(MAIN_WORKER_SPEC),
  recoverKEK: () => require('./identity-kek.js').recoverUnreadableKEK(getPear().storage),
  adoptKEK: (kekHex) => { identityKEKHex = kekHex },
  retryUnlock: () => retryUnlock(MAIN_WORKER_SPEC),
})

ipcMain.handle('diagnostics:logs', async (_evt, opts) => {
  const redactLine = opts?.redact !== false ? await loadRedactLine() : null
  // Fail closed: if the redaction module could not load, ship no logs rather than raw ones.
  if (opts?.redact !== false && !redactLine) return []
  const lines = logRing.snapshot(redactLine)
  if (!isAttached(MAIN_WORKER_SPEC)) return lines
  const backend = readBackendLogTail(path.dirname(getPear().storage), redactLine ? { redactLine } : {})
  return [...lines, ...backend].sort((a, b) => a.at - b.at)
})

// null on the installs where no apply has ever failed — which is nearly all of them — so the
// bundle can leave the key out entirely rather than carry a permanent empty slot.

// Live verbose-logging toggle for main. Flips `debug` (so main's if(debug) logs
// fire even on a production build) and the `verbose` worker-spawn seed (so a
// respawned worker inherits it). The renderer flips the already-running worker
// separately over the worker IPC channel. A non-boolean arg leaves state
// untouched and just reports it; turning off reverts to the build default.
ipcMain.handle('app:setVerbose', (_evt, on) => setVerbose(on))

registerWorkerHost()

// The login service's switch in settings (backend-service.js).
let serviceSwitchHandle = null
function serviceSwitch() {
  serviceSwitchHandle ??= require('./backend-service.js').createServiceSwitch({
    command: loginServiceCommand(),
    host: {
      handToService: (service) => handToService(MAIN_WORKER_SPEC, service),
      takeFromService: (service) => takeFromService(MAIN_WORKER_SPEC, service),
    },
  })
  return serviceSwitchHandle
}
// The `mirall` command's install in settings (command-line-install.js).
let commandLineHandle = null
function commandLineInstall() {
  if (commandLineHandle) return commandLineHandle
  const { execFile } = require('child_process')
  const { createCommandLineInstall, macLink, linuxCopy, windowsAlias, elevatedAppleScript, macShellPath } = require('./command-line-install.js')
  const { bundledCommandLine, commandFileName } = require('../shared/core/command-line-path.js')
  const bundled = app.isPackaged ? bundledCommandLine({ resourcesPath: process.resourcesPath, platform: process.platform }) : null
  const ways = {
    darwin: () => macLink({
      bundled,
      pathEnv: macShellPath(process.env.PATH),
      elevate: (script, prompt) => new Promise((resolve, reject) => {
        execFile('/usr/bin/osascript', ['-e', elevatedAppleScript(script, prompt)], (err) => (err ? reject(err) : resolve()))
      }),
    }),
    linux: () => linuxCopy({
      bundled,
      copy: path.join(os.homedir(), '.local', 'bin', commandFileName('linux')),
      pathEnv: process.env.PATH,
      owner: installKind === 'appimage' ? process.env.APPIMAGE : path.dirname(process.execPath),
      getOwner: () => config().get('commandLine.owner') ?? null,
      setOwner: (owner) => config().set('commandLine.owner', owner),
    }),
    win32: () => windowsAlias({
      alias: process.windowsStore && process.env.LOCALAPPDATA
        ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', commandFileName('win32'))
        : null,
      openAliasSettings: () => require('electron').shell.openExternal('ms-settings:advanced-apps'),
    }),
  }
  commandLineHandle = createCommandLineInstall({ way: bundled && ways[process.platform] ? ways[process.platform]() : null, bundled })
  return commandLineHandle
}
ipcMain.handle('command-line:status', () => commandLineInstall().status())
ipcMain.handle('command-line:set', (_evt, on, opts) => commandLineInstall().set(on === true, {
  takeOver: opts?.takeOver === true,
  prompt: typeof opts?.prompt === 'string' ? opts.prompt.slice(0, 200) : '',
}))

ipcMain.handle('service:status', () => serviceSwitch().status())
// Both menus offer "Stop Sharing and Quit" only while the service is on, so they follow the switch.
ipcMain.handle('service:set', async (_evt, on) => {
  try {
    return await serviceSwitch().set(on === true)
  } finally {
    refreshAppMenu()
    refreshTrayMenu()
  }
})

// "Stop Sharing and Quit" (backend-service.js), from the tray and the app menu.
let stopSharingHandle = null
function stopSharingAndQuit() {
  stopSharingHandle ??= require('./backend-service.js').createStopSharingAndQuit({ markQuitting, hold: () => loginService().hold(), quit: () => app.quit() })
  return stopSharingHandle()
}

registerWindow()

registerSettingsIpc({ createTray, destroyTray, applyAppMenuVisibility, targetWindow })

// The one quit teardown. Electron re-emits before-quit to every listener on every
// app.quit(), so the update-apply step's deferral (preventDefault → apply → quit
// again) would run every sibling twice if they were separate listeners; the
// sequence runs once per process and the re-issued quit passes straight through.
// Step order and the continue-on-error rule live in lifecycle.js.
app.on('before-quit', createQuitSequence({
  // Read by the window close handler, which hides to tray unless the app is
  // quitting. Tray-menu Quit sets it directly before calling app.quit.
  markQuitting,
  flushConfig: () => configStore?.flush(),
  stopWorkers,
  // Promote any staged OTA bundle on the user's next clean quit. Returning the
  // promise defers the quit, because Electron does not await async listeners and
  // the swap must finish before the process exits — macOS/Linux: fsx.swap (fast);
  // Windows: MSIXManager.addPackage (seconds). With the login service on, it is stopped before the
  // swap and started after; on Windows it is held instead, so the old package can end
  // (backend-service.js).
  applyUpdate: () => require('./backend-service.js').applyUpdateWithService({ ...updateAtQuit(), swapWaitsForExit: isWindows, apply: applyPendingUpdate, getService: loginService }),
  quit: () => app.quit(),
  onStepError: (step, err) => console.error('quit teardown step failed:', step, err),
}))

// === Theme, app menu, window creation ===

// === app:// asset serving, deep links, app lifecycle ===

app.setAsDefaultProtocolClient(protocol)

const pendingDeepLinks = []
let deeplinkChannelOpen = false

// The release channel decides whether an organization's activation link is recognized at all.
const releaseChannel = import('../shared/contract/release-channel.js').then((m) => m.deriveChannel({ dev: isDev, appVersion: version }))

async function dispatchDeepLink(rawUrl) {
  const link = await parseDeepLink(rawUrl, { channel: await releaseChannel })
  if (!link) {
    console.warn('ignored unrecognized deep link:', rawUrl)
    return
  }
  if (deeplinkChannelOpen) sendToAll('deeplink', link)
  else pendingDeepLinks.push(link)
  revealWindow().catch((err) => console.error('revealWindow on deeplink failed:', err))
}

ipcMain.handle('deeplink:flush', () => {
  deeplinkChannelOpen = true
  return pendingDeepLinks.splice(0)
})

app.on('open-url', (evt, url) => {
  evt.preventDefault()
  dispatchDeepLink(url).catch((err) => console.error('dispatchDeepLink failed:', err))
})

const lock = app.requestSingleInstanceLock()

if (!lock) {
  app.quit()
} else {
  app.on('second-instance', (_evt, args) => {
    const [url] = extractDeepLinks(args, protocol)
    if (url) dispatchDeepLink(url).catch((err) => console.error('dispatchDeepLink failed:', err))
    else revealWindow().catch((err) => console.error('revealWindow failed:', err))
  })

  // Cold start on Win/Linux: the URL arrived in our own argv, already peeled off
  // by parseBootArgv at module top.
  for (const url of boot.deepLinks) {
    dispatchDeepLink(url).catch((err) => console.error('dispatchDeepLink failed:', err))
  }

  // An installed login service follows this build, and the command line finds this build's
  // definition beside the data (backend-service.js).
  function syncLoginService() {
    const service = require('./backend-service.js')
    const command = loginServiceCommand()
    service.reconcileService({ command })
    service.leaveServiceDefinition({ command, dataDir: getDataDir() })
    commandLineInstall().recheck()
  }

  app.whenReady().then(async () => {
    if (forceA11y) app.setAccessibilitySupportEnabled(true)
    initPrefs({ config })
    try {
      // The package owns the desktop entry on a deb install; a per-user entry left by an earlier
      // AppImage would shadow it and keep routing the scheme to the old file.
      if (installKind === 'deb') retireXdgAppImageEntry({ appName, protocol, packageName: pkg.name, homedir: os.homedir() })
      else integrateXdgLinux({ appName, packageName: pkg.name, protocol, isLinux, homedir: os.homedir() })
    } catch (err) {
      console.error('[xdg] integration failed:', err.message)
    }
    // Before getPear, which opens the noAsar window: see wrapWithNoAsar.
    preloadAsarCache()
    loadBootModules()
    registerAppProtocol()
    startNetOnlineWatch()
    require('./notifications').register({
      revealWindow,
      revealRoots: () => revealRoots(),
      workerIsLocal,
    })

    // Harden identity at rest before the worker can spawn (pear:startWorker only
    // fires after the window loads): restrict the storage dir to the current user
    // and resolve the KEK that unwraps identity.enc (see identity-kek.js). Fail
    // closed if secure storage is unavailable rather than write an unprotected key.
    const storagePath = getPear().storage
    // Survivable, unlike the KEK failure below, and the difference is what each one protects. The
    // permissions are defence in depth over files that are already encrypted; the KEK is the secret
    // that encrypts them, so starting without one would write an unprotected identity.
    try {
      fs.mkdirSync(storagePath, { recursive: true })
    } catch (err) {
      console.error('[identity] storage dir failed:', err.message)
    }
    // Never rejects; on Windows it finishes in the background.
    hardenStorageDirs(storagePath)
    try {
      const identityKek = require('./identity-kek.js')
      identityKEKHex = identityKek.resolveKEKHex(storagePath)
      require('./relay-secret.js').settleRelaySeed(storagePath, identityKEKHex)
      // 'weak' means safeStorage fell back to basic_text: the key is still encrypted, but with no
      // OS keyring behind it, so anyone with the file can read it and the user's protection is
      // whatever full-disk encryption they have. 'protected' means a real keyring holds the KEK.
      // An unavailable safeStorage is neither — it is fatal, below.
      identityProtection = identityKek.storageBackend() === 'basic_text' ? 'weak' : 'protected'
      if (identityProtection === 'weak') {
        console.warn('[identity] safeStorage backend is basic_text (no OS keyring); identity.enc is only weakly protected — rely on full-disk encryption')
      }
    } catch (err) {
      dialog.showErrorBox('Mirall cannot start', 'Secure storage is unavailable, so your identity key cannot be protected. ' + err.message)
      app.quit()
      return
    }

    await createWindow()
    if (getPrefs().minimizeToTray) createTray()
    // After the window, so the system tools it may run never hold it up.
    setImmediate(syncLoginService)
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow().catch((err) => console.error('createWindow failed:', err))
      } else {
        revealWindow().catch((err) => console.error('revealWindow failed:', err))
      }
    })
  })

  app.on('window-all-closed', () => {
    if (getPrefs().minimizeToTray) return
    if (!isMac) app.quit()
  })
}
