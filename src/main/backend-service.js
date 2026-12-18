// The installed app's login service: which command it runs, and keeping it in step with this build.
// The service runs this build's own back end (S-4), on the app's data folder, with --service, so the
// app accepts it as its own and "already running" ends it cleanly. How a definition is installed is
// service-control.js; what it says is shared/core/service-definitions.js.
//
// Turned on and off by MIRALL_SERVICE=on|off at start until the switch in settings replaces it.
// Whatever turned it on, every start of a packaged app checks the installed definition against the
// one this build would write and rewrites it when they differ: on Windows the back end's path carries
// the version and moves with every update, and an AppImage may have been moved (S-21).
//
// A running service keeps the version it was started from, and the app uses only a back end of its
// own version. So the service is stopped and started around an update the app applies (S-5), and
// restarted by an app that finds it at another version, which is what a build installed by hand
// leaves behind.
const path = require('path')
const { fixAsarPath } = require('./asar-spawn.js')

let defs = null
const definitions = () => (defs ??= require('../shared/core/service-definitions.js'))

// Windows refuses to start a program inside an MSIX's folder unless the manifest names it, so the
// manifest declares bare.exe with this execution alias (resources/win32/AppxManifest.xml, S-22).
const MSIX_BACKEND_ALIAS = 'mirall-backend.exe'

/**
 * Where Windows puts the package's alias for the back end, or null outside an MSIX.
 * @param {{ windowsStore?: boolean, localAppData?: string }} input process.windowsStore and LOCALAPPDATA
 */
function msixAliasPath({ windowsStore, localAppData }) {
  if (!windowsStore || !localAppData) return null
  return [localAppData, 'Microsoft', 'WindowsApps', MSIX_BACKEND_ALIAS].join('\\')
}

/**
 * The bare binary bare-sidecar spawns, by the rule of its own import map (#bare): this processor's
 * build, and on macOS the universal one, which is all a packaged app keeps.
 * @param {{ root: string, platform: string, arch: string, exists: (file: string) => boolean }} input
 */
function bareBinary({ root, platform, arch, exists }) {
  const name = platform === 'win32' ? 'bare.exe' : 'bare'
  const dirs = platform === 'darwin' ? [`darwin-${arch}`, 'darwin-universal'] : [`${platform}-${arch}`]
  const sep = platform === 'win32' ? '\\' : '/'
  return dirs.map((dir) => [root, 'prebuilds', dir, name].join(sep)).find(exists) || null
}

/**
 * The command that starts this build's back end, or null where there is no installed build to run.
 * @param {{ isPackaged: boolean, installKind: string, appImage?: string, msixAlias?: string | null, bare: string, entry: string, dataDir: string }} input
 * @returns {string[] | null}
 */
function serviceCommand({ isPackaged, installKind, appImage, msixAlias, bare, entry, dataDir }) {
  if (!isPackaged) return null
  if (installKind === 'unpacked') return null
  // An AppImage's files are reachable only through its own mount, so the service runs the AppImage
  // file itself, and its launcher starts the bundled back end from the mount.
  const launch = installKind === 'appimage'
    ? [appImage, definitions().APPIMAGE_BACKEND_ARG]
    : [msixAlias || fixAsarPath(bare), fixAsarPath(entry)]
  if (launch.some((part) => !part)) return null
  return definitions().backendCommand({ launch, dataDir })
}

/**
 * What a start does with the service. `lever` is MIRALL_SERVICE; `installed` and `wanted` are the
 * definition on disk (null when there is none) and the one this build would write.
 * @param {{ lever?: string, installed: string | null, wanted: string }} input
 * @returns {'install' | 'remove' | 'rewrite' | null}
 */
function serviceAction({ lever, installed, wanted }) {
  if (lever === 'off') return installed === null ? null : 'remove'
  if (installed === null) return lever === 'on' ? 'install' : null
  return installed === wanted ? null : 'rewrite'
}

/**
 * Runs the start's decision. Errors are logged, never thrown: the app works without its service.
 * @param {{ command: string[] | null, lever?: string, control?: object, log?: Pick<Console, 'log' | 'error'> }} input
 */
function reconcileService({ command, lever, control = require('./service-control.js'), log = console }) {
  const names = definitions().APP_SERVICE
  try {
    if (!command) {
      if (lever) log.error(`[service] MIRALL_SERVICE=${lever} ignored: not an installed build`)
      return null
    }
    const { installed, wanted } = control.compare({ names, command })
    const action = serviceAction({ lever, installed, wanted })
    if (action === 'remove') control.removeService({ names })
    if (action === 'install' || action === 'rewrite') control.installService({ names, command })
    if (action) log.log(`[service] ${action}: ${path.basename(command[0])}`)
    return action
  } catch (err) {
    log.error('[service] could not update the login service:', err?.message ?? err)
    return null
  }
}

/**
 * The installed service while the app runs. `stop` asks the back end to shut down (`askStop`) before
 * the system stops the service, so the stop is clean on Windows too. Each answers false where this
 * build has no service installed; a failure is logged, never thrown.
 * @param {{ command: string[] | null, askStop: () => Promise<unknown>, control?: object, log?: Pick<Console, 'log' | 'error'> }} input
 */
function createLoginService({ command, askStop, control = require('./service-control.js'), log = console }) {
  const names = definitions().APP_SERVICE
  const installed = () => Boolean(command) && control.isInstalled({ names })
  const guarded = (name, step) => async () => {
    if (!installed()) return false
    try {
      const done = await step()
      log.log(`[service] ${name}: ${done ? 'done' : 'failed'}`)
      return done
    } catch (err) {
      log.error(`[service] ${name} failed:`, err?.message ?? err)
      return false
    }
  }
  const stop = guarded('stop', async () => {
    await askStop()
    await control.stopService({ names })
    return true
  })
  const start = guarded('start', () => control.startService({ names }))
  return { installed, stop, start, restart: async () => (await stop()) && start() }
}

/**
 * The quit's update step with the service in step (S-5): the service is stopped before the app is
 * swapped and started after, and one whose update this run already put in place is restarted, so it
 * never keeps running a version that is no longer installed. Null when the quit has nothing to wait
 * for. `getService` is asked only when there is an update, and the update goes ahead without it.
 * @param {{ staged: boolean, applied: boolean, apply: () => Promise<unknown> | null | undefined, getService: () => { installed: () => boolean, stop: () => Promise<boolean>, start: () => Promise<boolean> }, log?: Pick<Console, 'error'> }} input
 * @returns {Promise<unknown> | null}
 */
function applyUpdateWithService({ staged, applied, apply, getService, log = console }) {
  if (!staged && !applied) return apply() ?? null
  let service = null
  try {
    service = getService()
    if (!service.installed()) service = null
  } catch (err) {
    log.error('[service] not restarted for the update:', err?.message ?? err)
  }
  if (!service) return apply() ?? null
  return (async () => {
    await service.stop()
    try {
      await apply()
    } finally {
      await service.start()
    }
  })()
}

module.exports = { bareBinary, msixAliasPath, serviceCommand, serviceAction, reconcileService, createLoginService, applyUpdateWithService, MSIX_BACKEND_ALIAS }
