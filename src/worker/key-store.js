// The worker's key store (shared/core/key-store.js), opened for the build this is. An installed build
// uses the system store, and on Linux falls back to the key file where no Secret Service answers. A
// development build uses none unless its command line names one, so a run from a checkout never
// reads or writes the item an installed app keeps.
import os from 'bare-os'
import { systemKeyStore, withKeyFile, keyFileStore } from '../shared/core/key-store.js'
import { keyFile } from '../shared/core/key-files.js'
import { keyringPackage } from '../shared/core/keyring-package.js'

export const KEY_STORE_CHOICE = Object.freeze({ SYSTEM: 'system', FILE: 'file' })

// A build whose module does not load has no store: every call fails the way a system without one
// fails, so Linux still falls back to the key file.
function unloadable(reason) {
  return class {
    constructor() {
      throw new Error('the system store module did not load: ' + reason)
    }
  }
}

// Imported by name: the library's own entry script reads Node's `process`, which Bare has not.
async function loadEntry(log) {
  try {
    const loaded = await import(keyringPackage(os.platform(), os.arch()))
    return (loaded.default ?? loaded).AsyncEntry
  } catch (err) {
    log.warn('identity: no system store module for this build: ' + (err?.message ?? err))
    return unloadable(err?.message ?? String(err))
  }
}

/**
 * @param {{ choice: string | null, storage: string, log: { warn: (line: string) => void } }} input
 * @returns {Promise<import('../shared/core/key-store.js').KeyStore | null>}
 */
export async function openKeyStore({ choice, storage, log }) {
  if (!choice) return null
  const file = keyFile(storage)
  if (choice === KEY_STORE_CHOICE.FILE) return keyFileStore(file)
  const system = systemKeyStore({ Entry: await loadEntry(log), account: storage })
  return os.platform() === 'linux' ? withKeyFile(system, file) : system
}
