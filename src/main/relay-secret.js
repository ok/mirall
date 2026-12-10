const electron = require('electron')
const fs = require('fs')
const path = require('path')
const { SECRET_FILE, resolveSecretFile, placeSecretFile } = require('../shared/contract/secret-files.js')
const sodium = require('sodium-native')

// The member seed behind a private-relay ticket, at rest. It is a bearer credential — whoever holds
// it can present that member identity at that relay — so it does not go in config.json, which is
// plain text, lands in backups, and is the file a user copies when they move machines. It is
// written mode 0600 in relay-ticket.enc, in one of two forms: under Electron safeStorage, or sealed,
// {v: 2, nonce, ciphertext}, XChaCha20-Poly1305 under a subkey of the identity KEK, which a runtime
// without Electron can open and builds read since 1.12.0.
//
// A vault that exists is rewritten where it is and in the form it has. A new one follows the store's
// identity (contract/secret-files.js): sealed and inside the store when the identity is there,
// under safeStorage beside it otherwise, because an older build sharing the store that cannot read
// the vault silently loses the private relay.
const HEX_32 = /^[0-9a-f]{64}$/
const SEALED_VERSION = 2
const AAD = Buffer.from('mirall/relay-ticket/v2')
const SUBKEY_CONTEXT = Buffer.from('relaytkt')
const SUBKEY_ID = 1
const { crypto_aead_xchacha20poly1305_ietf_NPUBBYTES: NONCE_BYTES, crypto_aead_xchacha20poly1305_ietf_ABYTES: TAG_BYTES } = sodium

const seedFile = (storagePath) => resolveSecretFile(storagePath, SECRET_FILE.RELAY_TICKET, { join: path.join, dirname: path.dirname, exists: fs.existsSync })

// The KEK also wraps identity.enc; the vault gets its own subkey so no key serves two primitives.
function sealingKey(kekHex) {
  if (typeof kekHex !== 'string' || !HEX_32.test(kekHex)) throw new Error('a sealed relay seed needs the identity key')
  const key = Buffer.alloc(sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES)
  sodium.crypto_kdf_derive_from_key(key, SUBKEY_ID, SUBKEY_CONTEXT, Buffer.from(kekHex, 'hex'))
  return key
}

// A sealed envelope of any version, or null for a safeStorage blob (binary, never a JSON object with
// a version).
function parseEnvelope(raw) {
  let env
  try { env = JSON.parse(raw.toString('utf-8')) } catch { return null }
  return typeof env?.v === 'number' ? env : null
}

// A sealed envelope of a version this build does not know is an error, not a safeStorage blob.
function parseSealed(raw) {
  const env = parseEnvelope(raw)
  if (env && env.v !== SEALED_VERSION) throw new Error(`unsupported sealed relay seed version ${env.v}`)
  return env
}

function seal(seedHex, kekHex) {
  const key = sealingKey(kekHex)
  const nonce = Buffer.alloc(NONCE_BYTES)
  sodium.randombytes_buf(nonce)
  const seed = Buffer.from(seedHex, 'hex')
  const ciphertext = Buffer.alloc(seed.length + TAG_BYTES)
  sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(ciphertext, seed, AAD, null, nonce, key)
  return Buffer.from(JSON.stringify({ v: SEALED_VERSION, nonce: nonce.toString('base64'), ciphertext: ciphertext.toString('base64') }))
}

// Throws on a wrong key or a tampered file: the AEAD tag covers the ciphertext and the AAD.
function openSealed(env, kekHex) {
  const ciphertext = Buffer.from(String(env.ciphertext), 'base64')
  const nonce = Buffer.from(String(env.nonce), 'base64')
  if (nonce.length !== NONCE_BYTES || ciphertext.length < TAG_BYTES) throw new Error('malformed sealed relay seed')
  const seed = Buffer.alloc(ciphertext.length - TAG_BYTES)
  sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(seed, null, ciphertext, AAD, nonce, sealingKey(kekHex))
  return seed.toString('hex')
}

function readRelaySeedHex(storagePath, kekHex, { safeStorage = electron.safeStorage } = {}) {
  const file = seedFile(storagePath)
  try {
    if (!fs.existsSync(file)) return null
    const raw = fs.readFileSync(file)
    const sealed = parseSealed(raw)
    const hex = sealed ? openSealed(sealed, kekHex) : safeStorage.decryptString(raw)
    return HEX_32.test(hex) ? hex : null
  } catch (err) {
    // A vault we cannot read silently degrades the relay identity to an ephemeral key, and
    // the relay then stops admitting us with no diagnosable reason. Say so.
    console.warn('[relay] could not read the member seed:', err && err.message ? err.message : err)
    return null
  }
}

// `kekHex` is needed only for the sealed form; without it that write throws and the caller reports
// the seed as not saved.
function writeRelaySeedHex(storagePath, seedHex, { kekHex = null, safeStorage = electron.safeStorage } = {}) {
  if (!HEX_32.test(seedHex)) throw new Error('relay seed must be 32 hex-encoded bytes')
  const place = placeSecretFile(storagePath, SECRET_FILE.RELAY_TICKET, { join: path.join, dirname: path.dirname, exists: fs.existsSync })
  const sealed = place.exists ? parseEnvelope(fs.readFileSync(place.file)) !== null : place.inStore
  const bytes = sealed ? seal(seedHex, kekHex) : safeStorage.encryptString(seedHex)
  const file = place.file
  const tmp = file + '.tmp'
  const fd = fs.openSync(tmp, 'w', 0o600)
  try {
    fs.writeSync(fd, bytes)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, file)
}

// Throws rather than swallowing: a seed we failed to delete is a durable member identity the
// config no longer accounts for, and the node would keep presenting it on every later boot with
// nothing on screen to explain why. The caller reports the failure instead of claiming success.
// `force` already makes a missing file a no-op, so anything reaching the catch is real — a
// locked file on Windows, EPERM, a read-only volume.
function clearRelaySeed(storagePath) {
  fs.rmSync(seedFile(storagePath), { force: true })
}

// test seam: seedFile and _sealForTests are exported for tests only.
module.exports = { readRelaySeedHex, writeRelaySeedHex, clearRelaySeed, seedFile, _sealForTests: seal }
