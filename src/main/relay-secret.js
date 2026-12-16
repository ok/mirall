const electron = require('electron')
const fs = require('fs')
const path = require('path')
const { SECRET_FILE, STORE_MARKER, resolveSecretFile, placeSecretFile } = require('../shared/contract/secret-files.js')
const { sealRelaySeed, openRelaySeed, isSealedRelaySeed } = require('../shared/core/relay-seed.js')

// The member seed behind a private-relay ticket, at rest. It is a bearer credential — whoever holds
// it can present that member identity at that relay — so it does not go in config.json, which is
// plain text, lands in backups, and is the file a user copies when they move machines. It is
// written mode 0600 in relay-ticket.enc, in one of two forms: under Electron safeStorage, or sealed,
// {v: 2, nonce, ciphertext}, XChaCha20-Poly1305 under a subkey of the identity KEK, which a runtime
// without Electron can open and builds read since 1.12.0.
//
// A vault that exists is rewritten where it is and in the form it has. A new one is sealed inside the
// store once the store exists, and under safeStorage beside it before (contract/secret-files.js);
// settleRelaySeed brings an older one inside and sealed.
const HEX_32 = /^[0-9a-f]{64}$/

const fsOps = { join: path.join, dirname: path.dirname, exists: fs.existsSync }
const seedFile = (storagePath) => resolveSecretFile(storagePath, SECRET_FILE.RELAY_TICKET, fsOps)

function writeOwnerOnly(file, bytes) {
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

function readRelaySeedHex(storagePath, kekHex, { safeStorage = electron.safeStorage } = {}) {
  const file = seedFile(storagePath)
  try {
    if (!fs.existsSync(file)) return null
    const raw = fs.readFileSync(file)
    const hex = isSealedRelaySeed(raw) ? openRelaySeed(raw, kekHex) : safeStorage.decryptString(raw)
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
  const place = placeSecretFile(storagePath, SECRET_FILE.RELAY_TICKET, fsOps)
  const sealed = place.exists ? isSealedRelaySeed(fs.readFileSync(place.file)) : place.inStore
  writeOwnerOnly(place.file, sealed ? sealRelaySeed(seedHex, kekHex) : safeStorage.encryptString(seedHex))
}

// Once the store exists, the vault ends up inside it and sealed, so the back end can read it without
// main: a safeStorage vault is opened here, the only process that can, and sealed under the KEK; one
// beside the store moves in. The new file is in place before the old one goes, so an interrupted
// pass leaves a readable vault and finishes on the next start. A vault this keychain cannot open is
// left as it is, for main to keep handing over as before.
function settleRelaySeed(storagePath, kekHex, { safeStorage = electron.safeStorage } = {}) {
  if (!fs.existsSync(path.join(storagePath, STORE_MARKER)) || !kekHex) return
  const inside = path.join(storagePath, SECRET_FILE.RELAY_TICKET)
  const beside = path.join(path.dirname(storagePath), SECRET_FILE.RELAY_TICKET)
  const from = fs.existsSync(inside) ? inside : beside
  try {
    if (!fs.existsSync(from)) return
    const raw = fs.readFileSync(from)
    if (from !== inside || !isSealedRelaySeed(raw)) {
      const hex = isSealedRelaySeed(raw) ? openRelaySeed(raw, kekHex) : safeStorage.decryptString(raw)
      if (!HEX_32.test(hex)) throw new Error('the vault holds no seed')
      writeOwnerOnly(inside, sealRelaySeed(hex, kekHex))
    }
    fs.rmSync(beside, { force: true })
  } catch (err) {
    console.warn('[relay] could not move the member seed into the store:', err && err.message ? err.message : err)
  }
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
module.exports = { readRelaySeedHex, writeRelaySeedHex, settleRelaySeed, clearRelaySeed, seedFile, _sealForTests: sealRelaySeed }
