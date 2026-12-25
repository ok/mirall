// The identity KEK where a back end can read it with no host: an item in the user's system store
// (Keychain, Credential Manager, Secret Service), one per data folder. It is a second place for the
// os-keychain provider's key, never another secret, so the envelope's provider name is unchanged.
// The back end is the only reader and the only writer: it stores the key a host handed over once
// that key has opened the identity, never mints one, and removes it when a host says the key is no
// longer to be kept.
//
// The store's class is injected, so the policy runs under any runtime: `Entry(service, account,
// options)` with promise-returning getPassword and setPassword, as @napi-rs/keyring's AsyncEntry.
import { isKeyHex } from './unlock-provider.js'

export const KEY_STORE_SERVICE = 'Mirall identity key'

// Why a read or a write did not reach the key. MISSING: the store answered and holds no item, which
// only a host's key can change. LOCKED: the store is there and closed, which the user's login opens.
// NONE: no store answers.
export const KEY_STORE_STATE = Object.freeze({ MISSING: 'missing', LOCKED: 'locked', NONE: 'none' })

// On Linux only the Secret Service counts as a store: the library's other choice, the kernel
// keyring, does not outlive the session.
const ENTRY_OPTIONS = Object.freeze({ linux: Object.freeze({ store: 'secret-service' }) })

// The library's code for a store that exists and refuses: a locked collection, a dismissed prompt.
const NO_ACCESS = 'NoStorageAccess'

// `weak`: the key also lies in the owner-only file, whether or not the store holds it.
/** @typedef {{ kek: string, state: null, weak?: true } | { kek: null, state: string }} KeyRead */
/** @typedef {{ stored: true, weak?: boolean } | { stored: false, state: string, reason: string }} KeyWrite */
/** @typedef {{ removed: true } | { removed: false, state: string, reason: string }} KeyRemoval */
/**
 * @typedef {{ read: () => Promise<KeyRead>, write: (kekHex: string) => Promise<KeyWrite>, remove: () => Promise<KeyRemoval> }} KeyStore
 */

/** @param {unknown} err */
function refusal(err) {
  const { code, message } = /** @type {{ code?: unknown, message?: unknown }} */ (err ?? {})
  return { state: code === NO_ACCESS ? KEY_STORE_STATE.LOCKED : KEY_STORE_STATE.NONE, reason: String(message ?? err) }
}

/**
 * @param {{ Entry: new (service: string, account: string, options?: object) => { getPassword: () => Promise<string | null>, setPassword: (value: string) => Promise<void>, deletePassword: () => Promise<boolean> },
 *   account: string, service?: string }} deps
 * @returns {KeyStore}
 */
export function systemKeyStore({ Entry, account, service = KEY_STORE_SERVICE }) {
  // Built per call: where no store answers the constructor is what throws.
  const entry = () => new Entry(service, account, ENTRY_OPTIONS)
  return {
    async read() {
      try {
        const value = await entry().getPassword()
        return isKeyHex(value) ? { kek: value, state: null } : { kek: null, state: KEY_STORE_STATE.MISSING }
      } catch (err) {
        return { kek: null, state: refusal(err).state }
      }
    },
    async write(kekHex) {
      try {
        await entry().setPassword(kekHex)
        return { stored: true }
      } catch (err) {
        return { stored: false, ...refusal(err) }
      }
    },
    // The library answers false for an item that was not there, and throws only for one it could
    // not delete.
    async remove() {
      try {
        await entry().deletePassword()
        return { removed: true }
      } catch (err) {
        return { removed: false, ...refusal(err) }
      }
    },
  }
}

// A system with no store keeps the key in an owner-only file, the weak protection the app reports.
// The file is read whenever the store has no key, and written only when no store answers: one that
// can still be read and fails a write answers, and the next opening tries it again. A key the store
// took makes the file a weaker copy, so it goes.
/**
 * @param {KeyStore} system
 * @param {{ read: () => string | null, write: (kekHex: string) => void, remove: () => void }} file
 * @returns {KeyStore}
 */
export function withKeyFile(system, file) {
  return {
    async read() {
      const found = await system.read()
      const kept = file.read()
      const kek = found.kek ?? kept
      if (!kek) return found
      return kept ? { kek, state: null, weak: true } : { kek, state: null }
    },
    async write(kekHex) {
      const wrote = await system.write(kekHex)
      if (wrote.stored) {
        file.remove()
        return wrote
      }
      if (wrote.state !== KEY_STORE_STATE.NONE || (await system.read()).state !== KEY_STORE_STATE.NONE) return wrote
      file.write(kekHex)
      return { stored: true, weak: true }
    },
    // The file goes whatever the store answers. With no store a file was the only copy; without one,
    // a store that does not answer now may still hold the key.
    async remove() {
      const kept = file.read() !== null
      file.remove()
      const gone = await system.remove()
      return kept && !gone.removed && gone.state === KEY_STORE_STATE.NONE ? { removed: true } : gone
    },
  }
}

/** @param {{ read: () => string | null, write: (kekHex: string) => void, remove: () => void }} file @returns {KeyStore} */
export function keyFileStore(file) {
  return {
    async read() {
      const kek = file.read()
      return kek ? { kek, state: null } : { kek: null, state: KEY_STORE_STATE.MISSING }
    },
    async write(kekHex) {
      file.write(kekHex)
      return { stored: true, weak: true }
    },
    async remove() {
      file.remove()
      return { removed: true }
    },
  }
}

// Stores the key an identity just opened with, unless the store already holds it. A key in the file
// is written again, which moves it into a store that answers by now.
/** @param {KeyStore} store @param {string} kekHex @returns {Promise<KeyWrite | { stored: true, held: true }>} */
export async function rememberKey(store, kekHex) {
  const held = await store.read()
  if (held.kek === kekHex && !held.weak) return { stored: true, held: true }
  return store.write(kekHex)
}
