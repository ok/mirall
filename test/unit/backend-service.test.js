import test from 'brittle'
import fs from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { bareBinary, serviceCommand, serviceAction, reconcileService, msixAliasPath, APPIMAGE_BACKEND_ARG, MSIX_BACKEND_ALIAS } = require('../../src/main/backend-service.js')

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
  t.ok(appRun.includes('node_modules/bare-sidecar/prebuilds/linux-${ARCH}/bare'), 'bare-sidecar\'s own Linux build')
  t.ok(appRun.includes('src/worker/main.js'), 'the worker entry')
  t.ok(/exec "\$\{UNPACKED\}[^\n]*"\$@"/.test(appRun), 'exec, so the service manager sees the back end\'s own exit code')
})

test('no service for a build that is not installed', (t) => {
  t.is(serviceCommand({ ...mac, isPackaged: false }), null, 'a source checkout uses the prototype script')
  t.is(serviceCommand({ ...mac, installKind: 'unpacked' }), null, 'a packaged tree run from anywhere on Linux')
  t.is(serviceCommand({ ...mac, installKind: 'appimage', appImage: undefined }), null)
  t.is(serviceCommand({ ...mac, bare: null }), null, 'no bare found')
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

test('a start installs or removes on the lever, and otherwise keeps what is installed in step with this build', (t) => {
  const wanted = 'definition for this build'
  t.is(serviceAction({ lever: 'on', installed: null, wanted }), 'install')
  t.is(serviceAction({ lever: 'on', installed: wanted, wanted }), null, 'already as it should be')
  t.is(serviceAction({ lever: 'off', installed: wanted, wanted }), 'remove')
  t.is(serviceAction({ lever: 'off', installed: null, wanted }), null)
  t.is(serviceAction({ installed: null, wanted }), null, 'nothing is installed unasked')
  t.is(serviceAction({ installed: 'definition for the build before', wanted }), 'rewrite',
    'an update moved the back end (Windows) or the AppImage moved: the definition follows this build')
  t.is(serviceAction({ lever: 'on', installed: 'definition for the build before', wanted }), 'rewrite')
})

test('a failure to update the service is logged and never stops the app', (t) => {
  const errors = []
  const log = { log: () => {}, error: (...a) => errors.push(a.join(' ')) }
  const control = {
    compare: () => ({ installed: null, wanted: 'x' }),
    installService: () => { throw new Error('launchctl bootstrap failed') },
    removeService: () => {},
  }
  t.is(reconcileService({ command: ['/b'], lever: 'on', control, log }), null)
  t.ok(errors[0].includes('launchctl bootstrap failed'))
  t.is(reconcileService({ command: null, lever: 'on', control, log }), null, 'a source checkout ignores the lever')
  t.ok(errors[1].includes('not an installed build'))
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
