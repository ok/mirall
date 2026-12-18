import test from 'brittle'
import { headlessBootstrap, alreadyRunningExitCode, isInstalledRoot } from '../../src/worker/headless-args.js'
import { assembleRuntimeConfig } from '../../src/shared/core/runtime-config-sources.js'
import { defaultSettings } from '../../src/shared/core/settings-rules.js'

const pkg = { name: 'mirall', productName: 'Mirall', version: '1.2.3' }
const linux = { env: {}, platform: 'linux', homedir: '/home/ana', pkg }
const run = (argv, over = {}) => headlessBootstrap({ ...linux, argv, ...over })

test('no arguments open the desktop app\'s store, waiting for its key', (t) => {
  const { bootstrap } = run([])
  t.alike(bootstrap, {
    storage: '/home/ana/.config/Mirall/app-storage',
    appVersion: '1.2.3',
    upgradeKey: null,
    dev: true,
    verbose: undefined,
    logTimestamps: true,
  })
  t.absent('identityKEK' in bootstrap, 'no key: a client hands it over')
  t.absent('relaySeed' in bootstrap)
})

test('started from an installed app, the back end is that build: its version, channel and upgrade key', (t) => {
  const installedPkg = { ...pkg, version: '1.16.0-beta.2', upgrade: 'pear://abc' }
  const { bootstrap } = run([], { pkg: installedPkg, installed: true })
  t.is(bootstrap.dev, false, 'not the dev channel')
  t.is(bootstrap.appVersion, '1.16.0-beta.2')
  t.is(bootstrap.upgradeKey, 'pear://abc')
  t.is(run([], { installed: true }).bootstrap.upgradeKey, null, 'a build with no upgrade key has none')
  t.is(run([], { pkg: installedPkg }).bootstrap.upgradeKey, null, 'a source checkout never takes one')
  t.is(run(['--dev'], { installed: true }).refusal, 'an installed build has no test levers: --dev')
})

test('an installed build is told by where the entry lives', (t) => {
  t.ok(isInstalledRoot('/Applications/Mirall.app/Contents/Resources/app.asar.unpacked'))
  t.ok(isInstalledRoot('C:\\Program Files\\WindowsApps\\Mirall_1.16.0.0_x64__x\\app\\resources\\app.asar.unpacked\\'))
  t.ok(isInstalledRoot('/tmp/.mount_MirallX/resources/app.asar.unpacked'))
  t.absent(isInstalledRoot('/home/ana/Code/mirall-app'), 'a source checkout')
  t.absent(isInstalledRoot('/home/ana/app.asar.unpacked-copy'))
})

test('--storage names the data folder, and the store is inside it as the desktop app keeps it', (t) => {
  t.is(run(['--storage', '/tmp/p']).bootstrap.storage, '/tmp/p/app-storage')
  t.is(run(['--storage=/tmp/q']).bootstrap.storage, '/tmp/q/app-storage')
  const win = run(['--storage', 'D:\\data'], { platform: 'win32', homedir: 'C:\\Users\\ana' })
  t.is(win.bootstrap.storage, 'D:\\data\\app-storage')
})

test('verbosity: the flag, then MIRALL_VERBOSE, else the stored choice stands', (t) => {
  t.is(run(['--verbose']).bootstrap.verbose, true)
  t.is(run([], { env: { MIRALL_VERBOSE: '1' } }).bootstrap.verbose, true)
  t.is(run([], { env: { MIRALL_VERBOSE: '0' } }).bootstrap.verbose, undefined)
  const config = assembleRuntimeConfig({ bootstrap: run([]).bootstrap, settings: defaultSettings(), flags: {} })
  t.absent('verbose' in config, 'an unset verbose leaves the key to the lower sources')
})

test('the test levers need --dev', (t) => {
  t.is(run(['--dht-bootstrap', '127.0.0.1:1']).refusal, 'test levers need --dev')
  t.is(run(['--feature-flags', '{}']).refusal, 'test levers need --dev')
  t.is(run(['--runtime-config', '{}']).refusal, 'test levers need --dev')

  const { bootstrap } = run(['--dev', '--dht-bootstrap', '127.0.0.1:1, 127.0.0.1:2',
    '--feature-flags', '{"exampleFlag":true}', '--runtime-config', '{"downloadFolder":"/d","peerReadTimeoutMs":5}'])
  t.alike(bootstrap.dhtBootstrap, ['127.0.0.1:1', '127.0.0.1:2'])
  t.alike(bootstrap.featureFlags, { exampleFlag: true })
  t.is(bootstrap.downloadFolder, '/d')
  t.is(bootstrap.peerReadTimeoutMs, 5)
})

test('a runtime-config override cannot carry the store or a secret', (t) => {
  for (const key of ['storage', 'identityKEK', 'relaySeed', 'type']) {
    const { refusal } = run(['--dev', '--runtime-config', JSON.stringify({ [key]: 'x' })])
    t.is(refusal, `--runtime-config may not set ${key}`, key)
  }
  t.is(run(['--dev', '--runtime-config', '[1]']).refusal, '--runtime-config is not a JSON object')
  t.is(run(['--dev', '--feature-flags', 'nope']).refusal, '--feature-flags is not JSON')
})

test('an unknown flag, a positional or a flag without its value is refused with a reason', (t) => {
  t.is(run(['--bogus']).refusal, 'unknown_flag: bogus')
  t.is(run(['extra']).refusal, 'unknown_arg: extra')
  t.is(run(['--storage']).refusal, 'invalid_flag: storage')
  t.is(run(['--help']).refusal, 'help')
})

test('lines carry their time unless a journal collects them, which stamps them itself', (t) => {
  t.is(run([]).bootstrap.logTimestamps, true)
  t.is(run([], { env: { JOURNAL_STREAM: '8:12345' } }).bootstrap.logTimestamps, false)
})

test('--service marks a start by the login service, and only that start ends cleanly when the folder is taken', (t) => {
  t.is(run(['--service']).service, true)
  t.is(run([]).service, false)
  t.absent('service' in run(['--service']).bootstrap, 'it is not part of the runtime config')
  t.is(alreadyRunningExitCode({ service: true }), 0, 'the service manager reads 0 as done, not as a crash to restart')
  t.is(alreadyRunningExitCode({ service: false }), 73, 'a terminal and the app keep "already running"')
})

test('only the login service keeps the key in the system store; a checkout keeps none unless told to', (t) => {
  t.is(run(['--service'], { installed: true }).keyStore, 'system')
  t.is(run([], { installed: true }).keyStore, null, 'an installed back end started any other way leaves the store alone')
  t.is(run(['--service']).keyStore, null, 'and so does a checkout\'s service')
  t.is(run([]).keyStore, null, 'a checkout never touches the item an installed app wrote')
  t.is(run(['--dev', '--key-store', 'file']).keyStore, 'file')
  t.is(run(['--dev', '--key-store', 'system']).keyStore, 'system')
  t.absent('keyStore' in run(['--dev', '--key-store', 'file']).bootstrap, 'it is not part of the runtime config')
  t.is(run(['--key-store', 'file']).refusal, 'test levers need --dev')
  t.is(run(['--dev', '--key-store', 'memory']).refusal, '--key-store is system or file')
  t.is(run(['--dev', '--key-store', 'file'], { installed: true }).refusal, 'an installed build has no test levers: --dev')
})
