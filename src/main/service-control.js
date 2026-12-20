// Installs, removes and reads a login service on this system, for this user, with the system's own
// tools run by full path: launchd on macOS, systemd's user manager on Linux, the Task Scheduler on
// Windows. Plain Node, no Electron, so the service prototype script uses the same mechanics as the
// app (src/main/backend-service.js). What each definition says is src/shared/core/service-definitions.js.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync, execFile } = require('child_process')

/** @typedef {import('../shared/core/service-definitions.js').ServiceNames} ServiceNames */

let defs = null
let acl = null
const definitions = () => (defs ??= require('../shared/core/service-definitions.js'))
const ownerAcl = () => (acl ??= require('../shared/core/owner-acl.js'))

// Loads what this module otherwise loads at first use. The app calls it at boot: a first load that
// falls into the updater's noAsar window cannot be read from the app's archive (updater.js).
function loadLazyModules() {
  definitions()
  ownerAcl()
}

const LAUNCHCTL = '/bin/launchctl'
// systemctl sits in /usr/bin on a merged /usr and in /bin on an older Debian.
const SYSTEMCTL_PATHS = ['/usr/bin/systemctl', '/bin/systemctl']
const systemctl = () => SYSTEMCTL_PATHS.find((p) => fs.existsSync(p)) || SYSTEMCTL_PATHS[0]
const windowsTool = (name) => ownerAcl().systemTool(process.env.SystemRoot, name)

/** @param {string} file @param {string[]} args @param {{ quiet?: boolean }} [opts] */
function run(file, args, { quiet = false } = {}) {
  try {
    return execFileSync(file, args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  } catch (err) {
    if (quiet) return null
    const detail = (err.stderr || err.message || '').toString().trim()
    throw new Error(`${path.basename(file)} ${args[0]} failed: ${detail}`)
  }
}

/** @param {string} file @param {string | Buffer} content */
function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

const launchdTarget = () => `gui/${os.userInfo().uid}`
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

// launchd unloads a service after `bootout` returns, and a `bootstrap` that arrives before it is gone
// fails with an input/output error, so the removal is waited out. bootout sends SIGTERM: a clean stop.
/** @param {ServiceNames} names */
function launchdRemove(names) {
  const service = `${launchdTarget()}/${names.label}`
  run(LAUNCHCTL, ['bootout', service], { quiet: true })
  for (let i = 0; i < 100 && run(LAUNCHCTL, ['print', service], { quiet: true }) !== null; i++) sleep(100)
}

// The Task Scheduler reads its XML as UTF-16 with a byte order mark.
const utf16 = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])

/** @param {string} file @returns {string | null} */
function readDefinition(file) {
  let raw
  try { raw = fs.readFileSync(file) } catch { return null }
  if (raw[0] === 0xff && raw[1] === 0xfe) return raw.subarray(2).toString('utf16le')
  return raw.toString('utf-8')
}

const systems = {
  darwin: {
    definition: ({ names, command, files }) => definitions().launchdPlist({ names, command, logFile: files.logFile }),
    install({ names, files, text }) {
      write(files.definition, text)
      launchdRemove(names)
      // launchd remembers a service it was told to hold off beyond the definition's removal, and
      // refuses to load one it holds off.
      run(LAUNCHCTL, ['enable', `${launchdTarget()}/${names.label}`], { quiet: true })
      run(LAUNCHCTL, ['bootstrap', launchdTarget(), files.definition])
    },
    remove({ names, files }) {
      launchdRemove(names)
      fs.rmSync(files.definition, { force: true })
    },
  },
  linux: {
    definition: ({ names, command }) => definitions().systemdUnit({ names, command }),
    install({ names, files, text }) {
      write(files.definition, text)
      run(systemctl(), ['--user', 'daemon-reload'])
      // restart, not start: a rewritten unit takes effect now, on a running service too.
      run(systemctl(), ['--user', 'enable', names.unit])
      run(systemctl(), ['--user', 'restart', names.unit])
    },
    remove({ names, files }) {
      run(systemctl(), ['--user', 'disable', '--now', names.unit], { quiet: true })
      fs.rmSync(files.definition, { force: true })
      run(systemctl(), ['--user', 'daemon-reload'], { quiet: true })
    },
  },
  win32: {
    // The account by its SID, the account itself: in an SSH session USERDOMAIN names the workgroup.
    definition({ names, command }) {
      const userId = ownerAcl().sidFrom(run(windowsTool('whoami.exe'), ownerAcl().WHOAMI_ARGS))
      if (!userId) throw new Error('whoami named no SID')
      return definitions().windowsTaskXml({ names, userId, command })
    },
    install({ names, files, text }) {
      write(files.definition, utf16(text))
      run(windowsTool('schtasks.exe'), ['/Create', '/TN', names.task, '/XML', files.definition, '/F'])
      run(windowsTool('schtasks.exe'), ['/Run', '/TN', names.task])
    },
    // Disabled first, so the minute's repetition cannot start it again; /End stops the back end by
    // ending its process, which is no clean shutdown.
    remove({ names, files }) {
      run(windowsTool('schtasks.exe'), ['/Change', '/TN', names.task, '/DISABLE'], { quiet: true })
      run(windowsTool('schtasks.exe'), ['/End', '/TN', names.task], { quiet: true })
      run(windowsTool('schtasks.exe'), ['/Delete', '/TN', names.task, '/F'], { quiet: true })
      fs.rmSync(path.dirname(files.definition), { recursive: true, force: true })
    },
  },
}

/** @param {string} platform */
function systemFor(platform) {
  const system = systems[platform]
  if (!system) throw new Error(`no login service on ${platform}`)
  return system
}

/** @param {{ names: ServiceNames, platform?: string, homedir?: string, env?: Record<string, string | undefined> }} input */
function filesFor({ names, platform = process.platform, homedir = os.homedir(), env = process.env }) {
  return definitions().serviceFiles({ names, platform, homedir, env })
}

// The definition text this command would be installed with, and what is installed now (null when
// nothing is). The two differ after an update moved the back end (S-21) or the data folder moved.
/** @param {{ names: ServiceNames, command: string[], platform?: string }} input */
function compare({ names, command, platform = process.platform }) {
  const files = filesFor({ names, platform })
  const wanted = systemFor(platform).definition({ names, command, files })
  return { files, wanted, installed: readDefinition(files.definition) }
}

// What the command line needs to install this service itself: the system, the service's names, where
// its definition goes and the text to put there. The command line works out no path of its own.
/** @param {{ names: ServiceNames, command: string[], platform?: string }} input */
function definitionRecord({ names, command, platform = process.platform }) {
  const { files, wanted } = compare({ names, command, platform })
  return { v: 1, system: platform, label: names.label, unit: names.unit, task: names.task, file: files.definition, text: wanted }
}

/** @param {{ names: ServiceNames, command: string[], platform?: string }} input */
function installService({ names, command, platform = process.platform }) {
  const { files, wanted } = compare({ names, command, platform })
  systemFor(platform).install({ names, files, text: wanted })
  return files
}

/** @param {{ names: ServiceNames, platform?: string }} input */
function removeService({ names, platform = process.platform }) {
  systemFor(platform).remove({ names, files: filesFor({ names, platform }) })
}

// A stop waits for a back end's shutdown, so stopping and starting never block the caller's process.
// Resolves with the tool's output, or null when it failed: stopping what is not running fails.
/** @param {string} file @param {string[]} args @returns {Promise<string | null>} */
function attempt(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf-8', windowsHide: true }, (err, stdout) => resolve(err ? null : stdout))
  })
}

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })
// A little over the 30 s each definition gives its back end to stop in.
const LAUNCHD_GONE_MS = 35000

// What stops and starts an installed service where it stands. A stop is the system's own: SIGTERM
// and a wait on macOS and Linux, the end of the process on Windows, where the caller asks the back
// end to shut down first (S-17).
//
// `hold` stops it and keeps the system from starting it again, at the next sign-in as on Windows
// within the minute, while the definition stays installed; `resume` undoes that and starts it. A
// hold tells the system first, then runs `beforeStop` (the caller's request to the back end to shut
// down), then stops it, so nothing starts it again while it shuts down.
const switches = {
  darwin: {
    async stop({ names }, ask = attempt) {
      const service = `${launchdTarget()}/${names.label}`
      await ask(LAUNCHCTL, ['bootout', service])
      for (let waited = 0; waited < LAUNCHD_GONE_MS && await ask(LAUNCHCTL, ['print', service]) !== null; waited += 100) await pause(100)
    },
    start: ({ files }, ask = attempt) => ask(LAUNCHCTL, ['bootstrap', launchdTarget(), files.definition]),
    async hold(service, ask, beforeStop) {
      await ask(LAUNCHCTL, ['disable', `${launchdTarget()}/${service.names.label}`])
      await beforeStop()
      await switches.darwin.stop(service, ask)
    },
    // A job still loaded, whose back end ended cleanly, refuses a second bootstrap and is not
    // restarted by launchd: it is started where it stands.
    async resume(service, ask) {
      const target = `${launchdTarget()}/${service.names.label}`
      await ask(LAUNCHCTL, ['enable', target])
      if (await switches.darwin.start(service, ask) === null) await ask(LAUNCHCTL, ['kickstart', target])
    },
  },
  linux: {
    stop: ({ names }, ask = attempt) => ask(systemctl(), ['--user', 'stop', names.unit]),
    start: ({ names }, ask = attempt) => ask(systemctl(), ['--user', 'start', names.unit]),
    async hold(service, ask, beforeStop) {
      await ask(systemctl(), ['--user', 'disable', service.names.unit])
      await beforeStop()
      await switches.linux.stop(service, ask)
    },
    async resume(service, ask) {
      await ask(systemctl(), ['--user', 'enable', service.names.unit])
      await switches.linux.start(service, ask)
    },
  },
  win32: {
    stop: ({ names }, ask = attempt) => ask(windowsTool('schtasks.exe'), ['/End', '/TN', names.task]),
    start: ({ names }, ask = attempt) => ask(windowsTool('schtasks.exe'), ['/Run', '/TN', names.task]),
    async hold(service, ask, beforeStop) {
      await ask(windowsTool('schtasks.exe'), ['/Change', '/TN', service.names.task, '/DISABLE'])
      await beforeStop()
      await switches.win32.stop(service, ask)
    },
    async resume(service, ask) {
      await ask(windowsTool('schtasks.exe'), ['/Change', '/TN', service.names.task, '/ENABLE'])
      await switches.win32.start(service, ask)
    },
  },
}

/** @param {{ names: ServiceNames, platform?: string }} input */
async function stopService({ names, platform = process.platform }) {
  systemFor(platform)
  await switches[platform].stop({ names })
}

/** Whether the system took the start. @param {{ names: ServiceNames, platform?: string }} input */
async function startService({ names, platform = process.platform }) {
  systemFor(platform)
  return await switches[platform].start({ names, files: filesFor({ names, platform }) }) !== null
}

/**
 * Stops the service and holds it off until `resumeService`. `ask` runs one system tool;
 * `beforeStop` runs once the system holds the service off and before it stops it.
 * @param {{ names: ServiceNames, platform?: string, ask?: typeof attempt, beforeStop?: () => Promise<unknown> }} input
 */
async function holdService({ names, platform = process.platform, ask = attempt, beforeStop = async () => {} }) {
  systemFor(platform)
  await switches[platform].hold({ names, files: filesFor({ names, platform }) }, ask, beforeStop)
}

/**
 * Lets the system start the service again and starts it. A service that was never held off and is
 * running is left as it is: each tool refuses what is already so.
 * @param {{ names: ServiceNames, platform?: string, ask?: typeof attempt }} input
 */
async function resumeService({ names, platform = process.platform, ask = attempt }) {
  systemFor(platform)
  await switches[platform].resume({ names, files: filesFor({ names, platform }) }, ask)
}

/** @param {{ names: ServiceNames, platform?: string }} input */
function isInstalled({ names, platform = process.platform }) {
  return fs.existsSync(filesFor({ names, platform }).definition)
}

/** @param {{ names: ServiceNames, platform?: string }} input */
function serviceStatus({ names, platform = process.platform }) {
  if (platform === 'darwin') return run(LAUNCHCTL, ['print', `${launchdTarget()}/${names.label}`], { quiet: true })
  if (platform === 'linux') return run(systemctl(), ['--user', 'status', names.unit, '--no-pager'], { quiet: true })
  return run(windowsTool('schtasks.exe'), ['/Query', '/TN', names.task, '/V', '/FO', 'LIST'], { quiet: true })
}

module.exports = { loadLazyModules, installService, removeService, stopService, startService, holdService, resumeService, isInstalled, serviceStatus, compare, definitionRecord, readDefinition }
