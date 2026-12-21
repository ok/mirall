import test from 'brittle'
import { readFileSync, readdirSync, existsSync } from 'fs'
import { createRequire, builtinModules } from 'module'
import { fileURLToPath } from 'url'
import path from 'path'

// While the updater works, the main process cannot read its own archive (updater.js,
// wrapWithNoAsar), so a module's first load inside that window fails with "Cannot find module", at
// random, in a packaged build only. Main therefore loads at boot every module it would otherwise
// load at first use (boot-modules.js). A load written inside a function is found here by its shape:
// an indented line, or a function or arrow ahead of it on the line. A module loaded at the top of a
// file needs no entry: it is loaded with the file.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const MAIN = path.join(ROOT, 'src', 'main')
const require = createRequire(import.meta.url)

// Loads inside a function that still happen at boot, each with the reason.
const AT_BOOT_ANYWAY = {
  // installDataDirTripwire, which main.js calls at the top of the file.
  'src/main/dir-tripwire.js': ['fs-native-extensions'],
}

const BUILT_IN = new Set(['electron', ...builtinModules, ...builtinModules.map((name) => `node:${name}`)])
const LOAD = /\b(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g

function lateLoads(file) {
  const found = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue
    for (const match of line.matchAll(LOAD)) {
      const before = line.slice(0, match.index)
      if (/^\s/.test(line) || /=>|\bfunction\b/.test(before)) found.push(match[1])
    }
  }
  return found
}

const resolved = (dir, spec) => (spec.startsWith('.') ? path.resolve(dir, /\.\w+$/.test(spec) ? spec : `${spec}.js`) : spec)

test('REGRESSION (FIX-820: "Cannot find module \'./command-line-install.js\'" at start): every module main loads inside a function is loaded at boot', (t) => {
  const { BOOT_MODULES } = require('../../src/main/boot-modules.js')
  const atBoot = new Set(BOOT_MODULES.map((spec) => resolved(MAIN, spec)))

  for (const spec of BOOT_MODULES) {
    if (spec.startsWith('.')) t.ok(existsSync(resolved(MAIN, spec)), `${spec} exists`)
  }
  t.ok(atBoot.has(path.join(MAIN, 'command-line-install.js')), 'the command line\'s install is among them')

  const missing = new Set()
  for (const name of readdirSync(MAIN).filter((entry) => entry.endsWith('.js'))) {
    const rel = `src/main/${name}`
    for (const spec of lateLoads(path.join(MAIN, name))) {
      if (BUILT_IN.has(spec) || AT_BOOT_ANYWAY[rel]?.includes(spec)) continue
      if (!atBoot.has(resolved(MAIN, spec))) missing.add(`${rel}: ${spec}`)
    }
  }
  t.alike([...missing], [], 'none is left to its first use')
})

test('main loads them before its first getPear, which opens the updater\'s window', (t) => {
  const ready = readFileSync(path.join(MAIN, 'main.js'), 'utf8').split('app.whenReady()')[1]
  const boot = ready.indexOf('loadBootModules()')
  t.ok(boot > ready.indexOf('preloadAsarCache()') && boot < ready.indexOf('getPear()'))
})
