// The at-rest secret files and where each may live. A reader looks inside the store directory first,
// then beside it. A file that exists is rewritten where it is. Where a new one is created follows the
// store's identity (placeSecretFile): a build that finds no identity.enc where it looks mints a
// different identity over the existing data, so a store's files never sit half in one place.
export const SECRET_FILE = Object.freeze({
  IDENTITY: 'identity.enc',
  KEK: 'kek.enc',
  SPACE_KEYS: 'space-keys.enc',
  RELAY_TICKET: 'relay-ticket.enc',
  MANAGED: 'managed.enc',
  INSTANCE: 'instance-key.json',
})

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

// Where a writer puts the space keys or the relay seed: the file that exists, else inside the store
// when the store's identity is there, else beside it. The identity's own place is chosen once, when
// it is first created (identity.js).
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
  const inStore = exists(join(storagePath, SECRET_FILE.IDENTITY))
  return { file: inStore ? inside : beside, exists: false, inStore }
}
