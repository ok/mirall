import test from 'brittle'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { bareBinary, serviceCommand, reconcileService, leaveServiceDefinition, DEFINITION_RECORD, createLoginService, createStopSharingAndQuit, createServiceSwitch, applyUpdateWithService, msixAliasPath, MSIX_BACKEND_ALIAS } = require('../../src/main/backend-service.js')
const { APPIMAGE_BACKEND_ARG } = require('../../src/shared/core/service-definitions.js')
const { packagedBackEndName } = require('../../src/shared/core/back-end-program.js')

// The installed app's login service: the command it runs for each kind of install, and what a start
// of the app does with it. Installing on a real system is checked by hand on a packaged build.

const MAC_RES = '/Applications/Mirall.app/Contents/Resources'
const mac = {
  isPackaged: true,
  installKind: 'none',
  bare: `${MAC_RES}/app.asar/node_modules/bare-sidecar/prebuilds/darwin-universal/bare`,
  entry: `${MAC_RES}/app.asar/src/worker/main.js`,
  dataDir: '/Users/ana/Library/Application Support/Mirall',
}

test('an installed app\'s service runs its own back end from the unpacked tree, on the app\'s data folder', (t) => {
  t.alike(serviceCommand(mac), [
    `${MAC_RES}/app.asar.unpacked/node_modules/bare-sidecar/prebuilds/darwin-universal/bare`,
    `${MAC_RES}/app.asar.unpacked/src/worker/main.js`,
    '--storage', mac.dataDir, '--service',
  ], 'paths into the archive become real files the system can run')
})

const WIN_APP = 'C:\\Program Files\\WindowsApps\\Mirall.Mirall_1.16.0.125_x64__5mzs17dyxby3c\\app\\resources'
const LOCAL = 'C:\\Users\\ana\\AppData\\Local'

test('an MSIX\'s service starts the back end through the package\'s alias, which Windows lets it run', (t) => {
  const alias = msixAliasPath({ windowsStore: true, localAppData: LOCAL })
  t.is(alias, `${LOCAL}\\Microsoft\\WindowsApps\\${MSIX_BACKEND_ALIAS}`)
  const cmd = serviceCommand({
    isPackaged: true,
    installKind: 'none',
    msixAlias: alias,
    bare: `${WIN_APP}\\app.asar\\node_modules\\bare-sidecar\\prebuilds\\win32-x64\\bare.exe`,
    entry: `${WIN_APP}\\app.asar\\src\\worker\\main.js`,
    dataDir: 'C:\\Users\\ana\\AppData\\Roaming\\Mirall',
  })
  t.alike(cmd, [alias, `${WIN_APP}\\app.asar.unpacked\\src\\worker\\main.js`, '--storage', 'C:\\Users\\ana\\AppData\\Roaming\\Mirall', '--service'],
    'the entry still carries the version, so an update rewrites the task')
})

test('only an MSIX has the alias', (t) => {
  t.is(msixAliasPath({ windowsStore: false, localAppData: LOCAL }), null)
  t.is(msixAliasPath({ windowsStore: undefined, localAppData: LOCAL }), null, 'macOS and Linux')
  t.is(msixAliasPath({ windowsStore: true, localAppData: undefined }), null, 'no local app data folder')
})

test('an AppImage\'s service runs the AppImage, whose launcher starts the back end from its mount', (t) => {
  const cmd = serviceCommand({ ...mac, installKind: 'appimage', appImage: '/home/ana/Apps/Mirall.AppImage', dataDir: '/home/ana/.config/Mirall' })
  t.alike(cmd, ['/home/ana/Apps/Mirall.AppImage', APPIMAGE_BACKEND_ARG, '--storage', '/home/ana/.config/Mirall', '--service'])
})

test('AppRun starts the back end where the packaged tree keeps it', (t) => {
  const appRun = fs.readFileSync(new URL('../../resources/linux/AppRun', import.meta.url), 'utf8')
  t.ok(appRun.includes(`"\${1:-}" = "${APPIMAGE_BACKEND_ARG}"`), 'the first argument the service passes')
  t.ok(appRun.includes('resources/app.asar.unpacked'), 'the unpacked tree')
  t.ok(appRun.includes(`node_modules/bare-sidecar/prebuilds/linux-\${ARCH}/${packagedBackEndName('linux')}" `), 'bare-sidecar\'s own Linux build, under the name the package gives it')
  t.ok(appRun.includes('src/worker/main.js'), 'the worker entry')
})

test('no service for a build that is not installed', (t) => {
  t.is(serviceCommand({ ...mac, isPackaged: false }), null, 'a source checkout uses the prototype script')
  t.is(serviceCommand({ ...mac, installKind: 'unpacked' }), null, 'a packaged tree run from anywhere on Linux')
  t.is(serviceCommand({ ...mac, installKind: 'appimage', appImage: undefined }), null)
  t.is(serviceCommand({ ...mac, bare: null }), null, 'no bare found')
  t.is(serviceCommand({ ...mac, dataDirNamed: true }), null, 'a data folder named with --storage is a test profile, and the one service per user is not its')
})

test('bare is found by bare-sidecar\'s own rule: this processor, then macOS\'s universal build', (t) => {
  const has = (...files) => (file) => files.includes(file)
  t.is(bareBinary({ root: '/r', platform: 'darwin', arch: 'arm64', exists: has('/r/prebuilds/darwin-universal/bare') }),
    '/r/prebuilds/darwin-universal/bare', 'a packaged Mac app keeps only the universal build')
  t.is(bareBinary({ root: '/r', platform: 'darwin', arch: 'arm64', exists: has('/r/prebuilds/darwin-arm64/bare', '/r/prebuilds/darwin-universal/bare') }),
    '/r/prebuilds/darwin-arm64/bare')
  t.is(bareBinary({ root: 'C:\\r', platform: 'win32', arch: 'x64', exists: has('C:\\r\\prebuilds\\win32-x64\\bare.exe') }),
    'C:\\r\\prebuilds\\win32-x64\\bare.exe')
  t.is(bareBinary({ root: '/r', platform: 'linux', arch: 'x64', exists: () => false }), null)
})

// Activity Monitor and `ps` show the program's file name, so a packaged build names it after Mirall.
test('a packaged build\'s back end is found under Mirall\'s name, a source checkout\'s under the published one', (t) => {
  const has = (...files) => (file) => files.includes(file)
  t.is(packagedBackEndName('darwin'), 'Mirall Back End')
  t.is(packagedBackEndName('linux'), 'mirall-backend')
  t.is(packagedBackEndName('win32'), null, 'Windows names the file in its manifest and keeps it')
  t.is(bareBinary({ root: '/r', platform: 'darwin', arch: 'arm64', exists: has('/r/prebuilds/darwin-universal/Mirall Back End') }),
    '/r/prebuilds/darwin-universal/Mirall Back End')
  t.is(bareBinary({ root: '/r', platform: 'linux', arch: 'x64', exists: has('/r/prebuilds/linux-x64/mirall-backend') }),
    '/r/prebuilds/linux-x64/mirall-backend')
  t.is(bareBinary({ root: '/r', platform: 'linux', arch: 'x64', exists: has('/r/prebuilds/linux-x64/mirall-backend', '/r/prebuilds/linux-x64/bare') }),
    '/r/prebuilds/linux-x64/mirall-backend', 'the packaged name wins')
  t.is(bareBinary({ root: '/r', platform: 'linux', arch: 'x64', exists: has('/r/prebuilds/linux-x64/bare') }), '/r/prebuilds/linux-x64/bare')
})

test('a start never turns the service on or off, and a failure to rewrite it is logged and never stops the app', (t) => {
  const errors = []
  const log = { log: () => {}, error: (...a) => errors.push(a.join(' ')) }
  const calls = []
  const control = (installed) => ({
    compare: () => ({ installed, wanted: 'new' }),
    installService: () => { calls.push('install'); throw new Error('launchctl bootstrap failed') },
    removeService: () => calls.push('remove'),
  })
  t.is(reconcileService({ command: ['/b'], control: control(null), log }), null, 'nothing is installed unasked')
  t.is(reconcileService({ command: ['/b'], control: control('new'), log }), null, 'already as it should be')
  t.is(reconcileService({ command: null, control: control('old'), log }), null, 'a source checkout leaves an installed app\'s service alone')
  t.alike(calls, [])
  t.is(reconcileService({ command: ['/b'], control: control('old'), log }), null)
  t.ok(errors[0].includes('launchctl bootstrap failed'))
})

test('a start that finds the definition out of date rewrites it with this build\'s command', (t) => {
  const calls = []
  const control = {
    compare: () => ({ installed: 'old', wanted: 'new' }),
    installService: ({ command }) => calls.push(['install', command]),
    removeService: () => calls.push(['remove']),
  }
  t.is(reconcileService({ command: ['/new/bare'], control, log: { log: () => {}, error: () => {} } }), 'rewrite')
  t.alike(calls, [['install', ['/new/bare']]])
})

const quiet = { log: () => {}, error: () => {} }

test('a start leaves the definition this build would install beside the data, for the command line', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirall-definition-'))
  t.teardown(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const record = { v: 1, system: 'linux', label: 'app.mirall.backend', unit: 'mirall-backend.service', task: 'Mirall Back End', file: '/home/ana/.config/systemd/user/mirall-backend.service', text: '[Unit]' }
  const asked = []
  const control = { definitionRecord: (input) => { asked.push(input); return record } }
  const file = path.join(dataDir, DEFINITION_RECORD)

  t.is(leaveServiceDefinition({ command: ['/opt/Mirall/bare', 'main.js'], dataDir, control, log: quiet }), true)
  t.alike(JSON.parse(fs.readFileSync(file, 'utf-8')), record)
  t.alike(asked[0].command, ['/opt/Mirall/bare', 'main.js'])
  t.is(asked[0].names.unit, 'mirall-backend.service', 'the installed app\'s own service, never the prototype\'s')
  if (process.platform !== 'win32') t.is(fs.statSync(file).mode & 0o777, 0o600, 'readable by its owner only')
  t.alike(fs.readdirSync(dataDir), [DEFINITION_RECORD], 'no partial file is left behind')

  t.is(leaveServiceDefinition({ command: null, dataDir, control, log: quiet }), false)
  t.absent(fs.existsSync(file), 'a build with nothing to run takes an earlier build\'s record away')
})

test('a definition that cannot be worked out or written is logged and never stops the app', (t) => {
  const errors = []
  const log = { log: () => {}, error: (...a) => errors.push(a.join(' ')) }
  const control = { definitionRecord: () => { throw new Error('whoami named no SID') } }
  t.is(leaveServiceDefinition({ command: ['/b'], dataDir: os.tmpdir(), control, log }), false)
  t.ok(errors[0].includes('whoami named no SID'))
})

function recordedControl(calls, { installed = true, starts = true, definition = 'current' } = {}) {
  return {
    isInstalled: () => installed,
    compare: () => ({ installed: installed ? definition : null, wanted: 'current' }),
    installService: () => { calls.push('rewrite') },
    stopService: async () => { calls.push('stop') },
    startService: async () => { calls.push('start'); return starts },
    holdService: async ({ beforeStop }) => { calls.push('hold'); await beforeStop() },
    resumeService: async () => { calls.push('resume') },
  }
}

test('restarting the service asks its back end to shut down, then stops and starts it', async (t) => {
  const calls = []
  const service = createLoginService({ command: ['/b'], askStop: async () => { calls.push('ask') }, control: recordedControl(calls), log: quiet })
  t.is(await service.restart(), true)
  t.alike(calls, ['ask', 'stop', 'start'], 'the clean stop comes before the system\'s')
})

test('with no service installed, or no installed build, nothing is stopped or started', async (t) => {
  const calls = []
  const ask = async () => { calls.push('ask') }
  t.is(await createLoginService({ command: ['/b'], askStop: ask, control: recordedControl(calls, { installed: false }), log: quiet }).restart(), false)
  t.is(await createLoginService({ command: null, askStop: ask, control: recordedControl(calls), log: quiet }).restart(), false, 'a source checkout leaves an installed app\'s service alone')
  t.alike(calls, [])
})

test('a service that could not be started, or a tool that threw, is reported as not restarted', async (t) => {
  const errors = []
  const log = { log: () => {}, error: (...a) => errors.push(a.join(' ')) }
  t.is(await createLoginService({ command: ['/b'], askStop: async () => {}, control: recordedControl([], { starts: false }), log }).restart(), false)
  const throwing = { isInstalled: () => true, stopService: async () => { throw new Error('no systemctl') }, startService: async () => true }
  t.is(await createLoginService({ command: ['/b'], askStop: async () => {}, control: throwing, log }).restart(), false)
  t.ok(errors[0].includes('no systemctl'))
})

function quitService(calls, { installed = true } = {}) {
  return { installed: () => installed, stop: async () => { calls.push('stop'); return true }, start: async () => { calls.push('start'); return true } }
}

test('an update applied at quit happens between the service\'s stop and its start', async (t) => {
  const calls = []
  const apply = () => { calls.push('apply'); return Promise.resolve() }
  await applyUpdateWithService({ staged: true, applied: false, apply, getService: () => quitService(calls), log: quiet })
  t.alike(calls, ['stop', 'apply', 'start'])
})

test('an update this run already put in place restarts the service at quit', async (t) => {
  const calls = []
  await applyUpdateWithService({ staged: false, applied: true, apply: () => null, getService: () => quitService(calls), log: quiet })
  t.alike(calls, ['stop', 'start'])
})

test('the service is started again when the update fails, and the failure is the quit step\'s', async (t) => {
  const calls = []
  const pending = applyUpdateWithService({ staged: true, applied: false, apply: () => Promise.reject(new Error('swap failed')), getService: () => quitService(calls), log: quiet })
  await t.exception(pending, /swap failed/)
  t.alike(calls, ['stop', 'start'])
})

// Windows swaps the package only once every process of the old one has ended, so a service started
// again at quit keeps the update from ever installing. The next start of the app resumes it.
test('REGRESSION (FIX-819: where the swap waits for the old build to end, the quit holds the service and never starts it)', async (t) => {
  for (const update of [{ staged: true, applied: false }, { staged: false, applied: true }]) {
    const calls = []
    const service = { ...quitService(calls), hold: async () => { calls.push('hold'); return true } }
    const apply = () => { calls.push('apply'); return Promise.resolve() }
    await applyUpdateWithService({ ...update, swapWaitsForExit: true, apply, getService: () => service, log: quiet })
    t.alike(calls, ['hold', 'apply'], JSON.stringify(update))
  }
  const calls = []
  const service = { ...quitService(calls), hold: async () => { calls.push('hold'); return true } }
  const failing = applyUpdateWithService({ staged: true, applied: false, swapWaitsForExit: true, apply: () => Promise.reject(new Error('add failed')), getService: () => service, log: quiet })
  await t.exception(failing, /add failed/)
  t.alike(calls, ['hold'], 'a failed hand-over leaves it held too: the next start resumes it either way')
})

test('a quit with no update, or no service, leaves the service alone', async (t) => {
  const calls = []
  const getService = () => quitService(calls)
  t.is(applyUpdateWithService({ staged: false, applied: false, apply: () => null, getService, log: quiet }), null, 'nothing defers the quit')
  const pending = applyUpdateWithService({ staged: true, applied: false, apply: () => Promise.resolve('swapped'), getService: () => quitService(calls, { installed: false }), log: quiet })
  t.is(await pending, 'swapped')
  const unreadable = applyUpdateWithService({ staged: true, applied: false, apply: () => Promise.resolve('swapped'), getService: () => { throw new Error('no bare') }, log: quiet })
  t.is(await unreadable, 'swapped', 'a service that cannot be read never costs the update')
  t.alike(calls, [])
})

// A system whose service is installed or not, and a host that records what it was asked to do and
// runs the steps it was given, as the worker host does.
function switchRig({ installed = false, comesUp = true } = {}) {
  const calls = []
  const state = { installed }
  const control = {
    isInstalled: () => state.installed,
    installService: ({ command }) => { calls.push(['install', command]); state.installed = true },
    removeService: () => { calls.push(['remove']); state.installed = false },
  }
  const host = {
    async handToService({ start, undo }) {
      calls.push(['hand to service'])
      await start()
      if (comesUp) return { ok: true }
      await undo()
      return { ok: false, code: 'SERVICE_NOT_STARTED' }
    },
    async takeFromService({ remove }) {
      calls.push(['take from service'])
      await remove()
      return { ok: true }
    },
  }
  return { calls, control, host }
}

test('the switch is on exactly when the service is installed, and a build with nothing to run has none', async (t) => {
  const off = switchRig()
  t.alike(createServiceSwitch({ command: ['/b'], ...off }).status(), { available: true, on: false })
  t.alike(createServiceSwitch({ command: ['/b'], ...switchRig({ installed: true }) }).status(), { available: true, on: true })
  const checkout = switchRig({ installed: true })
  const none = createServiceSwitch({ command: null, ...checkout })
  t.alike(none.status(), { available: false, on: false }, 'an installed app\'s service is not this checkout\'s')
  t.alike(await none.set(true), { ok: false, available: false, on: false })
  t.alike(checkout.calls, [])
})

test('turning the switch on installs the service inside the hand-over, and off removes it inside the take-back', async (t) => {
  const rig = switchRig()
  const service = createServiceSwitch({ command: ['/b'], ...rig })
  t.alike(await service.set(true), { ok: true, available: true, on: true })
  t.alike(await service.set(true), { ok: true, available: true, on: true }, 'already on')
  t.alike(await service.set(false), { ok: true, available: true, on: false })
  t.alike(rig.calls, [['hand to service'], ['install', ['/b']], ['take from service'], ['remove']])
})

test('a service that did not come up is removed again, and the switch answers off with the reason', async (t) => {
  const rig = switchRig({ comesUp: false })
  t.alike(await createServiceSwitch({ command: ['/b'], ...rig }).set(true), { ok: false, code: 'SERVICE_NOT_STARTED', available: true, on: false })
  t.alike(rig.calls.at(-1), ['remove'])
})

test('holding the service tells the system first, asks its back end to shut down, and nothing stops or starts it afterwards in this run', async (t) => {
  const calls = []
  const service = createLoginService({ command: ['/b'], askStop: async () => { calls.push('ask') }, control: recordedControl(calls), log: quiet })
  t.is(await service.hold(), true)
  t.alike(calls, ['hold', 'ask'], 'the system holds it off before the back end is asked, so nothing starts it in between')
  t.is(await service.start(), false, 'the quit that follows does not start it again')
  t.is(await service.restart(), false)
  t.alike(calls, ['hold', 'ask'])
})

test('the quit\'s update step leaves a held service off', async (t) => {
  const calls = []
  const service = createLoginService({ command: ['/b'], askStop: async () => {}, control: recordedControl(calls), log: quiet })
  await service.hold()
  await applyUpdateWithService({ staged: true, applied: false, apply: async () => { calls.push('apply') }, getService: () => service, log: quiet })
  t.alike(calls, ['hold', 'apply'])
})

// On Windows the definition names the installed version's folder, which an update moves away.
test('REGRESSION (FIX-817: a resume after an update started the old version\'s definition): a resume rewrites a stale definition before it starts the service', async (t) => {
  const calls = []
  const stale = createLoginService({ command: ['/b'], askStop: async () => {}, control: recordedControl(calls, { definition: 'previous version' }), log: quiet })
  t.is(await stale.resume(), true)
  t.alike(calls, ['rewrite', 'resume'])
})

test('resuming lets the system start the service again; with none installed nothing is held or resumed', async (t) => {
  const calls = []
  const service = createLoginService({ command: ['/b'], askStop: async () => {}, control: recordedControl(calls), log: quiet })
  t.is(await service.resume(), true)
  t.alike(calls, ['resume'])
  const none = createLoginService({ command: ['/b'], askStop: async () => { calls.push('ask') }, control: recordedControl(calls, { installed: false }), log: quiet })
  t.is(await none.hold(), false)
  t.is(await none.resume(), false)
  t.alike(calls, ['resume'])
})

test('"Stop Sharing and Quit" marks the app quitting, holds the service, then quits; once, and also when the hold fails', async (t) => {
  const calls = []
  const stop = createStopSharingAndQuit({
    markQuitting: () => calls.push('quitting'),
    hold: async () => { calls.push('hold'); await new Promise((r) => setTimeout(r, 5)) },
    quit: () => calls.push('quit'),
  })
  await Promise.all([stop(), stop()])
  t.alike(calls, ['quitting', 'hold', 'quit'], 'a second click while it runs does nothing')

  const failed = []
  const failing = createStopSharingAndQuit({ markQuitting: () => {}, hold: async () => { throw new Error('no service manager') }, quit: () => failed.push('quit'), log: { error: (...line) => failed.push(line.join(' ')) } })
  await failing()
  t.alike(failed, ['[service] not held off: no service manager', 'quit'], 'it is logged, and the app quits all the same')
})
