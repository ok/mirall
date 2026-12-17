// The at-rest secret files and where each may live. They belong inside the store directory, once the
// store exists: hypercore-storage moves every entry it does not know out of a store directory that has
// no CORESTORE into db/ when the store opens, so nothing of ours may sit there before. A reader looks
// inside first, then beside, where a file created before the store, or by a release before 1.16, is
// found until the worker moves it in. In the old place of identity.enc a guard stays, so a build that
// reads only there fails instead of minting a different identity over the data.
export const SECRET_FILE = Object.freeze({
  IDENTITY: 'identity.enc',
  KEK: 'kek.enc',
  // The KEK as text, owner-only, on a system with no store to keep it in (core/key-store.js).
  KEK_FILE: 'kek.key',
  SPACE_KEYS: 'space-keys.enc',
  RELAY_TICKET: 'relay-ticket.enc',
  MANAGED: 'managed.enc',
  INSTANCE: 'instance-key.json',
})

// The file whose presence says the store exists.
export const STORE_MARKER = 'CORESTORE'

// Not JSON, so a release before 1.12, which reads identity.enc only beside the store, fails to parse
// it and stops; 1.12 and later read inside first and see it only when the identity there is missing,
// which locks the identity rather than minting a new one.
export const IDENTITY_GUARD = 'mirall: this identity moved into app-storage/ and opens with Mirall 1.16 or later\n'

/** @param {string} text @returns {boolean} */
export function isIdentityGuard(text) {
  return text === IDENTITY_GUARD
}

/**
 * @param {string} storagePath
 * @param {string} name
 * @param {{ join: (...parts: string[]) => string, dirname: (p: string) => string, exists: (p: string) => boolean }} fs
 * @returns {string}
 */
export function resolveSecretFile(storagePath, name, { join, dirname, exists }) {
  const inside = join(storagePath, name)
  return exists(inside) ? inside : join(dirname(storagePath), name)
}

// Where a writer puts a secret file: the one that exists, inside first; else inside the store once the
// store exists, else beside it.
/**
 * @param {string} storagePath
 * @param {string} name
 * @param {{ join: (...parts: string[]) => string, dirname: (p: string) => string, exists: (p: string) => boolean }} fs
 * @returns {{ file: string, exists: boolean, inStore: boolean }}
 */
export function placeSecretFile(storagePath, name, { join, dirname, exists }) {
  const inside = join(storagePath, name)
  if (exists(inside)) return { file: inside, exists: true, inStore: true }
  const beside = join(dirname(storagePath), name)
  if (exists(beside)) return { file: beside, exists: true, inStore: false }
  const inStore = exists(join(storagePath, STORE_MARKER))
  return { file: inStore ? inside : beside, exists: false, inStore }
}
