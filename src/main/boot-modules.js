'use strict'

// What main would otherwise load at first use, loaded at boot instead. While the updater works, the
// main process cannot read its own archive (updater.js, wrapWithNoAsar), and a first load that falls
// into that window fails with "Cannot find module": at random, since a start, a quit and a settings
// change can each overlap an update check. A test holds every load inside a function to this list
// (test/invariants/main-boot-modules.test.js).
const BOOT_MODULES = [
  './asar-spawn.js',
  './backend-service.js',
  './command-line-install.js',
  './identity-kek.js',
  './notifications.js',
  './relay-secret.js',
  './service-control.js',
  './worker-entrypoints.js',
  '../shared/contract/limits.js',
  '../shared/contract/themes.js',
  '../shared/core/back-end-program.js',
  '../shared/core/command-line-path.js',
  '../shared/core/diagnostics-redact.js',
  '../shared/core/owner-acl.js',
  '../shared/core/service-definitions.js',
]

function loadBootModules() {
  for (const spec of BOOT_MODULES) require(spec)
}

module.exports = { BOOT_MODULES, loadBootModules }
