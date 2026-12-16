// Installs or removes the service prototype for this source checkout and this user:
//
//   node scripts/service-prototype/service.mjs install [--storage <data folder>]
//   node scripts/service-prototype/service.mjs uninstall
//   node scripts/service-prototype/service.mjs status
//
// Without --storage the back end opens the desktop app's data folder. Nothing here is part of the
// packaged app; README.md beside this file says what the prototype is for and what to check.
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createRequire } from 'module'
import { fileURLToPath } from 'url'
import { execFileSync } from 'child_process'
import { defaultDataDir } from '../../src/shared/core/default-data-dir.js'
import {
  LAUNCHD_LABEL, SYSTEMD_UNIT, WINDOWS_TASK,
  backendCommand, launchdPlist, systemdUnit, windowsTaskXml, serviceFiles,
} from './service-definitions.mjs'
import { WHOAMI_ARGS, systemTool, sidFrom } from '../../src/shared/core/owner-acl.js'

const require = createRequire(import.meta.url)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const platform = process.platform

function bareBinary() {
  const root = path.dirname(require.resolve('bare-sidecar'))
  return path.join(root, 'prebuilds', `${platform}-${process.arch}`, platform === 'win32' ? 'bare.exe' : 'bare')
}

function run(file, args, { quiet = false } = {}) {
  try {
    return execFileSync(file, args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (err) {
    if (quiet) return null
    throw new Error(`${file} ${args.join(' ')} failed: ${(err.stderr || err.message).trim()}`)
  }
}

function write(file, text, options) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, options)
}

const launchdTarget = () => `gui/${os.userInfo().uid}`

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

// launchd unloads a service after `bootout` returns, and a `bootstrap` that arrives before it is gone
// fails with an input/output error, so the removal is waited out.
function launchdRemove() {
  const service = `${launchdTarget()}/${LAUNCHD_LABEL}`
  run('launchctl', ['bootout', service], { quiet: true })
  for (let i = 0; i < 100 && run('launchctl', ['print', service], { quiet: true }) !== null; i++) sleep(100)
}

const systems = {
  darwin: {
    install(files, command) {
      write(files.definition, launchdPlist({ command, logFile: files.logFile }))
      launchdRemove()
      run('launchctl', ['bootstrap', launchdTarget(), files.definition])
    },
    uninstall(files) {
      launchdRemove()
      fs.rmSync(files.definition, { force: true })
    },
    status: () => run('launchctl', ['print', `${launchdTarget()}/${LAUNCHD_LABEL}`], { quiet: true }),
  },
  linux: {
    install(files, command) {
      write(files.definition, systemdUnit({ command }))
      run('systemctl', ['--user', 'daemon-reload'])
      run('systemctl', ['--user', 'enable', '--now', SYSTEMD_UNIT])
    },
    uninstall(files) {
      run('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT], { quiet: true })
      fs.rmSync(files.definition, { force: true })
      run('systemctl', ['--user', 'daemon-reload'], { quiet: true })
    },
    status: () => run('systemctl', ['--user', 'status', SYSTEMD_UNIT, '--no-pager'], { quiet: true }),
  },
  win32: {
    install(files, command) {
      // The account by its SID: in an SSH session USERDOMAIN names the workgroup, not the computer.
      const userId = sidFrom(run(systemTool(process.env.SystemRoot, 'whoami.exe'), WHOAMI_ARGS))
      if (!userId) throw new Error('whoami named no SID')
      // The Task Scheduler reads its XML as UTF-16 with a byte order mark.
      write(files.definition, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(windowsTaskXml({ userId, command }), 'utf16le')]))
      run('schtasks', ['/Create', '/TN', WINDOWS_TASK, '/XML', files.definition, '/F'])
      run('schtasks', ['/Run', '/TN', WINDOWS_TASK])
    },
    uninstall(files) {
      run('schtasks', ['/End', '/TN', WINDOWS_TASK], { quiet: true })
      run('schtasks', ['/Delete', '/TN', WINDOWS_TASK, '/F'], { quiet: true })
      fs.rmSync(path.dirname(files.definition), { recursive: true, force: true })
    },
    status: () => run('schtasks', ['/Query', '/TN', WINDOWS_TASK, '/V', '/FO', 'LIST'], { quiet: true }),
  },
}

function storageArg(argv) {
  const at = argv.indexOf('--storage')
  if (at === -1) return null
  if (!argv[at + 1]) throw new Error('--storage needs a folder')
  return path.resolve(argv[at + 1])
}

function main(argv) {
  const [action] = argv
  const system = systems[platform]
  if (!system || !['install', 'uninstall', 'status'].includes(action)) {
    console.error('usage: node scripts/service-prototype/service.mjs install [--storage <data folder>] | uninstall | status')
    process.exit(64)
  }
  const files = serviceFiles({ platform, homedir: os.homedir(), env: process.env })
  if (action === 'status') {
    console.log(system.status() ?? 'not installed')
    return
  }
  if (action === 'uninstall') {
    system.uninstall(files)
    console.log('service prototype removed')
    return
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf-8'))
  const dataDir = storageArg(argv) ?? defaultDataDir({ platform, env: process.env, homedir: os.homedir(), productName: pkg.productName || pkg.name })
  const bare = bareBinary()
  if (!fs.existsSync(bare)) throw new Error(`no back end runtime at ${bare}: run npm install in this checkout first`)
  const command = backendCommand({ bare, entry: path.join(REPO, 'src', 'worker', 'main.js'), dataDir })
  system.install(files, command)
  const startLog = files.logFile ?? (platform === 'linux' ? `journalctl --user -u ${SYSTEMD_UNIT}` : null)
  console.log(`service prototype installed and started\n  data folder: ${dataDir}\n  definition:  ${files.definition}\n  log:         ${path.join(dataDir, 'backend.log')}${startLog ? `\n  start log:   ${startLog}` : ''}`)
}

try {
  main(process.argv.slice(2))
} catch (err) {
  console.error(err.message)
  process.exit(1)
}
