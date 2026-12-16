// Installs or removes the service prototype for this source checkout and this user:
//
//   node scripts/service-prototype/service.mjs install [--storage <data folder>]
//   node scripts/service-prototype/service.mjs uninstall
//   node scripts/service-prototype/service.mjs status
//
// Without --storage the back end opens the desktop app's data folder. It uses the app's own
// definitions and mechanics under the prototype's names, so it sits beside an installed app's
// service without touching it. README.md beside this file says what the prototype is for.
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createRequire } from 'module'
import { fileURLToPath } from 'url'
import { defaultDataDir } from '../../src/shared/core/default-data-dir.js'
import { PROTOTYPE_SERVICE as names, backendCommand } from '../../src/shared/core/service-definitions.js'

const require = createRequire(import.meta.url)
const { installService, removeService, serviceStatus } = require('../../src/main/service-control.js')
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const platform = process.platform

function bareBinary() {
  const root = path.dirname(require.resolve('bare-sidecar'))
  return path.join(root, 'prebuilds', `${platform}-${process.arch}`, platform === 'win32' ? 'bare.exe' : 'bare')
}

function storageArg(argv) {
  const at = argv.indexOf('--storage')
  if (at === -1) return null
  if (!argv[at + 1]) throw new Error('--storage needs a folder')
  return path.resolve(argv[at + 1])
}

function main(argv) {
  const [action] = argv
  if (!['darwin', 'linux', 'win32'].includes(platform) || !['install', 'uninstall', 'status'].includes(action)) {
    console.error('usage: node scripts/service-prototype/service.mjs install [--storage <data folder>] | uninstall | status')
    process.exit(64)
  }
  if (action === 'status') {
    console.log(serviceStatus({ names }) ?? 'not installed')
    return
  }
  if (action === 'uninstall') {
    removeService({ names })
    console.log('service prototype removed')
    return
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf-8'))
  const dataDir = storageArg(argv) ?? defaultDataDir({ platform, env: process.env, homedir: os.homedir(), productName: pkg.productName || pkg.name })
  const bare = bareBinary()
  if (!fs.existsSync(bare)) throw new Error(`no back end runtime at ${bare}: run npm install in this checkout first`)
  const command = backendCommand({ launch: [bare, path.join(REPO, 'src', 'worker', 'main.js')], dataDir })
  const files = installService({ names, command })
  const startLog = files.logFile ?? (platform === 'linux' ? `journalctl --user -u ${names.unit}` : null)
  console.log(`service prototype installed and started\n  data folder: ${dataDir}\n  definition:  ${files.definition}\n  log:         ${path.join(dataDir, 'backend.log')}${startLog ? `\n  start log:   ${startLog}` : ''}`)
}

try {
  main(process.argv.slice(2))
} catch (err) {
  console.error(err.message)
  process.exit(1)
}
