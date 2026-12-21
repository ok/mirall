// The installed app's login service: which command it runs, and keeping it in step with this build.
// The service runs this build's own back end (S-4), on the app's data folder, with --service, so the
// app accepts it as its own and "already running" ends it cleanly. How a definition is installed is
// service-control.js; what it says is shared/core/service-definitions.js.
//
// The switch in settings turns it on and off, and the service is on exactly when its definition is
// installed: that is read from the system each time and kept nowhere else, so a service removed with
// the system's own tools is off here too. Every start of a packaged app checks an installed
// definition against the one this build would write and rewrites it when they differ: on Windows the
// back end's path carries the version and moves with every update, and an AppImage may have been
// moved (S-21).
//
// A running service keeps the version it was started from, and the app uses only a back end of its
// own version. So the service is stopped and started around an update the app applies (S-5), and
// restarted by an app that finds it at another version, which is what a build installed by hand
// leaves behind.
const fs = require('fs')
const path = require('path')
const { fixAsarPath } = require('./asar-spawn.js')

let defs = null
const definitions = () => (defs ??= require('../shared/core/service-definitions.js'))

// Everything the service code loads at first use, loaded now. Called at boot, before the updater
// can open its noAsar window, inside which nothing in the app's archive can be loaded (updater.js):
// the service is used at times of its own, at start and at quit, and any of them can fall into it.
function loadServiceModules() {
  definitions()
  require('./service-control.js').loadLazyModules()
}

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
 * build, and on macOS the universal one, which is all a packaged app keeps. A packaged build has it
 * under Mirall's name (back-end-program.js); a source checkout under the published one.
 * @param {{ root: string, platform: string, arch: string, exists: (file: string) => boolean }} input
 */
function bareBinary({ root, platform, arch, exists }) {
  const names = require('../shared/core/back-end-program.js').backEndProgramNames(platform)
  const dirs = platform === 'darwin' ? [`darwin-${arch}`, 'darwin-universal'] : [`${platform}-${arch}`]
  const sep = platform === 'win32' ? '\\' : '/'
  return dirs.flatMap((dir) => names.map((name) => [root, 'prebuilds', dir, name].join(sep))).find(exists) || null
}

/**
 * The command that starts this build's back end, or null where there is no installed build to run.
 * A data folder named with --storage (`dataDirNamed`) is a test profile: the system holds one
 * service per user, for the app's own data folder, and a test profile must never take it over.
 * @param {{ isPackaged: boolean, installKind: string, appImage?: string, msixAlias?: string | null, bare: string, entry: string, dataDir: string, dataDirNamed?: boolean }} input
 * @returns {string[] | null}
 */
function serviceCommand({ isPackaged, installKind, appImage, msixAlias, bare, entry, dataDir, dataDirNamed = false }) {
  if (!isPackaged || dataDirNamed) return null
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
 * A start keeps an installed service in step with this build and never turns one on or off.
 * Errors are logged, never thrown: the app works without its service.
 * @param {{ command: string[] | null, control?: object, log?: Pick<Console, 'log' | 'error'> }} input
 * @returns {'rewrite' | null}
 */
function reconcileService({ command, control = require('./service-control.js'), log = console }) {
  const names = definitions().APP_SERVICE
  try {
    if (!command) return null
    const { installed, wanted } = control.compare({ names, command })
    if (installed === null || installed === wanted) return null
    control.installService({ names, command })
    log.log(`[service] rewrite: ${path.basename(command[0])}`)
    return 'rewrite'
  } catch (err) {
    log.error('[service] could not update the login service:', err?.message ?? err)
    return null
  }
}

const DEFINITION_RECORD = 'service-definition.json'

/**
 * Leaves the definition this build would install beside the data, where the command line reads it,
 * so `mirall service on` installs exactly what the switch in settings would. A build with nothing
 * to run leaves none, and takes away one an earlier build left. Errors are logged, never thrown.
 * @param {{ command: string[] | null, dataDir: string, control?: object, log?: Pick<Console, 'log' | 'error'> }} input
 * @returns {boolean} whether a record is there now
 */
function leaveServiceDefinition({ command, dataDir, control = require('./service-control.js'), log = console }) {
  const file = path.join(dataDir, DEFINITION_RECORD)
  try {
    if (!command) {
      fs.rmSync(file, { force: true })
      return false
    }
    const record = JSON.stringify(control.definitionRecord({ names: definitions().APP_SERVICE, command }))
    const partial = `${file}.${process.pid}.tmp`
    fs.writeFileSync(partial, record, { mode: 0o600 })
    fs.renameSync(partial, file)
    return true
  } catch (err) {
    log.error('[service] could not leave the service definition for the command line:', err?.message ?? err)
    return false
  }
}

/**
 * The installed service while the app runs. `stop` asks the back end to shut down (`askStop`) before
 * the system stops the service, so the stop is clean on Windows too. Each answers false where this
 * build has no service installed; a failure is logged, never thrown.
 *
 * `hold` is "Stop Sharing and Quit": the system is told not to start the service again, at sign-in
 * either, and the back end stops, while the service stays installed (S-30). After it nothing here stops or
 * starts the service in this run, so the quit's update step cannot bring it back. `resume` is what
 * the next start of the app does: the system may start it again, and it is started.
 * @param {{ command: string[] | null, askStop: () => Promise<unknown>, control?: object, log?: Pick<Console, 'log' | 'error'> }} input
 */
function createLoginService({ command, askStop, control = require('./service-control.js'), log = console }) {
  const names = definitions().APP_SERVICE
  let held = false
  const installed = () => Boolean(command) && control.isInstalled({ names })
  const guarded = (name, step) => async () => {
    if (held || !installed()) return false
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
  const holdOff = guarded('hold', async () => {
    await control.holdService({ names, beforeStop: askStop })
    return true
  })
  const hold = async () => {
    const done = await holdOff()
    held ||= done
    return done
  }
  // The definition is brought in step with this build first: after an update it may still name the
  // version that was replaced, and starting that starts nothing.
  const resume = guarded('resume', async () => {
    reconcileService({ command, control, log })
    await control.resumeService({ names })
    return true
  })
  return { installed, stop, start, hold, resume, restart: async () => (await stop()) && start() }
}

/**
 * "Stop Sharing and Quit" (S-30): the back end stops and the service is held off, at sign-in too,
 * until the app is next opened. The app is marked quitting first, so a window that loses its back
 * end here starts no other. It quits whether or not the hold took: the failure is in the service's
 * log, and there is no window left to say it in. A second call while one runs does nothing.
 * @param {{ markQuitting: () => void, hold: () => Promise<unknown>, quit: () => void, log?: Pick<Console, 'error'> }} input
 */
function createStopSharingAndQuit({ markQuitting, hold, quit, log = console }) {
  let running = false
  return async () => {
    if (running) return
    running = true
    markQuitting()
    try {
      await hold()
    } catch (err) {
      log.error('[service] not held off:', err?.message ?? err)
    } finally {
      quit()
    }
  }
}

/**
 * The switch in settings. `host` moves the profile between the app's own back end and the service's
 * (worker-host.js), around the install and the removal given here. A build with no installed back
 * end to run has no service, and says so in `available`. Every answer carries the state as the
 * system has it after the call, which is what the switch then shows.
 * @param {{ command: string[] | null, host: { handToService: (service: { start: () => unknown, undo: () => unknown }) => Promise<{ ok: boolean, code?: string }>, takeFromService: (service: { remove: () => unknown }) => Promise<{ ok: boolean, code?: string }> }, control?: object }} input
 */
function createServiceSwitch({ command, host, control = require('./service-control.js') }) {
  const names = definitions().APP_SERVICE
  const status = () => {
    const available = Boolean(command)
    return { available, on: available && control.isInstalled({ names }) }
  }
  const remove = () => control.removeService({ names })
  /** @param {boolean} on */
  async function set(on) {
    const now = status()
    if (!now.available) return { ok: false, ...now }
    if (now.on === on) return { ok: true, ...now }
    const done = on
      ? await host.handToService({ start: () => control.installService({ names, command }), undo: remove })
      : await host.takeFromService({ remove })
    return { ...done, ...status() }
  }
  return { status, set }
}

/**
 * The quit's update step with the service in step (S-5): the service is stopped before the app is
 * swapped and started after, and one whose update this run already put in place is restarted, so it
 * never keeps running a version that is no longer installed. Null when the quit has nothing to wait
 * for. `getService` is asked only when there is an update, and the update goes ahead without it.
 *
 * Where the system swaps the build only once every process of the old one has ended
 * (`swapWaitsForExit`, an MSIX), a service started again here would keep the update from ever
 * installing. There it is held, and the next start of the app resumes it (S-42).
 * @param {{ staged: boolean, applied: boolean, swapWaitsForExit?: boolean, apply: () => Promise<unknown> | null | undefined, getService: () => { installed: () => boolean, stop: () => Promise<boolean>, start: () => Promise<boolean>, hold: () => Promise<boolean> }, log?: Pick<Console, 'error'> }} input
 * @returns {Promise<unknown> | null}
 */
function applyUpdateWithService({ staged, applied, swapWaitsForExit = false, apply, getService, log = console }) {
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
    if (swapWaitsForExit) {
      await service.hold()
      return apply()
    }
    await service.stop()
    try {
      await apply()
    } finally {
      await service.start()
    }
  })()
}

module.exports = { loadServiceModules, bareBinary, msixAliasPath, serviceCommand, reconcileService, leaveServiceDefinition, DEFINITION_RECORD, createLoginService, createStopSharingAndQuit, createServiceSwitch, applyUpdateWithService, MSIX_BACKEND_ALIAS }
