// The SCK vault: per-space content keys (SCK — the key that encrypts a space's catalogs;
// holding it is read access) kept in memory and persisted to space-keys.enc, wrapped by
// a vault key derived from the master secret. Each space holds its current epoch's key and
// the keys of earlier epochs (space-keys-codec.js); the file's plaintext stays in the shape a
// release before epochs reads until an entry leaves epoch 0. It lives inside the store in the v2
// envelope (contract/secret-files.js); one a release before 1.16 left beside the store, or in v1, is
// rewritten there when it is first read, and the copy beside is removed once the new one is written.
import b4a from 'b4a'
import { wrap, unwrap, open, seal } from '../core/identity-envelope.js'
import { SECRET_FILE, STORE_MARKER, placeSecretFile } from '../contract/secret-files.js'
import { getSpaceKeysVaultKey, getStoragePath } from '../core/store.js'
import { writeFileAtomic } from '../core/atomic-file.js'
import { Subsystem } from '../core/subsystem.js'
import { decodeVault, encodeVault, reservedSlots, setEntry, keyForEpoch } from './space-keys-codec.js'
import { backupHint } from '../storage/backup/backup-hints.js'
import { URGENCY } from '../storage/backup/schedule-rules.js'

// bare-fs/bare-path are loaded lazily so importing this module never needs the Bare runtime
// globals; only the vault's fs paths do, and those run in the worker.
let map = new Map()   // spaceId -> { epoch, key, history }
let reserved = {}
let envelopeVersion = null   // of the file in place; null until one is read or written

const toHex = (buf) => b4a.toString(buf, 'hex')

async function keysFile() {
  const path = (await import('bare-path')).default
  const fs = (await import('bare-fs')).default
  return placeSecretFile(getStoragePath(), SECRET_FILE.SPACE_KEYS, { join: path.join, dirname: path.dirname, exists: fs.existsSync })
}

// The v2 envelope authenticates its version, so a v1 reader's blob cannot pass for it.
const VAULT_AAD_V2 = b4a.from('mirall-space-keys|2')

function unsealVault(env, vault) {
  const box = { nonce: b4a.from(String(env.nonce), 'base64'), ciphertext: b4a.from(String(env.ciphertext), 'base64') }
  if (env.v === 1) return unwrap(box, vault)
  if (env.v === 2) return open(box, vault, VAULT_AAD_V2)
  throw new Error(`space-keys: unsupported envelope version ${env.v}`)
}

/** @internal production opens the key store through this file's own _open() */
export async function initSpaceKeys() {
  map = new Map()
  reserved = {}
  envelopeVersion = null
  const vault = getSpaceKeysVaultKey()
  if (!vault) return
  const fs = (await import('bare-fs')).default
  const { file, exists } = await keysFile()
  if (!exists) return
  const env = JSON.parse(b4a.toString(fs.readFileSync(file)))
  const plain = unsealVault(env, vault)
  if (!plain) throw new Error('space-keys: unlock failed')
  envelopeVersion = env.v
  const vaultPlain = JSON.parse(b4a.toString(plain))
  map = decodeVault(vaultPlain, b4a.from)
  reserved = reservedSlots(vaultPlain)
  await settleVault(file)
}

// Rewrites the vault inside the store in v2 once the store exists, then removes the copy beside it.
async function settleVault(file) {
  const fs = (await import('bare-fs')).default
  const path = (await import('bare-path')).default
  const storagePath = getStoragePath()
  const inside = path.join(storagePath, SECRET_FILE.SPACE_KEYS)
  if (!fs.existsSync(path.join(storagePath, STORE_MARKER))) return
  if (file !== inside || envelopeVersion !== 2) {
    envelopeVersion = 2
    await writeVault(inside)
  }
  fs.rmSync(path.join(path.dirname(storagePath), SECRET_FILE.SPACE_KEYS), { force: true })
}

// The key for one epoch, current or historical. The space record names the epoch an own core is
// at; a peer catalog's record names the epoch that decrypts it.
export function getContentKeyForEpoch(spaceId, epoch) {
  return keyForEpoch(map.get(spaceId), epoch)
}

// The highest epoch a key is held for, or null with none. A key offered for a later epoch is new;
// one for this epoch or an earlier one would replace what the vault was already told.
export function heldEpoch(spaceId) {
  return map.get(spaceId)?.epoch ?? null
}

// Every SCK we hold, history included, for the leftover scan: a core encrypted under one of them
// reads as garbage without it, and a leave keeps the vault entry — which is exactly when its
// leftovers show up.
export function listContentKeys() {
  const out = []
  for (const { key, history } of map.values()) {
    out.push(key)
    for (const h of history) out.push(h.key)
  }
  return out
}

export async function putContentKey(spaceId, sck, { epoch = 0 } = {}) {
  map.set(spaceId, setEntry(map.get(spaceId), epoch, b4a.from(sck), b4a.equals))
  await persist()
  backupHint(URGENCY.URGENT)
}

async function persist() {
  const { file, inStore } = await keysFile()
  envelopeVersion ??= inStore ? 2 : 1
  await writeVault(file)
}

async function writeVault(file) {
  const vault = getSpaceKeysVaultKey()
  if (!vault) throw new Error('space-keys: identity mode required to persist content keys')
  const plain = b4a.from(JSON.stringify(encodeVault(map, toHex, reserved)))
  const { nonce, ciphertext } = envelopeVersion === 2 ? seal(plain, vault, VAULT_AAD_V2) : wrap(plain, vault)
  const env = {
    v: envelopeVersion,
    nonce: b4a.toString(nonce, 'base64'),
    ciphertext: b4a.toString(ciphertext, 'base64'),
  }
  await writeFileAtomic(file, b4a.from(JSON.stringify(env)))
}

export class SpaceKeysVault extends Subsystem {
  async _open() { await initSpaceKeys() }

  async _close() {
    for (const buf of listContentKeys()) { try { b4a.fill(buf, 0) } catch {} }
    map = new Map()
    reserved = {}
    envelopeVersion = null
  }
}
