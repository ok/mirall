const electron = require('electron')
const fs = require('fs')
const path = require('path')
const { SECRET_FILE, STORE_MARKER, resolveSecretFile, placeSecretFile } = require('../shared/contract/secret-files.js')
const crypto = require('crypto')

// The os-keychain provider's host side: a random KEK held under Electron
// safeStorage (Keychain / DPAPI / libsecret), persisted as kek.enc (where: see
// contract/secret-files.js). main hands the worker the KEK hex over its socket (worker-host.js) —
// never M — so a copied app-storage without the OS credential cannot unwrap identity.enc.
const fsOps = { join: path.join, dirname: path.dirname, exists: fs.existsSync }
const kekFile = (storagePath) => resolveSecretFile(storagePath, SECRET_FILE.KEK, fsOps)

const KEK_HEX = /^[0-9a-f]{64}$/
const UNREADABLE = '.unreadable-'

const stampOf = (date) => date.toISOString().replace(/\.\d+Z$/, '').replace(/:/g, '-')

function readKEK(file, safeStorage) {
  try {
    const kekHex = safeStorage.decryptString(fs.readFileSync(file))
    return KEK_HEX.test(kekHex) ? kekHex : null
  } catch {
    return null
  }
}

// kek.enc is created beside the store on a first start, before the store exists, and moves inside on
// the first start after (contract/secret-files.js). A rename on one file system is atomic. When both
// places hold one, the one inside is the key in use; the other is kept aside, not deleted.
function moveKEKIntoStore(storagePath, now) {
  if (!fs.existsSync(path.join(storagePath, STORE_MARKER))) return
  const inside = path.join(storagePath, SECRET_FILE.KEK)
  const beside = path.join(path.dirname(storagePath), SECRET_FILE.KEK)
  if (!fs.existsSync(beside)) return
  if (fs.existsSync(inside)) fs.renameSync(beside, `${beside}.unused-${stampOf(now)}`)
  else fs.renameSync(beside, inside)
}

function mintKEK(file, safeStorage) {
  const kekHex = crypto.randomBytes(32).toString('hex')
  const fd = fs.openSync(file, 'wx', 0o600)
  fs.writeSync(fd, safeStorage.encryptString(kekHex))
  fs.fsyncSync(fd)
  fs.closeSync(fd)
  return kekHex
}

// safeStorage/platform are injectable so the policy is unit-testable without
// Electron (require('electron') is a path string, not the API, outside a runtime).
function resolveKEKHex(storagePath, { safeStorage = electron.safeStorage, platform = process.platform, now = new Date() } = {}) {
  // On Linux a minimal desktop (tiling Wayland WM like Hyprland/Omarchy, a bare
  // Arch WM, headless) often has no running keyring daemon, so safeStorage would
  // refuse to start at all. Opt into the basic_text fallback (a fixed in-memory
  // key) so we degrade to 'weak' protection — identity.enc then leans on full-disk
  // encryption — instead of failing closed. No-op on macOS/Windows, and on Linux it
  // only engages when no libsecret/KWallet backend is found, so users with a real
  // keyring keep full protection (getSelectedStorageBackend stays non-basic_text).
  if (platform === 'linux') safeStorage.setUsePlainTextEncryption(true)
  if (!safeStorage.isEncryptionAvailable()) throw new Error('safeStorage unavailable')
  moveKEKIntoStore(storagePath, now)
  const file = kekFile(storagePath)
  if (fs.existsSync(file)) {
    const kekHex = readKEK(file, safeStorage)
    if (kekHex) return kekHex
    // This keychain cannot open kek.enc: it was reset, or the folder came from another machine or
    // account. The app still starts, the identity sealed under the old key locks for the user to
    // restore, and the unreadable key is kept in case the keychain can open it again.
    fs.renameSync(file, `${file}${UNREADABLE}${stampOf(now)}`)
    console.warn('[identity] kek.enc is unreadable with this keychain; kept it aside and minted a new key')
  }
  return mintKEK(placeSecretFile(storagePath, SECRET_FILE.KEK, fsOps).file, safeStorage)
}

// "Try again" on the locked screen: a set-aside key this keychain can open now (access granted
// again, the keychain item restored) goes back in place of the minted one, newest first. It is asked
// only of a worker that is locked on a key that could not open the identity (identity-retry.js): the
// current kek.enc seals nothing the identity needs while that holds, and is the key an open identity
// is sealed under once it does not.
function recoverUnreadableKEK(storagePath, { safeStorage = electron.safeStorage, now = new Date() } = {}) {
  const file = placeSecretFile(storagePath, SECRET_FILE.KEK, fsOps).file
  const prefix = SECRET_FILE.KEK + UNREADABLE
  // Set aside inside or beside the store, wherever kek.enc was when it was found unreadable.
  const candidates = [storagePath, path.dirname(storagePath)]
    .flatMap((dir) => listing(dir).filter((name) => name.startsWith(prefix)).map((name) => ({ name, dir })))
    .sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
  for (const { name, dir } of candidates) {
    const kekHex = readKEK(path.join(dir, name), safeStorage)
    if (!kekHex) continue
    if (fs.existsSync(file)) fs.renameSync(file, `${file}.unused-${stampOf(now)}`)
    fs.renameSync(path.join(dir, name), file)
    return kekHex
  }
  return null
}

function listing(dir) {
  try { return fs.readdirSync(dir) } catch { return [] }
}

function storageBackend(safeStorage = electron.safeStorage) {
  try { return safeStorage.getSelectedStorageBackend() } catch { return null }
}

module.exports = { resolveKEKHex, recoverUnreadableKEK, storageBackend }
