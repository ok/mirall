'use strict'

const path = require('node:path')
const { WORKER_SPECS } = require('../shared/contract/workers.js')
const { PIPE_OWNER_PROBE_SPEC } = require('../shared/contract/pipe-owner.js')

// Resolved at boot (preloadAsarCache) so require.resolve runs while process.noAsar is still false.
// Resolving lazily would race the OTA updater's noAsar window and surface as MODULE_NOT_FOUND.
const entrypoints = new Map()
// Main's own helper, resolved with the workers and kept off their list: no specifier names it.
let pipeOwnerProbe = null
// The package that holds the back end's program, which the login service's command names.
let bareSidecar = null

// `resolve` is injectable so the unit test can prove a refused specifier is never resolved at all.
function preloadEntrypoints(repoRoot, resolve = require.resolve) {
  entrypoints.clear()
  // Worker specifiers are repo-rooted ('/src/worker/main.js'); resolve against the package root so
  // the spec stays stable regardless of where in src/ the caller lives.
  for (const spec of WORKER_SPECS) entrypoints.set(spec, resolve(path.join(repoRoot, spec)))
  pipeOwnerProbe = resolve(path.join(repoRoot, PIPE_OWNER_PROBE_SPEC))
  bareSidecar = path.dirname(resolve('bare-sidecar'))
}

// The allowlist IS the check: an unknown specifier throws and is never resolved. Anything else
// would let a string the renderer hands pear:startWorker become a path pear.run() executes — with
// the bootstrap frame (which ends in identityKEK) handed to it. Defense in depth: the renderer is
// sandboxed and context-isolated, so reaching this needs renderer code execution first.
function entrypointFor(specifier) {
  const entrypoint = entrypoints.get(specifier)
  if (!entrypoint) throw new Error('refusing to spawn an unknown worker specifier: ' + specifier)
  return entrypoint
}

function pipeOwnerProbeEntrypoint() {
  if (!pipeOwnerProbe) throw new Error('the owner probe was not resolved at boot')
  return pipeOwnerProbe
}

function bareSidecarRoot() {
  if (!bareSidecar) throw new Error('the back end\'s package was not resolved at boot')
  return bareSidecar
}

module.exports = { preloadEntrypoints, entrypointFor, pipeOwnerProbeEntrypoint, bareSidecarRoot }
