// Puts the system-store module of a build's target beside the build machine's own, for a build made
// on another processor (macOS x64 on arm64): npm ci installs only the machine's match, and the
// packager refuses a bundle without the target's (keepTargetKeyring in forge.config.js).
//
// It installs what the lockfile names and nothing else: the tarball at the locked address, refused
// unless its bytes match the locked integrity, so the build resolves nothing a second time.
//
//   node scripts/build/install-target-keyring.mjs <platform> <arch>
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { keyringPackage } from '../../src/shared/core/keyring-package.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/** @param {Uint8Array} bytes @param {string} integrity an SRI string, as the lockfile holds it */
export function matchesIntegrity(bytes, integrity) {
  const [algorithm, digest] = String(integrity).split(/-(.*)/s)
  if (algorithm !== 'sha512' || !digest) return false
  return createHash('sha512').update(bytes).digest('base64') === digest
}

/** @param {{ packages: Record<string, { resolved?: string, integrity?: string }> }} lock @param {string} name */
export function lockedTarball(lock, name) {
  const entry = lock.packages[`node_modules/${name}`]
  if (!entry?.resolved || !entry.integrity) throw new Error(`${name} is not in package-lock.json`)
  return { resolved: entry.resolved, integrity: entry.integrity }
}

async function main([platform, arch]) {
  if (!platform || !arch) throw new Error('usage: install-target-keyring.mjs <platform> <arch>')
  const name = keyringPackage(platform, arch)
  const dir = path.join(ROOT, 'node_modules', name)
  if (fs.existsSync(path.join(dir, 'package.json'))) {
    console.log(`${name} is already installed`)
    return
  }
  const { resolved, integrity } = lockedTarball(JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8')), name)
  const response = await fetch(resolved)
  if (!response.ok) throw new Error(`${resolved}: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (!matchesIntegrity(bytes, integrity)) throw new Error(`${name}: the tarball does not match the lockfile's integrity`)
  fs.mkdirSync(dir, { recursive: true })
  execFileSync('tar', ['-xzf', '-', '-C', dir, '--strip-components=1'], { input: bytes })
  console.log(`installed ${name} from the lockfile`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message)
    process.exit(1)
  })
}
