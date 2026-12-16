// The sealed form of the relay member seed in relay-ticket.enc: {v: 2, nonce, ciphertext},
// XChaCha20-Poly1305 under a subkey of the identity KEK. Runtime-agnostic, so main writes it and the
// back end opens it without Electron. The other form, under Electron safeStorage, only main can read.
import sodium from 'sodium-native'
import b4a from 'b4a'

const HEX_32 = /^[0-9a-f]{64}$/
const SEALED_VERSION = 2
const AAD = b4a.from('mirall/relay-ticket/v2')
const SUBKEY_CONTEXT = b4a.from('relaytkt')
const SUBKEY_ID = 1
const NONCE_BYTES = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES
const TAG_BYTES = sodium.crypto_aead_xchacha20poly1305_ietf_ABYTES

// The KEK also wraps identity.enc; the vault gets its own subkey so no key serves two primitives.
function sealingKey(kekHex) {
  if (typeof kekHex !== 'string' || !HEX_32.test(kekHex)) throw new Error('a sealed relay seed needs the identity key')
  const key = b4a.alloc(sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES)
  sodium.crypto_kdf_derive_from_key(key, SUBKEY_ID, SUBKEY_CONTEXT, b4a.from(kekHex, 'hex'))
  return key
}

/**
 * A sealed envelope of any version, or null for a safeStorage blob (binary, never a JSON object with
 * a version).
 * @param {Uint8Array} raw
 */
function parseRelaySeedEnvelope(raw) {
  let env
  try { env = JSON.parse(b4a.toString(raw, 'utf-8')) } catch { return null }
  return typeof env?.v === 'number' ? env : null
}

/** @param {Uint8Array} raw */
export function isSealedRelaySeed(raw) {
  return parseRelaySeedEnvelope(raw) !== null
}

/** @param {string} seedHex @param {string} kekHex @returns {Uint8Array} */
export function sealRelaySeed(seedHex, kekHex) {
  if (!HEX_32.test(seedHex)) throw new Error('relay seed must be 32 hex-encoded bytes')
  const key = sealingKey(kekHex)
  const nonce = b4a.alloc(NONCE_BYTES)
  sodium.randombytes_buf(nonce)
  const seed = b4a.from(seedHex, 'hex')
  const ciphertext = b4a.alloc(seed.length + TAG_BYTES)
  sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(ciphertext, seed, AAD, null, nonce, key)
  return b4a.from(JSON.stringify({ v: SEALED_VERSION, nonce: b4a.toString(nonce, 'base64'), ciphertext: b4a.toString(ciphertext, 'base64') }))
}

/**
 * The seed in a sealed vault. Throws on a safeStorage blob, an unknown version, a wrong key or a
 * tampered file: the AEAD tag covers the ciphertext and the AAD.
 * @param {Uint8Array} raw @param {string} kekHex @returns {string}
 */
export function openRelaySeed(raw, kekHex) {
  const env = parseRelaySeedEnvelope(raw)
  if (!env) throw new Error('not a sealed relay seed')
  if (env.v !== SEALED_VERSION) throw new Error(`unsupported sealed relay seed version ${env.v}`)
  const ciphertext = b4a.from(String(env.ciphertext), 'base64')
  const nonce = b4a.from(String(env.nonce), 'base64')
  if (nonce.length !== NONCE_BYTES || ciphertext.length < TAG_BYTES) throw new Error('malformed sealed relay seed')
  const seed = b4a.alloc(ciphertext.length - TAG_BYTES)
  sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(seed, null, ciphertext, AAD, nonce, sealingKey(kekHex))
  const hex = b4a.toString(seed, 'hex')
  if (!HEX_32.test(hex)) throw new Error('malformed sealed relay seed')
  return hex
}
