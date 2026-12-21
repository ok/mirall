import test from 'brittle'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { createRequire } from 'module'
import { fileURLToPath } from 'url'
import path from 'path'
import { preloadEntrypoints, entrypointFor, pipeOwnerProbeEntrypoint, bareSidecarRoot } from '../../src/main/worker-entrypoints.js'
import { MAIN_WORKER_SPEC, WORKER_SPECS } from '../../src/shared/contract/workers.js'
import { PIPE_OWNER_PROBE_SPEC } from '../../src/shared/contract/pipe-owner.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(here, '..', '..')
const require = createRequire(import.meta.url)

// REGRESSION (FIX-H5-1: a specifier that missed the allowlist fell through to
// `require.resolve(path.join(__dirname, '..', '..', specifier))`, so any string the renderer handed
// pear:startWorker became a path this process resolved and pear.run() executed — with the bootstrap
// frame, which carries identityKEK. Refusing BEFORE resolution is the property, so the injected
// resolver doubles as the assertion.)
test('REGRESSION (FIX-H5-1): a specifier outside the allowlist is refused instead of resolved', (t) => {
  const resolved = []
  // `entrypoints` is module state shared with every other test in this process, and the injected
  // resolver fills it with paths require.resolve never returned. Put the real ones back.
  t.teardown(() => preloadEntrypoints(REPO))
  preloadEntrypoints(REPO, (p) => { resolved.push(p); return p })
  const afterPreload = resolved.length

  t.is(entrypointFor('/src/worker/main.js'), path.join(REPO, '/src/worker/main.js'), 'the declared spec resolves')

  for (const bad of ['/src/renderer/main.tsx', '../../../tmp/evil.js', '/etc/passwd', '']) {
    t.exception(() => entrypointFor(bad), `'${bad}' is refused`)
  }
  t.is(resolved.length, afterPreload, 'and none of them was ever resolved')
})

// REGRESSION (FIX-H5-2: the fallthrough itself. A ratchet rather than a behavioural test, because
// getWorker cannot be imported — main.js requires electron at module top.)
test('REGRESSION (FIX-H5-2): main no longer resolves an arbitrary specifier', (t) => {
  const src = readFileSync(path.join(REPO, 'src', 'main', 'main.js'), 'utf8')
  t.absent(/require\.resolve\(path\.join\(__dirname, '\.\.', '\.\.', specifier\)\)/.test(src),
    'the spawn fallthrough is gone')
})

test('the allowlist is the contract WORKER_SPECS', (t) => {
  const resolved = []
  t.teardown(() => preloadEntrypoints(REPO))
  preloadEntrypoints(REPO, (p) => { resolved.push(p); return p })
  t.alike(resolved, [...[...WORKER_SPECS, PIPE_OWNER_PROBE_SPEC].map((spec) => path.join(REPO, spec)), 'bare-sidecar'], 'the workers, main’s own owner probe, and the back end’s package')
})

// The owner probe is main's helper, started by main alone: it is resolved with the workers so it
// survives the updater's noAsar window, and no specifier a window can send reaches it.
test('the owner probe is resolved at boot and is not a worker a window can start', (t) => {
  t.is(pipeOwnerProbeEntrypoint(), require.resolve(path.join(REPO, PIPE_OWNER_PROBE_SPEC)))
  t.absent(WORKER_SPECS.includes(PIPE_OWNER_PROBE_SPEC))
  t.exception(() => entrypointFor(PIPE_OWNER_PROBE_SPEC), 'asked for as a worker, it is refused')
})

// The sandboxed preload cannot import the contract (its `require` resolves only Electron builtins),
// so the literal there is duplication the sandbox forces. This is the price of admission.
test('preload asks only for a declared specifier', (t) => {
  const src = readFileSync(path.join(REPO, 'src', 'preload', 'preload.js'), 'utf8')
  const decl = src.match(/const WORKER_SPECS = new Set\(\[([^\]]*)\]\)/)
  t.ok(decl, 'preload declares its own allowlist')
  const specs = [...decl[1].matchAll(/'([^']+)'/g)].map((m) => m[1])
  t.alike(specs.sort(), [...WORKER_SPECS].sort(), 'and it matches the contract')
})

// The renderer used to take WORKER_SPECS[0]. An allowlist is a set, so position means nothing:
// adding a second entry ahead of the main worker would have repointed the renderer's entire IPC
// channel with every gate still green. It names the worker now, and the contract derives the
// allowlist from that name.
test('the renderer names its worker through the contract, not by position', (t) => {
  const src = readFileSync(path.join(REPO, 'src', 'renderer', 'ipc', 'ipc.ts'), 'utf8')
  t.ok(/const WORKER_SPEC = MAIN_WORKER_SPEC/.test(src), 'WORKER_SPEC is the named main worker')
  t.absent(/WORKER_SPECS\s*\[/.test(src), 'and nothing indexes the allowlist')
  // Any quote style: the old check only matched single quotes, so a double-quoted literal passed.
  t.absent(/['"`]\/src\/worker\//.test(src), 'no literal specifier is left behind')
  t.is(WORKER_SPECS[0], MAIN_WORKER_SPEC, 'the allowlist is derived from the name')
})

// preloadAsarCache() walks assets/ with readdirSync and has no catch, so an ENOENT there (a source
// checkout with no assets/dist) aborted the rest of the function. When preloadEntrypoints ran last,
// that left the allowlist EMPTY — and since the allowlist is now the only thing pear:startWorker
// resolves against, main would refuse to spawn its own declared worker.
test('the allowlist is resolved before anything in boot that can throw', (t) => {
  const { preloadAsarCache } = require('../../src/main/app-protocol.js')
  // A source checkout that has its worker but no built assets/ — the shape that emptied the
  // allowlist when the entrypoints were resolved after the walk.
  const root = mkdtempSync(path.join(tmpdir(), 'mirall-no-assets-'))
  mkdirSync(path.join(root, 'src', 'worker'), { recursive: true })
  writeFileSync(path.join(root, 'src', 'worker', 'main.js'), '')
  t.exception(() => preloadAsarCache({ repoRoot: root }), 'the assets walk throws with no assets/')
  t.ok(entrypointFor(MAIN_WORKER_SPEC), 'and the allowlist is already resolved, so the worker can still spawn')
  t.teardown(() => { preloadEntrypoints(REPO); rmSync(root, { recursive: true, force: true }) })
})

// The login service's command names the back end's program, which lives in the bare-sidecar
// package. While the updater works, the main process cannot resolve anything inside its own archive
// (wrapWithNoAsar), and a start of the app overlaps that at random.
test('REGRESSION (FIX-818: "Cannot find module \'bare-sidecar\'" at start with the login service on): the back end\'s package is resolved at boot and never again', (t) => {
  const resolved = []
  t.teardown(() => preloadEntrypoints(REPO))
  preloadEntrypoints(REPO, (p) => { resolved.push(p); return p === 'bare-sidecar' ? path.join(REPO, 'node_modules', 'bare-sidecar', 'index.js') : p })
  const afterPreload = resolved.length
  t.is(bareSidecarRoot(), path.join(REPO, 'node_modules', 'bare-sidecar'))
  t.is(resolved.length, afterPreload, 'asking for it later resolves nothing')

  const src = readFileSync(path.join(REPO, 'src', 'main', 'main.js'), 'utf8')
  t.absent(/require\.resolve\(/.test(src), 'and main.js resolves no module path of its own, at any time')
})

// The same window refuses a module's first load, so what the service code loads at first use is
// loaded at boot. The tripwire stands for the window: after the boot-time load, building the
// service's command and comparing its definition ask the module loader for nothing.
test('REGRESSION (FIX-818): the login service\'s modules are loaded at boot, before the updater\'s window, and nothing is loaded at first use', (t) => {
  const Module = require('module')
  const backendService = require('../../src/main/backend-service.js')
  const serviceControl = require('../../src/main/service-control.js')
  require('../../src/main/boot-modules.js').loadBootModules()

  const asked = []
  const resolveFilename = Module._resolveFilename
  Module._resolveFilename = function (request, ...rest) { asked.push(request); return resolveFilename.call(this, request, ...rest) }
  t.teardown(() => { Module._resolveFilename = resolveFilename })
  const command = backendService.serviceCommand({ isPackaged: true, installKind: 'dmg', bare: '/app/bare', entry: '/app/main.js', dataDir: '/data' })
  const names = { label: 'app.mirall.test', unit: 'mirall-test.service', task: 'Mirall Test' }
  // Windows' definition asks the system for the user, which only Windows answers.
  for (const platform of ['darwin', 'linux']) serviceControl.compare({ names, command, platform })
  Module._resolveFilename = resolveFilename
  t.alike(asked.filter((request) => !request.startsWith('node:') && !Module.builtinModules.includes(request)), [], 'the module loader is asked for nothing')

  const ready = readFileSync(path.join(REPO, 'src', 'main', 'main.js'), 'utf8').split('app.whenReady()')[1]
  const boot = ready.indexOf('loadBootModules()')
  t.ok(boot > ready.indexOf('preloadAsarCache()') && boot < ready.indexOf('getPear()'), 'main loads them before its first getPear, which opens the window')
})
