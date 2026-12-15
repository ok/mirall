import test from 'brittle'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'

const here = path.dirname(fileURLToPath(import.meta.url))
const preloadPath = path.join(here, '..', '..', 'src', 'preload', 'preload.js')

// The preload runs with sandbox: true (src/main/window.js), and since Electron 45 a sandboxed
// preload gets no Node shims: `require` resolves only electron, electron/renderer and
// electron/common, and Buffer, setImmediate and clearImmediate are not in scope. Using one throws
// a ReferenceError the first time that wrapper runs, inside the renderer, and nothing in CI starts
// Electron. Bytes cross the bridge as Uint8Array; process and global are still provided.
const ALLOWED_REQUIRES = new Set(['electron', 'electron/renderer', 'electron/common'])
const REMOVED_GLOBALS = ['Buffer', 'setImmediate', 'clearImmediate']

// Comments name these globals to explain the rule; only code may not use them.
const code = readFileSync(preloadPath, 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1')

test('the sandboxed preload requires only Electron modules', (t) => {
  const required = [...code.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1])
  t.ok(required.length > 0, 'the scan finds the preload\'s require of electron')
  t.alike(required.filter((name) => !ALLOWED_REQUIRES.has(name)), [], 'no other module is required')
})

test('the sandboxed preload uses none of the globals Electron 45 removed from it', (t) => {
  for (const name of REMOVED_GLOBALS) {
    t.absent(new RegExp(`(?<![\\w$.])${name}\\b`).test(code), `${name} is not used`)
  }
})
