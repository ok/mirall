import fs from 'bare-fs'
import path from 'bare-path'
import crypto from 'hypercore-crypto'
import b4a from 'b4a'
import { wrap, unwrap, open, seal } from './identity-envelope.js'
import { deriveKeyPair } from './identity-keys.js'
import { writeFileAtomic } from './atomic-file.js'
import { openStore, hasKeyPairCore } from './store.js'
import { AppError } from './errors.js'
import { CODES } from '../contract/errors.js'
import { SECRET_FILE, STORE_MARKER, IDENTITY_GUARD, isIdentityGuard } from '../contract/secret-files.js'
import { ADOPT_FILE } from './identity-adopt.js'

const insideFile = (storagePath) => path.join(storagePath, SECRET_FILE.IDENTITY)
const besideFile = (storagePath) => path.join(path.dirname(storagePath), SECRET_FILE.IDENTITY)
const readText = (file) => b4a.toString(fs.readFileSync(file))
const isGuardFile = (file) => fs.existsSync(file) && isIdentityGuard(readText(file))

// The v2 header is authenticated, so its version and provider cannot be changed without failing the unlock.
const identityAad = (sealed) => b4a.from(`mirall-identity|${sealed.v}|${sealed.provider}`)

const unreadable = (why) => new AppError(CODES.IDENTITY_UNLOCK_FAILED, `identity: ${why}`)

// An envelope that cannot even be parsed locks the identity like one the key cannot open: either way
// the user resolves it with a recovery key or by starting fresh, never by a worker that crashes.
function readEnvelope(file) {
  if (isGuardFile(file)) throw unreadable('the identity is missing from the store, and only the guard is in its old place')
  let sealed
  try {
    sealed = JSON.parse(b4a.toString(fs.readFileSync(file)))
  } catch {
    throw unreadable('the envelope is unreadable')
  }
  if (!sealed || typeof sealed !== 'object' || typeof sealed.nonce !== 'string' || typeof sealed.ciphertext !== 'string') {
    throw unreadable('the envelope is malformed')
  }
  return sealed
}

function unsealMasterSecret(sealed, kek) {
  const box = { nonce: b4a.from(sealed.nonce, 'base64'), ciphertext: b4a.from(sealed.ciphertext, 'base64') }
  if (sealed.v === 1) return unwrap(box, kek)
  if (sealed.v === 2) return open(box, kek, identityAad(sealed))
  throw unreadable(`unsupported envelope version ${sealed.v}`)
}

// v2 is read since 1.12.0 and is the only format written; v1 is still read, from a release before 1.16.
function envelopeBytes(masterSecret, kek, providerName, v = 2) {
  const header = { v, provider: providerName }
  const { nonce, ciphertext } = v === 2 ? seal(masterSecret, kek, identityAad(header)) : wrap(masterSecret, kek)
  return b4a.from(JSON.stringify({
    ...header,
    nonce: b4a.toString(nonce, 'base64'),
    ciphertext: b4a.toString(ciphertext, 'base64'),
  }))
}

// Resolves the master secret M, wrapped on disk in identity.enc (see contract/secret-files.js for where).
// Once the envelope exists, M lives only there and every writable core derives from
// it (store.js), so the RocksDB seed never needs to equal the identity.
//
// M must never linger as the store's persisted RocksDB seed: setSeed is a plain
// RocksDB Put, so a replaced value survives in superseded SST/WAL blocks until a
// compaction that may never run — a copied store directory would leak the identity.
// The no-envelope case therefore splits:
//   - fresh install  → M is an independent random value; the store keeps its own
//     random seed (identity-irrelevant), so there is nothing to scrub.
//   - migrating install (a store written before the envelope existed, cores already
//     derived from the seed) → M must stay that seed to preserve identity, then
//     replace + best-effort drop the old seed blocks.
// "Migrating" is detected by whether identity-bearing cores already exist — the exact
// condition under which the seed equals the identity. (getSeed() can't distinguish:
// the Corestore constructor auto-readies and persists a random seed for fresh installs.)
// The envelope is wrapped + fsynced BEFORE any destructive seed mutation so a crash
// never loses identity.
//
// The envelope lives inside the store directory in v2. The store is open by then, so its CORESTORE
// file exists (secret-files.js). One found beside it, from a release before 1.16 or an adopted key,
// moves in (settleEnvelope); a guard alone in the old place locks the identity instead of minting one.
export async function resolveMasterSecret({ store, storagePath, provider }) {
  await store.ready()
  const file = fs.existsSync(insideFile(storagePath)) ? insideFile(storagePath) : besideFile(storagePath)
  // The provider is checked before it is asked for a key: one that must wait for input would
  // otherwise wait for a key that cannot open this envelope.
  const sealed = fs.existsSync(file) ? readEnvelope(file) : null
  if (sealed && sealed.provider !== provider.name) {
    throw new AppError(CODES.IDENTITY_PROVIDER_MISMATCH, `identity: sealed by provider "${sealed.provider}", not "${provider.name}"`)
  }
  const kek = await provider.getKEK()
  if (!kek) throw new AppError(CODES.IDENTITY_NO_KEK, 'identity: no unlock key available')

  if (sealed) {
    const M = unsealMasterSecret(sealed, kek)
    if (!M) throw new AppError(CODES.IDENTITY_UNLOCK_FAILED, 'identity unlock failed')
    await settleEnvelope(storagePath, { file, sealed, M, kek, provider })
    return M
  }

  const migrating = await hasExistingCores(store)
  const M = migrating ? b4a.from(store.primaryKey) : crypto.randomBytes(32)
  await writeFileAtomic(insideFile(storagePath), envelopeBytes(M, kek, provider.name))
  await guardOldPlace(storagePath, M, kek)

  if (migrating) {
    await store.storage.setSeed(crypto.randomBytes(32), { overwrite: true })
    await dropOldSeedBlocks(store)
  }
  return M
}

// Puts the envelope inside the store in v2, then the guard in the old place. Each write is atomic and
// the inside one comes first, so a crash leaves the identity readable and the next boot finishes.
async function settleEnvelope(storagePath, { file, sealed, M, kek, provider }) {
  if (file !== insideFile(storagePath) || sealed.v !== 2) {
    await writeFileAtomic(insideFile(storagePath), envelopeBytes(M, kek, provider.name))
  }
  await guardOldPlace(storagePath, M, kek)
}

// An envelope in the old place that holds this identity becomes the guard. One that does not is moved
// aside under a dated name rather than overwritten: nothing that might open another identity is lost.
async function guardOldPlace(storagePath, M, kek) {
  const beside = besideFile(storagePath)
  if (isGuardFile(beside)) return
  if (fs.existsSync(beside) && !holdsSecret(beside, M, kek)) {
    fs.renameSync(beside, `${beside}.superseded-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  }
  await writeFileAtomic(beside, b4a.from(IDENTITY_GUARD))
}

function holdsSecret(file, M, kek) {
  try {
    const opened = unsealMasterSecret(readEnvelope(file), kek)
    return !!opened && b4a.equals(opened, M)
  } catch {
    return false
  }
}

// Identity-bearing cores from a prior run mean the persisted seed is the identity and
// must be preserved as M. A fresh store has none (this runs before any core is created).
async function hasExistingCores(store) {
  for await (const _dk of store.storage.createDiscoveryKeyStream()) return true
  return false
}

// Best-effort: after replacing the seed, force RocksDB to rewrite its files so the old
// seed (= M) no longer lingers in superseded SST/WAL blocks. The strong guarantee is the
// fresh-install path above (M was never the seed); this only shrinks the migrating window.
async function dropOldSeedBlocks(store) {
  try {
    const db = store.storage.db
    if (typeof db?.flush === 'function') await db.flush()
    if (typeof db?.compactRange === 'function') await db.compactRange(null, null)
  } catch {}
}

// Replaces the envelope with M sealed under this machine's key: how a recovery key's identity is
// adopted. Inside the store once it exists, else beside it, where the next boot moves it in. Atomic,
// so a crash leaves the old envelope or the new one, never neither.
export async function sealMasterSecret({ storagePath, provider, masterSecret }) {
  const file = fs.existsSync(path.join(storagePath, STORE_MARKER)) ? insideFile(storagePath) : besideFile(storagePath)
  await sealInto(file, provider, masterSecret)
}

// The same envelope, for a key adopted while the store is open: the next worker moves it into place
// before the store opens (identity-adopt.js).
export async function sealPendingAdoption({ storagePath, provider, masterSecret }) {
  await sealInto(path.join(path.dirname(storagePath), ADOPT_FILE), provider, masterSecret)
}

// The open identity sealed under another key of this machine's, for a host whose key is not the one
// that opened it. An adoption still waiting for the next boot is sealed again with it.
/** @param {{ storagePath: string, from: { name: string, getKEK: () => Promise<Uint8Array> }, to: { name: string, getKEK: () => Promise<Uint8Array> } }} keys */
export async function resealIdentity({ storagePath, from, to }) {
  const pending = path.join(path.dirname(storagePath), ADOPT_FILE)
  for (const file of [insideFile(storagePath), ...(fs.existsSync(pending) ? [pending] : [])]) {
    const masterSecret = unsealMasterSecret(readEnvelope(file), await from.getKEK())
    if (!masterSecret) throw unreadable('the envelope does not open with the key in use')
    await sealInto(file, to, masterSecret)
    b4a.fill(masterSecret, 0)
  }
}

async function sealInto(file, provider, masterSecret) {
  const kek = await provider.getKEK()
  if (!kek) throw new AppError(CODES.IDENTITY_NO_KEK, 'identity: no unlock key available')
  await writeFileAtomic(file, envelopeBytes(masterSecret, kek, provider.name))
}

// Whether a store already holds data, and whether that data is M's: the profile core is derived from
// M, so it is on disk exactly when the store was written under this identity.
export async function storeHoldsIdentity(store, masterSecret) {
  await store.ready()
  return {
    hasCores: await hasExistingCores(store),
    holdsProfile: await hasKeyPairCore(store, deriveKeyPair(masterSecret, 'profile').publicKey),
  }
}

// The same question for the store a locked worker's failed boot closed, opened the one way stores
// open (it waits out a lock the previous close is still releasing).
export async function storageHoldsIdentity(storagePath, masterSecret) {
  const store = await openStore(storagePath)
  try {
    return await storeHoldsIdentity(store, masterSecret)
  } finally {
    await store.close()
  }
}
