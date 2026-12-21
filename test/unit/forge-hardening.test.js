import test from 'brittle'
import fs from 'fs'
import crypto from 'crypto'
import os from 'os'
import path from 'path'
import { FuseV1Options, FuseVersion } from '@electron/fuses'
import { loadConfig } from '../helpers/forge-config.js'
import { matchesIntegrity, lockedTarball } from '../../scripts/build/install-target-keyring.mjs'
import { SUBSYSTEM, readSubsystem } from '../../scripts/build/pe-subsystem.mjs'
import { rustTarget } from '../../scripts/build/build-cli.mjs'
import { bundledCommandLine } from '../../src/shared/core/command-line-path.js'
import { packagedBackEndName } from '../../src/shared/core/back-end-program.js'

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

// The least of a Windows program a reader of its header needs: the DOS stub's pointer to the PE
// header, the signature, the 64-bit optional header with its subsystem, and the certificate table's
// size in the data directories.
function windowsProgram({ subsystem = SUBSYSTEM.CONSOLE, certificateBytes = 0 } = {}) {
  const bytes = Buffer.alloc(0x200)
  bytes.write('MZ', 0, 'latin1')
  bytes.writeUInt32LE(0x80, 0x3c)
  bytes.write('PE\0\0', 0x80, 'latin1')
  bytes.writeUInt16LE(0x20b, 0x80 + 24)
  bytes.writeUInt16LE(subsystem, 0x80 + 24 + 68)
  bytes.writeUInt32LE(certificateBytes, 0x80 + 24 + 112 + 4 * 8 + 4)
  return bytes
}

test('REGRESSION (FIX-810: the login service opened a console window at every Windows sign-in): the packaged back end is a windowed program', (t) => {
  const hook = loadConfig({ UPGRADE_KEY: 'none' }).packagerConfig.afterCopy.find((fn) => fn.name === 'windowBackEnd')
  t.ok(hook, 'the packager runs it on the staged tree')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-backend-'))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  const buildPath = path.join(dir, 'staged')
  const staged = (arch) => path.join(buildPath, 'node_modules', 'bare-sidecar', 'prebuilds', `win32-${arch}`, 'bare.exe')
  const stage = (arch, bytes) => {
    fs.mkdirSync(path.dirname(staged(arch)), { recursive: true })
    fs.rmSync(staged(arch), { force: true })
    fs.writeFileSync(staged(arch), bytes)
  }

  // The packager may stage a hard link to the working tree's file, which must stay as it was.
  const source = path.join(dir, 'source-bare.exe')
  fs.writeFileSync(source, windowsProgram())
  fs.mkdirSync(path.dirname(staged('x64')), { recursive: true })
  fs.linkSync(source, staged('x64'))
  hook({ buildPath, platform: 'win32', arch: 'x64' })
  t.is(readSubsystem(fs.readFileSync(staged('x64'))), SUBSYSTEM.WINDOWED, 'Windows opens no console for it, whoever starts it')
  t.is(readSubsystem(fs.readFileSync(source)), SUBSYSTEM.CONSOLE, 'the working tree keeps the program as it was published')
  hook({ buildPath, platform: 'win32', arch: 'x64' })
  t.is(readSubsystem(fs.readFileSync(staged('x64'))), SUBSYSTEM.WINDOWED, 'and a second pass leaves it windowed')

  stage('x64', windowsProgram())
  hook({ buildPath, platform: 'linux', arch: 'x64' })
  hook({ buildPath, platform: 'darwin', arch: 'x64' })
  t.is(readSubsystem(fs.readFileSync(staged('x64'))), SUBSYSTEM.CONSOLE, 'a build for another system touches nothing')

  t.exception(() => hook({ buildPath, platform: 'win32', arch: 'arm64' }), /bare\.exe is not in the build/, 'a build without the back end fails')
  stage('arm64', Buffer.from('not a program'))
  t.exception(() => hook({ buildPath, platform: 'win32', arch: 'arm64' }), /not a Windows program/)
  stage('arm64', windowsProgram({ certificateBytes: 4096 }))
  t.exception(() => hook({ buildPath, platform: 'win32', arch: 'arm64' }), /is signed/, 'a signed program is not edited: the change would break its signature')
  stage('arm64', windowsProgram({ subsystem: 9 }))
  t.exception(() => hook({ buildPath, platform: 'win32', arch: 'arm64' }), /subsystem 9/, 'nor one that is neither console nor windowed')
})

test('the command line is staged before signing, away from the app\'s own executable, and built static for Linux', (t) => {
  const { packagerConfig } = loadConfig({ UPGRADE_KEY: 'none' })
  t.ok(packagerConfig.afterCopy.some((fn) => fn.name === 'placeCommandLine'), 'afterCopy runs before the bundle is signed')
  const mac = bundledCommandLine({ resourcesPath: '/out/Mirall.app/Contents/Resources', platform: 'darwin' })
  t.is(mac, '/out/Mirall.app/Contents/Helpers/mirall')
  t.is(bundledCommandLine({ resourcesPath: '/opt/Mirall/resources', platform: 'linux' }), '/opt/Mirall/resources/cli/mirall')
  for (const placed of [mac, bundledCommandLine({ resourcesPath: 'C:\\Mirall\\resources', platform: 'win32' })]) {
    const beside = placed.replace(/[\\/][^\\/]+$/, '').toLowerCase()
    t.absent(beside.endsWith('macos') || beside.endsWith('c:\\mirall'), 'Mirall and mirall are one file on a disk that ignores case')
  }
  t.is(rustTarget('linux', 'x64'), 'x86_64-unknown-linux-musl')
  t.is(rustTarget('linux', 'arm64'), 'aarch64-unknown-linux-musl')
  t.is(rustTarget('darwin', 'arm64'), 'aarch64-apple-darwin')
  t.is(rustTarget('win32', 'x64', 'win32'), 'x86_64-pc-windows-msvc')
  t.exception(() => rustTarget('win32', 'ia32'), /no command line build/)
})

// Activity Monitor and `ps` show the program's file name. The packaged copy carries Mirall's, and
// bare-sidecar's own import map follows it, so the app still finds the program by that package's rule.
test('the packaged back end carries Mirall\'s name, and bare-sidecar\'s map points at it', (t) => {
  const hook = loadConfig({ UPGRADE_KEY: 'none' }).packagerConfig.afterCopy.find((fn) => fn.name === 'nameBackEnd')
  t.ok(hook, 'the packager runs it on the staged tree')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-name-'))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  const publishedMap = JSON.parse(fs.readFileSync(new URL('../../node_modules/bare-sidecar/package.json', import.meta.url), 'utf8')).imports['#bare']
  const stage = (name, folders) => {
    const buildPath = path.join(dir, name)
    const sidecar = path.join(buildPath, 'node_modules', 'bare-sidecar')
    for (const folder of folders) {
      fs.mkdirSync(path.join(sidecar, 'prebuilds', folder), { recursive: true })
      fs.writeFileSync(path.join(sidecar, 'prebuilds', folder, folder.startsWith('win32') ? 'bare.exe' : 'bare'), folder)
    }
    fs.mkdirSync(sidecar, { recursive: true })
    fs.writeFileSync(path.join(sidecar, 'package.json'), JSON.stringify({ name: 'bare-sidecar', imports: { '#bare': publishedMap, fs: { bare: 'bare-fs', default: 'fs' } } }))
    return { buildPath, sidecar, map: () => JSON.parse(fs.readFileSync(path.join(sidecar, 'package.json'), 'utf8')).imports }
  }
  const leaves = (entry) => (typeof entry === 'string' ? [entry] : Object.values(entry).flatMap(leaves))

  // The universal-prebuilds plugin has already turned the Mac folder into darwin-universal.
  const mac = stage('mac', ['darwin-universal', 'linux-x64', 'win32-x64'])
  const source = path.join(dir, 'source-bare')
  fs.writeFileSync(source, 'published')
  fs.rmSync(path.join(mac.sidecar, 'prebuilds', 'darwin-universal', 'bare'))
  fs.linkSync(source, path.join(mac.sidecar, 'prebuilds', 'darwin-universal', 'bare'))
  hook({ buildPath: mac.buildPath, platform: 'darwin', arch: 'arm64' })
  t.alike(fs.readdirSync(path.join(mac.sidecar, 'prebuilds', 'darwin-universal')), [packagedBackEndName('darwin')])
  t.ok(fs.existsSync(source), 'a hard-linked source keeps its own name')
  t.ok(leaves(mac.map()['#bare'].darwin).every((file) => file.endsWith(`/${packagedBackEndName('darwin')}`)), 'every Mac entry of the map')
  t.alike(mac.map()['#bare'].linux, publishedMap.linux, 'another system\'s entries stay as published')
  t.alike(mac.map().fs, { bare: 'bare-fs', default: 'fs' }, 'and so does the rest of the file')
  t.alike(fs.readdirSync(path.join(mac.sidecar, 'prebuilds', 'linux-x64')), ['bare'])
  hook({ buildPath: mac.buildPath, platform: 'darwin', arch: 'arm64' })
  t.alike(fs.readdirSync(path.join(mac.sidecar, 'prebuilds', 'darwin-universal')), [packagedBackEndName('darwin')], 'a second pass changes nothing')

  const linux = stage('linux', ['linux-x64', 'linux-arm64'])
  hook({ buildPath: linux.buildPath, platform: 'linux', arch: 'x64' })
  t.alike(fs.readdirSync(path.join(linux.sidecar, 'prebuilds', 'linux-x64')), [packagedBackEndName('linux')])
  t.alike(leaves(linux.map()['#bare'].linux).map((file) => path.posix.basename(file)), ['mirall-backend', 'mirall-backend'])

  const windows = stage('windows', ['win32-x64'])
  hook({ buildPath: windows.buildPath, platform: 'win32', arch: 'x64' })
  t.alike(fs.readdirSync(path.join(windows.sidecar, 'prebuilds', 'win32-x64')), ['bare.exe'], 'Windows names the file in its manifest and keeps it')
  t.alike(windows.map()['#bare'], publishedMap)

  const empty = stage('empty', ['win32-x64'])
  t.exception(() => hook({ buildPath: empty.buildPath, platform: 'linux', arch: 'x64' }), /no linux program in the build/, 'a build without the back end fails')
})
