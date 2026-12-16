import test from 'brittle'
import os from 'os'
import fs from 'fs'
import path from 'path'
import mod from '../../src/main/identity-kek.js'

const { resolveKEKHex, recoverUnreadableKEK, storageBackend } = mod

// A temp storage dir per call; kek.enc lands in dirname(storagePath).
function tmpStoragePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirall-kek-'))
  return path.join(dir, 'app-storage')
}

// Trivial reversible "cipher" so the kek.enc round-trip is observable.
const enc = (s) => Buffer.from('enc:' + s, 'utf8')
const dec = (buf) => buf.toString('utf8').replace(/^enc:/, '')

// Linux desktop with no running keyring daemon (Hyprland/Omarchy, bare WM, headless):
// backend is basic_text and isEncryptionAvailable() stays false until the app opts into
// the in-memory fallback via setUsePlainTextEncryption(true).
function linuxNoKeyring() {
  let plain = false
  const calls = []
  return {
    calls,
    setUsePlainTextEncryption(v) { plain = v; calls.push(v) },
    isEncryptionAvailable() { return plain },
    getSelectedStorageBackend() { return 'basic_text' },
    encryptString: enc,
    decryptString: dec,
  }
}

// Linux with a real backend (gnome-libsecret): available regardless of the opt-in, and
// the backend stays libsecret — the plaintext fallback must not downgrade it.
function linuxLibsecret() {
  const calls = []
  return {
    calls,
    setUsePlainTextEncryption(v) { calls.push(v) },
    isEncryptionAvailable() { return true },
    getSelectedStorageBackend() { return 'gnome_libsecret' },
    encryptString: enc,
    decryptString: dec,
  }
}

// macOS/Windows: Keychain/DPAPI available; getSelectedStorageBackend is Linux-only and
// throws off-Linux (storageBackend swallows it → null → 'protected').
function appleKeychain() {
  const calls = []
  return {
    calls,
    setUsePlainTextEncryption(v) { calls.push(v) },
    isEncryptionAvailable() { return true },
    getSelectedStorageBackend() { throw new Error('linux only') },
    encryptString: enc,
    decryptString: dec,
  }
}

test('REGRESSION (FIX-1: keyringless Linux degrades to weak, not fail-closed)', (t) => {
  const sp = tmpStoragePath()

  // The bug: without the Linux opt-in, a keyringless box reports encryption
  // unavailable and resolveKEKHex throws → "Mirall cannot start".
  t.exception(
    () => resolveKEKHex(sp, { safeStorage: linuxNoKeyring(), platform: 'darwin' }),
    /safeStorage unavailable/,
    'no opt-in → throws (pre-fix behaviour)'
  )

  // The fix: on Linux we opt into the basic_text fallback, so the same box resolves a
  // KEK and starts. main then maps basic_text → the already-built "weak" tier.
  const ss = linuxNoKeyring()
  const hex = resolveKEKHex(sp, { safeStorage: ss, platform: 'linux' })
  t.is(typeof hex, 'string')
  t.is(hex.length, 64, '32-byte KEK as hex')
  t.alike(ss.calls, [true], 'setUsePlainTextEncryption(true) called on Linux')
  t.ok(fs.existsSync(path.join(path.dirname(sp), 'kek.enc')), 'kek.enc persisted')
  t.is(storageBackend(ss), 'basic_text', 'backend reports basic_text → weak tier')
})

test('KEK persists: second resolve reads the same value back from kek.enc', (t) => {
  const sp = tmpStoragePath()
  const first = resolveKEKHex(sp, { safeStorage: linuxNoKeyring(), platform: 'linux' })
  const second = resolveKEKHex(sp, { safeStorage: linuxNoKeyring(), platform: 'linux' })
  t.is(second, first, 'decrypts the persisted KEK rather than minting a new one')
})

test('Linux with a real keyring keeps full protection (no downgrade)', (t) => {
  const sp = tmpStoragePath()
  const ss = linuxLibsecret()
  const hex = resolveKEKHex(sp, { safeStorage: ss, platform: 'linux' })
  t.is(hex.length, 64)
  t.is(storageBackend(ss), 'gnome_libsecret', 'backend stays libsecret → protected tier')
})

test('macOS resolves without touching the Linux plaintext opt-in', (t) => {
  const sp = tmpStoragePath()
  const ss = appleKeychain()
  const hex = resolveKEKHex(sp, { safeStorage: ss, platform: 'darwin' })
  t.is(hex.length, 64)
  t.alike(ss.calls, [], 'setUsePlainTextEncryption never called off-Linux')
  t.is(storageBackend(ss), null, 'Linux-only backend query → null → protected tier')
})

test('genuine unavailability still fails closed', (t) => {
  const sp = tmpStoragePath()
  const ss = appleKeychain()
  ss.isEncryptionAvailable = () => false
  t.exception(
    () => resolveKEKHex(sp, { safeStorage: ss, platform: 'darwin' }),
    /safeStorage unavailable/,
    'no secure storage anywhere → still throws (fatal dialog path preserved)'
  )
})

test('a kek.enc inside the store directory is read before the one beside it', (t) => {
  const sp = tmpStoragePath()
  fs.mkdirSync(sp)
  fs.writeFileSync(path.join(path.dirname(sp), 'kek.enc'), enc('bb'.repeat(32)))
  fs.writeFileSync(path.join(sp, 'kek.enc'), enc('aa'.repeat(32)))
  t.is(resolveKEKHex(sp, { safeStorage: appleKeychain(), platform: 'darwin' }), 'aa'.repeat(32))
})

test('a new kek.enc is created beside the store while the store does not exist yet', (t) => {
  const sp = tmpStoragePath()
  resolveKEKHex(sp, { safeStorage: appleKeychain(), platform: 'darwin' })
  t.ok(fs.existsSync(path.join(path.dirname(sp), 'kek.enc')))
  t.absent(fs.existsSync(path.join(sp, 'kek.enc')))
})

// A keychain that no longer opens kek.enc: reset, or a folder copied from another machine or account.
const resetKeychain = () => ({ ...appleKeychain(), decryptString: () => { throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString') } })

test('REGRESSION (MIR-30: an unreadable kek.enc stopped the app instead of locking the identity)', (t) => {
  const sp = tmpStoragePath()
  const dir = path.dirname(sp)
  fs.writeFileSync(path.join(dir, 'kek.enc'), enc('cc'.repeat(32)))
  const now = new Date('2026-09-29T10:00:00.000Z')
  const minted = resolveKEKHex(sp, { safeStorage: resetKeychain(), platform: 'darwin', now })
  t.is(minted.length, 64, 'the app starts with a new key, so the identity locks rather than the app failing')
  t.not(minted, 'cc'.repeat(32))
  t.ok(fs.existsSync(path.join(dir, 'kek.enc.unreadable-2026-09-29T10-00-00')), 'the unreadable key is kept, not overwritten')
  t.ok(fs.existsSync(path.join(dir, 'kek.enc')), 'and a new one is written')
})

test('Try again puts back a set-aside key the keychain can open now', (t) => {
  const sp = tmpStoragePath()
  const dir = path.dirname(sp)
  fs.writeFileSync(path.join(dir, 'kek.enc'), enc('cc'.repeat(32)))
  resolveKEKHex(sp, { safeStorage: resetKeychain(), platform: 'darwin', now: new Date('2026-09-29T10:00:00Z') })

  t.is(recoverUnreadableKEK(sp, { safeStorage: resetKeychain() }), null, 'still unreadable: nothing changes')
  t.is(recoverUnreadableKEK(sp, { safeStorage: appleKeychain(), now: new Date('2026-09-29T11:00:00Z') }), 'cc'.repeat(32),
    'readable again: the old key is back')
  t.is(resolveKEKHex(sp, { safeStorage: appleKeychain(), platform: 'darwin' }), 'cc'.repeat(32), 'and is the one resolved next')
  t.ok(fs.existsSync(path.join(dir, 'kek.enc.unused-2026-09-29T11-00-00')), 'the minted key is kept aside, not deleted')
})

// hypercore-storage moves unknown entries out of a store directory without CORESTORE, so kek.enc goes
// inside only once the store exists (contract/secret-files.js).
function openedStore() {
  const sp = tmpStoragePath()
  fs.mkdirSync(sp)
  fs.writeFileSync(path.join(sp, 'CORESTORE'), '')
  return sp
}

test('kek.enc moves inside the store on the first start after the store exists', (t) => {
  const sp = openedStore()
  fs.writeFileSync(path.join(path.dirname(sp), 'kek.enc'), enc('aa'.repeat(32)))
  t.is(resolveKEKHex(sp, { safeStorage: appleKeychain(), platform: 'darwin' }), 'aa'.repeat(32), 'the same key')
  t.ok(fs.existsSync(path.join(sp, 'kek.enc')), 'now inside')
  t.absent(fs.existsSync(path.join(path.dirname(sp), 'kek.enc')), 'and gone from beside')
})

test('a new kek.enc is created inside a store that exists', (t) => {
  const sp = openedStore()
  resolveKEKHex(sp, { safeStorage: appleKeychain(), platform: 'darwin' })
  t.ok(fs.existsSync(path.join(sp, 'kek.enc')))
  t.absent(fs.existsSync(path.join(path.dirname(sp), 'kek.enc')))
})

test('with a kek.enc in both places the one inside is used and the other is kept aside', (t) => {
  const sp = openedStore()
  const dir = path.dirname(sp)
  fs.writeFileSync(path.join(dir, 'kek.enc'), enc('bb'.repeat(32)))
  fs.writeFileSync(path.join(sp, 'kek.enc'), enc('aa'.repeat(32)))
  const now = new Date('2026-12-16T10:00:00Z')
  t.is(resolveKEKHex(sp, { safeStorage: appleKeychain(), platform: 'darwin', now }), 'aa'.repeat(32))
  t.ok(fs.existsSync(path.join(dir, 'kek.enc.unused-2026-12-16T10-00-00')), 'not deleted')
  t.absent(fs.existsSync(path.join(dir, 'kek.enc')))
})

test('Try again finds a key set aside beside the store after kek.enc moved inside', (t) => {
  const sp = openedStore()
  const dir = path.dirname(sp)
  fs.writeFileSync(path.join(dir, 'kek.enc.unreadable-2026-09-29T10-00-00'), enc('cc'.repeat(32)))
  resolveKEKHex(sp, { safeStorage: appleKeychain(), platform: 'darwin' })
  t.is(recoverUnreadableKEK(sp, { safeStorage: appleKeychain(), now: new Date('2026-12-16T11:00:00Z') }), 'cc'.repeat(32))
  t.is(resolveKEKHex(sp, { safeStorage: appleKeychain(), platform: 'darwin' }), 'cc'.repeat(32), 'back in place, inside the store')
  t.ok(fs.existsSync(path.join(sp, 'kek.enc.unused-2026-12-16T11-00-00')), 'the minted key is kept aside')
})
