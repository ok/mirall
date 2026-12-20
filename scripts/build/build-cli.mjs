// Builds the `mirall` command (cli/) for one target and prints where the binary is.
//   node scripts/build/build-cli.mjs <platform> <arch>            build
//   node scripts/build/build-cli.mjs --target <platform> <arch>   print the Rust target only
// Linux builds are static (musl): the command is copied out of the AppImage and has to run on
// whatever system it lands on.
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { fileURLToPath } from 'url'

const CRATE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'cli')
const RUST_ARCH = { x64: 'x86_64', arm64: 'aarch64' }
// The oldest macOS the app's own runtime starts on.
const MACOS_DEPLOYMENT_TARGET = '12.0'

/**
 * @param {string} platform @param {string} arch
 * @param {string} [host] the building machine's platform: only a Windows host has the MSVC linker
 * @returns {string}
 */
export function rustTarget(platform, arch, host = process.platform) {
  const cpu = RUST_ARCH[/** @type {keyof typeof RUST_ARCH} */ (arch)]
  if (!cpu) throw new Error(`no command line build for the processor ${arch}`)
  if (platform === 'darwin') return `${cpu}-apple-darwin`
  if (platform === 'linux') return `${cpu}-unknown-linux-musl`
  if (platform === 'win32') return `${cpu}-pc-windows-${host === 'win32' ? 'msvc' : 'gnu'}`
  throw new Error(`no command line build for ${platform}`)
}

// rustup installs cargo outside the PATH of a shell that never sourced its profile.
function cargo() {
  const home = path.join(os.homedir(), '.cargo', 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo')
  return fs.existsSync(home) ? home : 'cargo'
}

/**
 * @param {{ platform: string, arch: string }} input
 * @returns {string} the built binary
 */
export function buildCommandLine({ platform, arch }) {
  const target = rustTarget(platform, arch)
  const env = { ...process.env, PATH: `${path.dirname(cargo())}${path.delimiter}${process.env.PATH}` }
  if (platform === 'darwin') env.MACOSX_DEPLOYMENT_TARGET = MACOS_DEPLOYMENT_TARGET
  try {
    execFileSync(cargo(), ['build', '--release', '--locked', '--target', target], { cwd: CRATE, env, stdio: ['ignore', 'inherit', 'inherit'] })
  } catch (err) {
    throw new Error(`the command line did not build for ${target} (${err.message}). Is the target installed? rustup target add ${target}`)
  }
  return path.join(CRATE, 'target', target, 'release', platform === 'win32' ? 'mirall.exe' : 'mirall')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const targetOnly = args[0] === '--target'
  const [platform = process.platform, arch = process.arch] = targetOnly ? args.slice(1) : args
  console.log(targetOnly ? rustTarget(platform, arch) : buildCommandLine({ platform, arch }))
}
