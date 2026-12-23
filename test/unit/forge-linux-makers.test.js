import test from 'brittle'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { spawn, spawnSync } from 'node:child_process'
import { loadConfig } from '../helpers/forge-config.js'

const require = createRequire(import.meta.url)
const pkg = require('../../package.json')
// npm installs the deb installer on macOS and Linux only (its lock entry is os-limited).
const debTemplate = process.platform === 'win32' ? null : require('electron-installer-common/src/template')
const withDebInstaller = debTemplate ? test : test.skip

test('the deb maker names the package, the executable and the scheme handler the rest of the tree uses', (t) => {
  const cfg = loadConfig()
  const deb = cfg.makers.find((m) => m.name === '@electron-forge/maker-deb')
  t.ok(deb, 'maker present')
  t.alike(deb.platforms, ['linux'])
  const o = deb.config.options
  t.is(o.name, pkg.name, 'Package: is the lower-case package name')
  t.is(o.bin, cfg.packagerConfig.executableName, 'bin names the capitalised binary or /usr/bin/<name> dangles')
  t.alike(o.mimeType, [`x-scheme-handler/${pkg.name}`], 'the deep-link scheme is declared statically')
  t.ok(/^[^<]+ <[^@>]+@[^>]+>$/.test(o.maintainer), 'Maintainer carries an email')
  t.ok(o.description, 'Description is set (the installer refuses a package without one)')
  t.absent(o.scripts, 'no maintainer scripts')
  t.absent(o.depends, 'Depends stays the installer default for the packaged Electron version')
  t.is(o.compression, 'xz', 'xz members: dpkg before Debian 12 cannot unpack zstd')
  const onDisk = fs.readdirSync(new URL('../../resources/linux/icons/', import.meta.url)).filter((f) => /^\d+x\d+\.png$/.test(f)).map((f) => f.slice(0, -4)).sort()
  t.alike(Object.keys(o.icon).sort(), onDisk, 'every <size>x<size>.png in resources/linux/icons ships, and nothing else')
  for (const [size, file] of Object.entries(o.icon)) {
    t.ok(fs.existsSync(file), `icon ${size} exists`)
    t.is(path.basename(file), `${size}.png`, `icon ${size} is the matching source file`)
  }
})

withDebInstaller('REGRESSION (the `mirall` command took over the menu entry and invite links): the deb starts the app by its full path', async (t) => {
  const { options } = loadConfig().makers.find((m) => m.name === '@electron-forge/maker-deb').config
  t.ok(options.desktopTemplate, 'the stock template names a bare command, which ~/.local/bin answers first')
  if (!options.desktopTemplate) return
  const entry = await debTemplate.generateTemplate(options.desktopTemplate, options)
  t.ok(entry.split('\n').includes(`Exec=/usr/bin/${pkg.name} %U`))
  // Everything else is the installer's own entry, so a line it gains is not missed here.
  const stock = await debTemplate.generateTemplate(new URL('../../node_modules/electron-installer-debian/resources/desktop.ejs', import.meta.url), options)
  t.is(entry.replace(`Exec=/usr/bin/${pkg.name} `, `Exec=${pkg.name} `), stock)
})

test('the packaged Linux tree gets the app licence at its root, where the deb reads its copyright from', async (t) => {
  const cfg = loadConfig()
  const hook = cfg.packagerConfig.afterComplete[0]
  const run = (buildPath, platform) => hook({ buildPath, electronVersion: '45.0.0', platform, arch: 'x64' })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirall-license-'))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, 'LICENSE'), 'MIT (Electron)')

  await run(dir, 'darwin')
  t.is(fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8'), 'MIT (Electron)', 'other platforms are untouched')

  await run(dir, 'linux')
  const ours = fs.readFileSync(new URL('../../LICENSE', import.meta.url), 'utf8')
  t.is(fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8'), ours, 'root LICENSE is the app licence')
  t.is(fs.readFileSync(path.join(dir, 'LICENSE.electron.txt'), 'utf8'), 'MIT (Electron)', "Electron's text is kept under its own name")
})

test('make:linux runs forge make before the AppImage script, so preMake\'s out/make wipe cannot eat the AppImage', (t) => {
  const script = pkg.scripts['make:linux']
  const make = script.indexOf('electron-forge make --platform=linux')
  const appimage = script.indexOf('scripts/build/build-app-image.sh')
  t.ok(make >= 0, 'uses `make`, not `package`: `package` never runs a maker')
  t.ok(appimage > make, 'the AppImage is assembled after the makers')
})

test('the AppImage script never removes out/make, where the deb already sits', (t) => {
  const src = fs.readFileSync(new URL('../../scripts/build/build-app-image.sh', import.meta.url), 'utf8')
  t.absent(/rm\s+-rf?\s+"?\$(OUT_DIR|ROOT\/out\/make)/.test(src))
})

test('REGRESSION (FIX-1: the AppImage shipped app-builder\'s stock AppRun): our launcher is app-builder\'s template', (t) => {
  const src = fs.readFileSync(new URL('../../scripts/build/build-app-image.sh', import.meta.url), 'utf8')
  const call = src.slice(src.indexOf('"$APP_BUILDER" appimage'), src.indexOf('ARCH_OUT='))
  t.ok(/--template "\$CUSTOM_APPRUN"/.test(call), 'app-builder writes AppRun from our file, not its own')
  t.ok(src.includes('CUSTOM_APPRUN="$ROOT/resources/linux/AppRun"'), 'the template is resources/linux/AppRun')
  t.absent(/cp "\$CUSTOM_APPRUN"/.test(src), 'a copy into the stage is overwritten by app-builder')
})

// AppRun beside a stand-in `bare` that kills itself when its first argument after the entry is
// --die; with --slow <file> writes its pid to <file>.pid and, on SIGTERM, takes a moment to shut
// down, writes <file> and exits 0; and otherwise exits 3.
const FAKE_BARE = `#!/bin/sh
[ "$2" = "--die" ] && kill -KILL $$
if [ "$2" = "--slow" ]; then
  trap 'sleep 0.3; echo done > "$3"; exit 0' TERM
  echo $$ > "$3.pid"
  while :; do sleep 0.05; done
fi
exit 3
`

function fakeAppDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apprun-'))
  fs.copyFileSync(new URL('../../resources/linux/AppRun', import.meta.url), path.join(dir, 'AppRun'))
  fs.chmodSync(path.join(dir, 'AppRun'), 0o755)
  for (const arch of ['x64', 'arm64']) {
    const prebuilds = path.join(dir, 'resources/app.asar.unpacked/node_modules/bare-sidecar/prebuilds', `linux-${arch}`)
    fs.mkdirSync(prebuilds, { recursive: true })
    fs.writeFileSync(path.join(prebuilds, 'mirall-backend'), FAKE_BARE, { mode: 0o755 })
  }
  return dir
}

const onUnix = process.platform === 'win32' ? test.skip : test

onUnix('REGRESSION (FIX-2: systemd never restarted a killed back end): the service launcher exits with the back end\'s status', (t) => {
  const dir = fakeAppDir()
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  const run = (...args) => spawnSync(path.join(dir, 'AppRun'), ['--backend-service', ...args])
  const killed = run('--die')
  t.is(killed.signal, null, 'AppRun itself is not killed: the AppImage runtime reports that as a clean exit')
  t.is(killed.status, 137, 'a killed back end becomes exit 137, which Restart=on-failure restarts')
  t.is(run('--storage', '/x').status, 3, 'an ordinary exit code passes through')
})

onUnix('REGRESSION (FIX-3: a service stop killed the back end mid-shutdown): the launcher hands a stop on and waits for it', async (t) => {
  const dir = fakeAppDir()
  const marker = path.join(dir, 'stopped')
  t.teardown(() => {
    try { process.kill(Number(fs.readFileSync(marker + '.pid', 'utf8')), 'SIGKILL') } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const child = spawn(path.join(dir, 'AppRun'), ['--backend-service', '--slow', marker], { stdio: 'ignore' })
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  for (let i = 0; i < 100 && !fs.existsSync(marker + '.pid'); i++) await new Promise((r) => setTimeout(r, 20))
  child.kill('SIGTERM')
  const { code, signal } = await exited
  t.is(signal, null, 'the launcher outlives the stop: the runtime unmounts as soon as it exits')
  t.ok(fs.existsSync(marker), 'the back end finished its shutdown before the launcher exited')
  t.is(code, 0, 'and its clean exit is the launcher\'s')
})

test('AppRun reads as a Go template unchanged and keeps Chromium\'s sandbox on', (t) => {
  const appRun = fs.readFileSync(new URL('../../resources/linux/AppRun', import.meta.url), 'utf8')
  t.absent(appRun.includes('{{'), 'no template actions: app-builder writes it out as it is')
  t.absent(appRun.includes('--no-sandbox'), 'the app starts as the stock launcher started it')
})
