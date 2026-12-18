// The factory for everything in the app's single Corestore: every bee and core
// is opened here. When the master secret M is set, every writable core's keyPair and
// every local encryption key derive from it (identity-keys.js), so the on-disk seed
// carries no identity. Also hosts the core-name registry + inventory diagnostics used
// to pin down which core a storage corruption belongs to.
import Corestore from 'corestore'
import Hyperbee from 'hyperbee'
import Hypercore from 'hypercore'
import b4a from 'b4a'
import { deriveKeyPair, deriveParticipationKeyPair, deriveParticipationId, deriveContentKey, deriveBackupWrapKey } from './identity-keys.js'
import { createLogger } from './logger.js'
import { buildRecoveryFile, identityPublicKeyHex } from './identity-recovery.js'
import { AppError } from './errors.js'
import { CODES } from '../contract/errors.js'
import { Subsystem } from './subsystem.js'
import { isHeld, resetRestoreHold } from './restore-hold.js'
import { assertNotTwinStopped, stopForTwin, resetTwinStop } from './twin-stop.js'
import { TWIN_REASON } from '../contract/twin-reason.js'
import { backupHint } from '../storage/backup/backup-hints.js'
import { URGENCY } from '../storage/backup/schedule-rules.js'

const log = createLogger('store')

let store
let epoch = 0
let storagePath
let masterSecret = null
let metadataKey = null
let overlayIndexKey = null
// Own participation ids, memoized per (space, suffix): every handshake to every socket reads one,
// and deriving it is a key-pair derivation plus a manifest hash. Cleared with M.
const participationIds = new Map()

// test seam — production opens the store through this file's own _open()
function initStore(path) {
  if (!path) throw new Error('initStore: storage path is required')
  storagePath = path
  store = new Corestore(path)
  epoch += 1
  return store
}

// A Corestore holds an exclusive OFD lock on <path>/CORESTORE for as long as its storage is open,
// and the release runs through rocksdb's native close — so re-opening the same path (a worker
// restart, a test rebooting a peer) can arrive while the predecessor still holds it. These delays
// span the release; a lock still held after them belongs to another process, which is a hard
// failure and not something to wait out.
const LOCK_RETRY_DELAYS_MS = [25, 50, 100, 200, 400, 800]

function isDeviceLockContention(err) {
  return (err?.message || '').includes('could not be locked')
}

// The one way in: every store is opened here, readied here, and hands back a store whose storage is
// live. Constructing one without ready() leaves a lock failure to surface from whichever bee happens
// to read first, as a rejection nobody awaits.
export async function openStore(path) {
  for (let attempt = 0; ; attempt++) {
    const opening = initStore(path)
    try {
      await opening.ready()
      return opening
    } catch (err) {
      if (!isDeviceLockContention(err)) throw err
      if (attempt === LOCK_RETRY_DELAYS_MS.length) {
        throw new Error(`storage is locked by another process: ${path}`, { cause: err })
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_DELAYS_MS[attempt]))
    }
  }
}

// Bumped whenever a new Corestore is opened. A module that caches a bee compares this rather than
// the store itself, so re-initialising is idempotent within one store but re-opens across a swap.
export function storeEpoch() {
  return epoch
}

// When set, identity cores open from an explicit keyPair derived from M instead of
// the persisted seed (so the scrubbed on-disk seed yields no signing key). null ⇒
// plain name-based seed derivation, which only the tests that boot without an identity use;
// production always resolves M.
export function setMasterSecret(buf) {
  masterSecret = buf
  metadataKey = null
  overlayIndexKey = null
  participationIds.clear()
}

export function hasMasterSecret() {
  return masterSecret !== null
}

// The identity a recovery key belongs to, as its file header names it; null while locked.
export function ownRecoveryIdentity() {
  return masterSecret ? identityPublicKeyHex(masterSecret) : null
}

// The recovery key is the one way M leaves this module, and it leaves sealed under the passphrase.
export function sealRecoveryKey(passphrase, { createdAt }) {
  if (!masterSecret) throw new AppError(CODES.IDENTITY_UNLOCK_FAILED, 'identity is locked')
  return buildRecoveryFile({ master: masterSecret }, passphrase, { createdAt })
}

export function getStore() {
  return store
}

export function getStoragePath() {
  return storagePath
}

// SCK for a space I create — deterministic, re-derivable from M, so it needs no storage.
export function deriveSpaceContentKey(spaceId) {
  return masterSecret ? deriveContentKey(masterSecret, 'space-content/' + spaceId) : null
}

// This peer's participation key pair for a space is M-derived, so it needs no core and no storage.
export function ownParticipationPublicKey(spaceId, driveSuffix) {
  return masterSecret ? deriveParticipationKeyPair(masterSecret, spaceId, driveSuffix).publicKey : null
}

export function ownParticipationId(spaceId, driveSuffix) {
  if (!masterSecret) return null
  const key = spaceId + ':' + (driveSuffix || '')
  let id = participationIds.get(key)
  if (!id) {
    id = b4a.toString(deriveParticipationId(masterSecret, spaceId, driveSuffix), 'hex')
    participationIds.set(key, id)
  }
  return id
}

// Key that wraps space-keys.enc (the joined-SCK vault); also M-derived.
export function getSpaceKeysVaultKey() {
  return masterSecret ? deriveContentKey(masterSecret, 'space-keys-vault') : null
}

// Key that seals managed.enc, the organization this install accepted.
export function getManagedVaultKey() {
  return masterSecret ? deriveContentKey(masterSecret, 'managed-config') : null
}

export function backupWrapKey() {
  return masterSecret ? deriveBackupWrapKey(masterSecret) : null
}

// discoveryKey(hex) → friendly name, kept so the corruption inventory
// (diagnoseStoreCores) can identify our own cores. corestore drops the alias from the
// in-memory core, and a keyPair's discovery key is the hash of its derived manifest (not
// of the public key), so we record the real discoveryKey once the core is ready. The
// .then is attached before the caller awaits the bee, so the name is registered by
// the time anything reads the inventory. Best effort: never throws, never blocks open.
const nameByDk = new Map()
function rememberCoreName(core, name) {
  try {
    core.ready().then(
      () => { try { nameByDk.set(b4a.toString(core.discoveryKey, 'hex'), name) } catch {} },
      () => {}
    )
  } catch { /* a core without ready() — skip naming */ }
}

// Every append to one of our own bees is a change worth backing up, except those whose loss costs
// nothing a restore needs: the activity log, the spaces' activity times and maintenance timestamps.
const UNHINTED_BEES = new Set(['audit-log', 'space-activity', 'reclaim-meta'])

function hintBackupOnAppend(core, name) {
  if (!UNHINTED_BEES.has(name)) core.on('append', () => backupHint(URGENCY.NORMAL))
}

// An own bee refuses every write while another installation runs this identity (twin-stop.js). A
// refused batch is closed, so its lock does not outlive the refusal.
class OwnBee extends Hyperbee {
  async put(key, value, opts) {
    assertNotTwinStopped()
    return super.put(key, value, opts)
  }

  async del(key, opts) {
    assertNotTwinStopped()
    return super.del(key, opts)
  }

  batch(opts) {
    const batch = super.batch(opts)
    const flush = batch.flush.bind(batch)
    batch.flush = async () => {
      try {
        assertNotTwinStopped()
      } catch (err) {
        await batch.close()
        throw err
      }
      return flush()
    }
    return batch
  }
}

// Two signatures for one length mean this identity's history split between two installations: the
// peers that saw both refuse it, and this one stops writing.
function stopOnConflict(core, name) {
  core.on('conflict', () => {
    log.error('own core', name, 'was signed twice at one length: its history is split between two installations')
    stopForTwin(TWIN_REASON.SPLIT).catch((err) => log.warn('twin stop not recorded:', err.message))
  })
}

// A held bee opens read-only, so no caller can append to it until peers have confirmed it current.
export function createBee(name, { encryptionKey = null } = {}) {
  const core = masterSecret
    ? store.get({ keyPair: deriveKeyPair(masterSecret, name), writable: !isHeld(name), ...(encryptionKey ? { encryptionKey } : {}) })
    : store.get({ name, ...(encryptionKey ? { encryptionKey } : {}) })
  rememberCoreName(core, name)
  hintBackupOnAppend(core, name)
  stopOnConflict(core, name)
  return new OwnBee(core, {
    keyEncoding: 'utf-8',
    valueEncoding: 'json',
  })
}

// Local-only metadata bees, encrypted at rest under an M-derived key. Never
// replicated, so an M-only key is safe; profile + share catalogs stay on
// createBee because peers must read them.
export const LOCAL_BEE_NAMES = [
  'spaces-meta', 'downloads-meta', 'pending-transfers',
  'reclaim-meta', 'mounts-meta', 'app-migrations',
  'audit-log', 'space-activity',
]

function metadataBeeKey() {
  if (!masterSecret) return null
  if (metadataKey === null) metadataKey = deriveContentKey(masterSecret, 'metadata-bees')
  return metadataKey
}

// One M-derived key for the overlay's local index cores (file-index, index-meta). The
// overlay is global across spaces, so there's no per-space SCK to use; an M-only key is
// correct AND safe — the cores are local, and the per-block key mixes each core's public
// key, so one key never collides across them.
export function overlayIndexEncryptionKey() {
  if (!masterSecret) return null
  if (overlayIndexKey === null) overlayIndexKey = deriveContentKey(masterSecret, 'overlay-index')
  return overlayIndexKey
}

// The '/v2' keyPair opens a fresh core, so an existing plaintext bee is never
// reopened with an encryptionKey (which would decrypt cleartext as ciphertext);
// a one-time migration copies any plaintext core into it. Without M (insecure /
// test mode) this is plain createBee behaviour. The registration assert makes a
// forgotten LOCAL_BEE_NAMES entry fail loudly instead of silently skipping
// migration + the leftover wanted-set. The scratch suffix is the boot rewrite's
// temporary copy. Both suffixes are frozen: a changed one opens an empty core.
const LOCAL_BEE_SUFFIX = '/v2'
const REWRITE_SCRATCH_SUFFIX = '/rewrite-scratch'

function localBeeCore(name, suffix = LOCAL_BEE_SUFFIX) {
  if (!LOCAL_BEE_NAMES.includes(name)) throw new Error('createLocalBee: unregistered local bee "' + name + '"')
  const core = !masterSecret
    ? store.get({ name })
    : store.get({ keyPair: deriveKeyPair(masterSecret, name + suffix), encryptionKey: metadataBeeKey() })
  rememberCoreName(core, suffix === LOCAL_BEE_SUFFIX ? name : name + suffix)
  return core
}

// alwaysDuplicate:false makes a put whose stored bytes equal the current value's a no-op, so no
// writer of a local bee can grow it by repeating a record.
function openLocalBee(core, { lock } = {}) {
  return new Hyperbee(core, { keyEncoding: 'utf-8', valueEncoding: 'json', alwaysDuplicate: false, lock })
}

// `lock` lets every instance of one bee share a write lock: a Hyperbee serialises only its own
// batches, and two instances that build on the same head each drop the other's keys.
export function createLocalBee(name, { lock } = {}) {
  const core = localBeeCore(name)
  hintBackupOnAppend(core, name)
  return openLocalBee(core, { lock })
}

export function createLocalBeeScratch(name) {
  if (!masterSecret) throw new Error('createLocalBeeScratch: needs the master secret')
  return openLocalBee(localBeeCore(name, REWRITE_SCRATCH_SUFFIX))
}

// Answered without opening, because an open creates the core: a keyPair core's discovery key hashes
// the manifest `corestore` builds for it, rebuilt here the same way.
function keyPairCoreDiscoveryKey(corestore, publicKey) {
  return Hypercore.discoveryKey(Hypercore.key({ version: corestore.manifestVersion, signers: [{ publicKey }] }))
}

function keyPairDiscoveryKey(name) {
  return keyPairCoreDiscoveryKey(store, deriveKeyPair(masterSecret, name).publicKey)
}

// Whether a key pair's core is on disk in `corestore`, answered without opening it.
export function hasKeyPairCore(corestore, publicKey) {
  return corestore.storage.hasCore(keyPairCoreDiscoveryKey(corestore, publicKey))
}

// Whether a local bee's core, or its rewrite scratch, is on disk.
export function hasLocalBeeCore(name, { scratch = false } = {}) {
  if (!masterSecret) throw new Error('hasLocalBeeCore: needs the master secret')
  return store.storage.hasCore(keyPairDiscoveryKey(name + (scratch ? REWRITE_SCRATCH_SUFFIX : LOCAL_BEE_SUFFIX)))
}

// Whether the core a key names is on disk, answered without the open that would create it.
export function hasCoreForKey(keyHex) {
  return store.storage.hasCore(Hypercore.discoveryKey(b4a.from(keyHex, 'hex')))
}

// The discovery key of the core createBee opens for `name`, without opening it. Without the master
// secret a core is named by alias, so a name never opened has none and resolves to null.
export async function beeDiscoveryKeyHex(name) {
  if (!masterSecret) {
    const dk = await store.storage.getAlias({ name, namespace: store.ns })
    return dk ? b4a.toString(dk, 'hex') : null
  }
  return b4a.toString(keyPairDiscoveryKey(name), 'hex')
}

// Every core a local bee's data can occupy: its '/v2' core, the boot rewrite's scratch copy, and
// the plaintext core a pre-migration install kept under the bare name.
export async function localBeeDiscoveryKeys(name) {
  const plain = await beeDiscoveryKeyHex(name)
  if (!masterSecret) return plain ? [plain] : []
  const suffixed = [LOCAL_BEE_SUFFIX, REWRITE_SCRATCH_SUFFIX].map((suffix) => b4a.toString(keyPairDiscoveryKey(name + suffix), 'hex'))
  return plain ? [...suffixed, plain] : suffixed
}

// Every session still open on the store, named where we opened it. What this returns as the store
// closes is the list of handles nobody owned.
/** @internal */
export function openSessionNames() {
  if (!store) return []
  const out = []
  try {
    for (const session of store.sessions) {
      let dk = null
      try { dk = b4a.toString(session.discoveryKey, 'hex') } catch {}
      out.push({ dk, name: (dk && nameByDk.get(dk)) || '(opened by key)' })
    }
  } catch { /* best effort */ }
  return out
}

export class Store extends Subsystem {
  constructor(name, deps) {
    super(name, deps)
    this.require('path')
    this.leakedSessions = []
  }

  async _open() {
    // openStore readies, so a bad storage path fails at boot under this subsystem's name rather
    // than inside whichever bee happens to open first.
    await openStore(this.deps.path)
  }

  async _close() {
    if (!store) return
    this.leakedSessions = openSessionNames()
    if (this.leakedSessions.length) {
      this.log.warn(`closing with ${this.leakedSessions.length} session(s) still open:`,
        this.leakedSessions.map((s) => s.name).join(', '))
    }
    const closing = store
    store = undefined
    // storagePath is deliberately kept: callers read it through getStoragePath() and build paths
    // from it, which throws on undefined. It holds nothing open, and initStore() overwrites it.
    nameByDk.clear()
    setMasterSecret(null)
    resetRestoreHold()
    resetTwinStop()
    await closing.close()
  }
}

// Classify a replication/read error as an on-disk merkle-tree inconsistency — the
// bitfield/length claims blocks the tree-node store can't back ("Expected tree node N
// from storage, got (nil)"). Shared by the swarm socket-error handler (dump the core
// inventory) and the catalog DISPLAY read (degrade to a partial listing). Any other
// error is NOT this and must propagate.
export function isStorageInconsistency(err) {
  const msg = err?.message || ''
  return msg.includes('from storage, got (nil)') || /Expected tree node \d+ from storage/.test(msg)
}

// Snapshot every open core's identity — name (resolved from the nameByDk registry for
// cores we opened, e.g. 'space-catalog-…'; '(opened by key)' for peer cores we replicate
// by key), discovery key, and length. corestore's `cores` iterates the internal core
// objects, from which we read discoveryKey + state.length without opening sessions or
// reading blocks. Best effort and side-effect free: never throws. Returns [] when the
// store isn't initialised.
/** @internal */
export function collectStoreCoreInfo() {
  if (!store) return []
  const out = []
  try {
    for (const core of [...store.cores]) {
      let dkFull = null
      let dk = '?'
      let len = '?'
      try { dkFull = b4a.toString(core.discoveryKey, 'hex'); dk = dkFull.slice(0, 16) } catch {}
      try { len = core.state?.length ?? '?' } catch {}
      out.push({ name: (dkFull && nameByDk.get(dkFull)) || '(opened by key)', dk, len })
    }
  } catch { /* best effort */ }
  return out
}

// Diagnostic dump of the open-core inventory. A replication proof failure
// ("INVALID_OPERATION: Expected tree node N from storage, got (nil)") surfaces on the
// swarm socket as a peer error that names the PEER, not the core that failed to produce
// the proof — so on its own the log can't say WHICH core is corrupt. This names them.
export function diagnoseStoreCores(reason) {
  const cores = collectStoreCoreInfo()
  log.error(`store core inventory (${reason}) — ${cores.length} open core(s):`)
  for (const c of cores) log.error(`  ${c.name} dk=${c.dk}… len=${c.len}`)
}
