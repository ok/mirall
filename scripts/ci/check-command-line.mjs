// Asserts that a packaged build carries the `mirall` command where the app looks for it, that it
// starts and is this build's version, and what each system needs of it: static on Linux, a console
// program on Windows.
//   node scripts/ci/check-command-line.mjs <resources folder of the packaged app> <platform>
import fs from 'fs'
import { execFileSync } from 'child_process'
import { bundledCommandLine } from '../../src/shared/core/command-line-path.js'
import { SUBSYSTEM, readSubsystem } from '../build/pe-subsystem.mjs'

const [resourcesPath, platform = process.platform] = process.argv.slice(2)
if (!resourcesPath) {
  console.error('usage: check-command-line.mjs <resources folder of the packaged app> <platform>')
  process.exit(2)
}

function fail(message) {
  console.error(message)
  process.exit(1)
}

const file = bundledCommandLine({ resourcesPath, platform })
if (!fs.existsSync(file)) fail(`${file} is not in the build`)

const { version } = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
const said = execFileSync(file, ['--version'], { encoding: 'utf8' }).trim()
if (said !== `mirall ${version}`) fail(`${file} --version said "${said}", expected "mirall ${version}"`)

if (platform === 'linux') {
  const kind = execFileSync('file', ['-b', file], { encoding: 'utf8' })
  if (!/static(ally linked|-pie linked)/.test(kind)) fail(`${file} is not a static build: ${kind.trim()}`)
}
if (platform === 'win32' && readSubsystem(fs.readFileSync(file)) !== SUBSYSTEM.CONSOLE) fail(`${file} is not a console program`)
if (platform === 'darwin') execFileSync('/usr/bin/codesign', ['--verify', '--strict', file], { stdio: 'inherit' })

console.log(`${file}: ${said}`)
