import test from 'brittle'
import fs from 'fs'
import crypto from 'crypto'
import os from 'os'
import path from 'path'
import { FuseV1Options, FuseVersion } from '@electron/fuses'
import { loadConfig } from '../helpers/forge-config.js'
import { matchesIntegrity, lockedTarball } from '../../scripts/build/install-target-keyring.mjs'

test('REGRESSION (MIR-54: the packaged binary could run as a generic Node): packaged builds flip the fuses', (t) => {
  const fuses = loadConfig().plugins.find((p) => p.name === '@electron-forge/plugin-fuses')
  t.ok(fuses, 'the fuses plugin is configured')
  t.is(fuses?.config.version, FuseVersion.V1)
  t.is(fuses?.config[FuseV1Options.RunAsNode], false)
  t.is(fuses?.config[FuseV1Options.EnableNodeOptionsEnvironmentVariable], false)
  t.is(fuses?.config[FuseV1Options.EnableNodeCliInspectArguments], false)
  t.is(fuses?.config[FuseV1Options.EnableEmbeddedAsarIntegrityValidation], true)
  t.is(fuses?.config[FuseV1Options.OnlyLoadAppFromAsar], true)
})

test('a rig build keeps --inspect and nothing else', (t) => {
  const fuses = loadConfig({ UPGRADE_KEY: 'none', MIRALL_RIG_BUILD: '1' }).plugins.find((p) => p.name === '@electron-forge/plugin-fuses')
  t.is(fuses?.config[FuseV1Options.EnableNodeCliInspectArguments], true)
  t.is(fuses?.config[FuseV1Options.RunAsNode], false)
  t.is(fuses?.config[FuseV1Options.EnableNodeOptionsEnvironmentVariable], false)
  t.is(fuses?.config[FuseV1Options.EnableEmbeddedAsarIntegrityValidation], true)
  t.is(fuses?.config[FuseV1Options.OnlyLoadAppFromAsar], true)
})

test('the worker can read feature-flags.json from the unpacked tree', (t) => {
  const asar = loadConfig().packagerConfig.asar
  t.ok(/feature-flags\.json/.test(asar.unpack), 'the file is unpacked beside the worker, which cannot read the asar')
  t.ok(/package\.json/.test(asar.unpack), 'and package.json, which a back end started without the app reads')
  t.ok(/src\/worker/.test(asar.unpackDir), 'and so is the worker')
})

// Packager 19+ calls each hook as hook({ buildPath, electronVersion, platform, arch }) and awaits
// it. A hook written the older way, positional arguments ending in a callback, gets one object
// and waits on a callback that never comes, so `make` hangs instead of failing.
test('every packager hook takes the single options object', (t) => {
  const { packagerConfig } = loadConfig()
  const hooks = Object.entries(packagerConfig).filter(([key]) => /^(before|after)[A-Z]/.test(key))
  t.ok(hooks.length > 0, 'the config declares packager hooks')
  for (const [key, list] of hooks) {
    for (const hook of list) t.ok(hook.length <= 1, `${key} hook takes at most one argument`)
  }
})

test('a build keeps the system-store module of its target and no other, and fails without it', (t) => {
  const hook = loadConfig({ UPGRADE_KEY: 'none' }).packagerConfig.afterCopy.find((fn) => fn.name === 'keepTargetKeyring')
  t.ok(hook, 'the packager runs it on the staged tree')
  const buildPath = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-keyring-'))
  t.teardown(() => fs.rmSync(buildPath, { recursive: true, force: true }))
  const scope = path.join(buildPath, 'node_modules', '@napi-rs')
  const install = (name, file = name.replace('keyring-', 'keyring.') + '.node') => {
    fs.mkdirSync(path.join(scope, name), { recursive: true })
    fs.writeFileSync(path.join(scope, name, file), '')
  }
  install('keyring-darwin-arm64')
  t.exception(() => hook({ buildPath, platform: 'darwin', arch: 'x64' }), /keyring-darwin-x64 is not installed/, 'the build machine\'s module is not the target\'s')
  install('keyring-darwin-x64')
  install('keyring')
  hook({ buildPath, platform: 'darwin', arch: 'x64' })
  t.alike(fs.readdirSync(scope).sort(), ['keyring', 'keyring-darwin-x64'], 'the other processor\'s module does not ship')
  install('keyring-linux-x64-gnu', 'package.json')
  t.exception(() => hook({ buildPath, platform: 'linux', arch: 'x64' }), /keyring-linux-x64-gnu is not installed/, 'a package without its module is no module')
  install('keyring-win32-x64-msvc')
  hook({ buildPath, platform: 'win32', arch: 'x64' })
  t.ok(fs.existsSync(path.join(scope, 'keyring-win32-x64-msvc')))
})

test('the target\'s system-store module is installed only as the lockfile names it', (t) => {
  const bytes = new TextEncoder().encode('tarball')
  const sri = 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64')
  t.ok(matchesIntegrity(bytes, sri))
  t.absent(matchesIntegrity(new TextEncoder().encode('tarbal1'), sri), 'other bytes are refused')
  t.absent(matchesIntegrity(bytes, 'sha1-' + crypto.createHash('sha1').update(bytes).digest('base64')), 'and a weaker digest')
  const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'))
  for (const name of ['darwin-x64', 'darwin-arm64', 'linux-x64-gnu', 'linux-arm64-gnu', 'win32-x64-msvc']) {
    const locked = lockedTarball(lock, `@napi-rs/keyring-${name}`)
    t.ok(locked.resolved.startsWith('https://registry.npmjs.org/@napi-rs/') && locked.integrity.startsWith('sha512-'), name)
  }
  t.exception(() => lockedTarball(lock, '@napi-rs/keyring-plan9-mips'), /is not in package-lock.json/)
})
