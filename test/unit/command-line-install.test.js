import test from 'brittle'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createCommandLineInstall, macLink, linuxCopy, windowsAlias, elevatedAppleScript, linkScript, macShellPath } = require('../../src/main/command-line-install.js')

// Installing the `mirall` command for this install: a link on macOS, a copy on Linux, the
// package's alias on Windows. Run on real files in a scratch folder; asking for administrator
// rights and Windows' settings are main's, and stubbed here.

const quiet = { log: () => {}, error: () => {} }
const posixOnly = { skip: process.platform === 'win32' }

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirall-command-'))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  const app = (name) => {
    const bundled = path.join(dir, `${name}.app`, 'Contents', 'Helpers', 'mirall')
    fs.mkdirSync(path.dirname(bundled), { recursive: true })
    fs.writeFileSync(bundled, `the command of ${name}`, { mode: 0o755 })
    return bundled
  }
  return { dir, app, bin: path.join(dir, 'bin', 'mirall') }
}

function mac(t) {
  const { dir, app, bin } = scratch(t)
  const bundled = app('Mirall')
  const elevated = []
  const way = macLink({ bundled, link: bin, pathEnv: `/usr/bin:${path.dirname(bin)}`, elevate: async (script) => { elevated.push(script) } })
  const install = createCommandLineInstall({ way, bundled, log: quiet })
  return { dir, app, bin, bundled, elevated, install }
}

test('on macOS the command is a link to the binary inside the app, in a folder made when it is missing', posixOnly, async (t) => {
  const { bin, bundled, install, elevated } = mac(t)
  t.alike(install.status(), { available: true, kind: 'link', state: 'off', path: bin, onPath: true })
  const on = await install.set(true)
  t.is(on.ok, true)
  t.is(on.state, 'on')
  t.is(fs.readlinkSync(bin), bundled, 'a link, so an update of the app needs nothing')
  t.alike(fs.readdirSync(path.dirname(bin)), ['mirall'], 'no partial link is left behind')
  t.alike(elevated, [], 'a folder that can be written to asks for no administrator rights')
  const off = await install.set(false)
  t.is(off.state, 'off')
  t.absent(fs.existsSync(bin))
})

test('a mirall that is no Mirall command is never replaced or removed', posixOnly, async (t) => {
  const { dir, bin, install } = mac(t)
  fs.mkdirSync(path.dirname(bin), { recursive: true })
  fs.writeFileSync(bin, 'another program')
  t.is(install.status().state, 'foreign')
  t.alike(await install.set(true).then(({ ok, code }) => ({ ok, code })), { ok: false, code: 'foreign' })
  t.alike(await install.set(false).then(({ ok, code }) => ({ ok, code })), { ok: false, code: 'foreign' })
  t.is(fs.readFileSync(bin, 'utf-8'), 'another program')

  fs.rmSync(bin)
  fs.symlinkSync(path.join(dir, 'elsewhere', 'mirall'), bin)
  t.is(install.status().state, 'foreign', 'a link to something outside a Mirall app is not ours either')
  t.is((await install.set(true)).code, 'foreign')
})

test('another install\'s command is taken over only once the person agreed to it', posixOnly, async (t) => {
  const { app, bin, bundled, install } = mac(t)
  const theirs = app('Mirall Beta')
  fs.mkdirSync(path.dirname(bin), { recursive: true })
  fs.symlinkSync(theirs, bin)
  t.is(install.status().state, 'other')
  t.alike(await install.set(true).then(({ ok, code }) => ({ ok, code })), { ok: false, code: 'other' })
  t.is(fs.readlinkSync(bin), theirs, 'left as it was')
  t.is((await install.set(false)).code, 'foreign', 'and not this install\'s to remove')
  t.is((await install.set(true, { takeOver: true })).state, 'on')
  t.is(fs.readlinkSync(bin), bundled)
})

test('a link to a Mirall that is gone is broken, and is repaired without a question', posixOnly, async (t) => {
  const { dir, bin, bundled, install } = mac(t)
  fs.mkdirSync(path.dirname(bin), { recursive: true })
  fs.symlinkSync(path.join(dir, 'Removed.app', 'Contents', 'Helpers', 'mirall'), bin)
  t.is(install.recheck().state, 'broken', 'the start-up check reports it')
  t.is((await install.set(true)).state, 'on')
  t.is(fs.readlinkSync(bin), bundled)
})

test('administrator rights are asked for only when the folder refuses, and the path is quoted for both shells', posixOnly, async (t) => {
  if (process.getuid() === 0) return t.pass('root is refused nowhere')
  const { dir, app } = scratch(t)
  const bundled = app('Mirall')
  const locked = path.join(dir, 'locked')
  fs.mkdirSync(locked, { mode: 0o555 })
  const elevated = []
  const way = macLink({ bundled, link: path.join(locked, 'mirall'), pathEnv: '', elevate: async (script, prompt) => { elevated.push([script, prompt]) } })
  await createCommandLineInstall({ way, bundled, log: quiet }).set(true, { prompt: 'Mirall wants to install its command.' })
  fs.chmodSync(locked, 0o755)
  t.alike(elevated, [[linkScript(bundled, path.join(locked, 'mirall')), 'Mirall wants to install its command.']])

  const awkward = '/Applications/Ana\'s "Mirall".app/Contents/Helpers/mirall'
  const script = linkScript(awkward, '/usr/local/bin/mirall')
  t.is(script, '/bin/mkdir -p \'/usr/local/bin\' && /bin/ln -sfn \'/Applications/Ana\'\\\'\'s "Mirall".app/Contents/Helpers/mirall\' \'/usr/local/bin/mirall\'')
  const apple = elevatedAppleScript(script, 'Mirall wants to install its command.')
  t.ok(apple.startsWith('do shell script "/bin/mkdir -p '))
  t.ok(apple.includes('Ana\'\\\\\'\'s \\"Mirall\\".app'), 'backslashes and double quotes are escaped once more for AppleScript')
  t.ok(apple.endsWith('with prompt "Mirall wants to install its command." with administrator privileges'))
})

function linux(t, { owner = '/home/ana/Mirall.AppImage', pathEnv } = {}) {
  const { dir, app } = scratch(t)
  const bundled = app('Mirall')
  const copy = path.join(dir, 'home', '.local', 'bin', 'mirall')
  const stored = { owner: null }
  const way = linuxCopy({ bundled, copy, pathEnv: pathEnv ?? `/usr/bin:${path.dirname(copy)}`, owner, getOwner: () => stored.owner, setOwner: (next) => { stored.owner = next } })
  const install = createCommandLineInstall({ way, bundled, log: quiet })
  return { bundled, copy, stored, install }
}

test('on Linux the command is a copy that runs without the AppImage, and Settings learns when its folder is not on the PATH', posixOnly, async (t) => {
  const { bundled, copy, stored, install } = linux(t, { pathEnv: '/usr/bin:/bin' })
  const on = await install.set(true)
  t.alike({ kind: on.kind, state: on.state, onPath: on.onPath }, { kind: 'copy', state: 'on', onPath: false })
  t.is(fs.readFileSync(copy, 'utf-8'), fs.readFileSync(bundled, 'utf-8'))
  t.ok(fs.statSync(copy).isFile(), 'a file of its own, not a link into the mount')
  t.is(fs.statSync(copy).mode & 0o111, 0o111, 'runnable')
  t.alike(fs.readdirSync(path.dirname(copy)), ['mirall'])
  t.is(stored.owner, '/home/ana/Mirall.AppImage', 'the install it belongs to is remembered')
  await install.set(false)
  t.absent(fs.existsSync(copy))
  t.is(stored.owner, null)
})

test('a start refreshes this install\'s copy when the bundled command changed, and leaves anyone else\'s alone', posixOnly, async (t) => {
  const { bundled, copy, stored, install } = linux(t)
  await install.set(true)
  fs.writeFileSync(bundled, 'the command of the next version')
  t.is(install.status().state, 'broken', 'out of date until refreshed')
  t.is(install.recheck().state, 'on')
  t.is(fs.readFileSync(copy, 'utf-8'), 'the command of the next version')

  stored.owner = '/home/ana/Other.AppImage'
  fs.writeFileSync(copy, 'the command of another install')
  t.is(install.recheck().state, 'other')
  t.is(fs.readFileSync(copy, 'utf-8'), 'the command of another install', 'not refreshed')
  t.is((await install.set(true)).code, 'other')
  t.is((await install.set(true, { takeOver: true })).state, 'on')

  stored.owner = null
  fs.writeFileSync(copy, 'someone\'s own script')
  t.is(install.recheck().state, 'foreign', 'a mirall nobody recorded is not a Mirall install\'s')
  t.is((await install.set(true)).code, 'foreign')
})

test('on Windows nothing is installed: the state is the alias Windows registered, and a change opens Windows\' settings', async (t) => {
  const { dir, app } = scratch(t)
  const bundled = app('Mirall')
  const alias = path.join(dir, 'WindowsApps', 'mirall.exe')
  const opened = []
  const way = windowsAlias({ alias, openAliasSettings: async () => { opened.push('settings') } })
  const install = createCommandLineInstall({ way, bundled, log: quiet })
  t.alike(install.status(), { available: true, kind: 'alias', state: 'off', path: alias, onPath: true })
  await install.set(true)
  t.alike(opened, ['settings'])
  t.absent(fs.existsSync(alias), 'the app wrote nothing')
  fs.mkdirSync(path.dirname(alias), { recursive: true })
  fs.writeFileSync(alias, '')
  t.is(install.status().state, 'on')

  const unpackaged = createCommandLineInstall({ way: windowsAlias({ alias: null, openAliasSettings: async () => {} }), bundled, log: quiet })
  t.is(unpackaged.status().available, false, 'only a package has an alias')
})

test('a build without the command offers nothing, and a failure is logged and answered, never thrown', posixOnly, async (t) => {
  const { dir, bin } = scratch(t)
  const missing = path.join(dir, 'none', 'mirall')
  const way = macLink({ bundled: missing, link: bin, pathEnv: '', elevate: async () => {} })
  const none = createCommandLineInstall({ way, bundled: missing, log: quiet })
  t.alike(none.status(), { available: false, kind: 'link', state: 'off', path: null, onPath: true })
  t.is((await none.set(true)).code, 'failed')
  t.is(createCommandLineInstall({ way: null, bundled: null, log: quiet }).status().available, false)

  const { bundled, install } = mac(t)
  const errors = []
  const refusing = macLink({ bundled, link: path.join(bundled, 'not-a-folder', 'mirall'), pathEnv: '', elevate: async () => {} })
  const failing = createCommandLineInstall({ way: refusing, bundled, log: { log: () => {}, error: (...a) => errors.push(a.join(' ')) } })
  t.is((await failing.set(true)).code, 'failed')
  t.is(errors.length, 1)
  t.is(install.status().state, 'off')
})

test('REGRESSION (a command installed right read as not on the PATH): an app opened from the Dock counts the folders a macOS shell adds', posixOnly, (t) => {
  const { dir } = scratch(t)
  fs.writeFileSync(path.join(dir, 'paths'), '/usr/local/bin\n/usr/bin\n')
  fs.mkdirSync(path.join(dir, 'paths.d'))
  fs.writeFileSync(path.join(dir, 'paths.d', 'tools'), '/opt/tools/bin\n')
  const fromDock = '/usr/bin:/bin:/usr/sbin:/sbin'
  const onPath = (link, etc) => macLink({ bundled: '/x', link, pathEnv: macShellPath(fromDock, { etc }), elevate: async () => {} }).onPath()
  t.ok(onPath('/usr/local/bin/mirall', dir), 'a folder of /etc/paths')
  t.ok(onPath('/opt/tools/bin/mirall', dir), 'a folder of /etc/paths.d')
  t.absent(onPath('/opt/other/mirall', dir))
  t.absent(onPath('/usr/local/bin/mirall', path.join(dir, 'absent')), 'without the files only the environment counts')
})
