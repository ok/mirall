// Durable registry of unfinished downloads: one row per (spaceId, filePath) in the local
// `pending-transfers` bee, keyed `<spaceId>:<filePath>`. A row is written when a download
// starts, updated with byte progress and error codes, and cleared on completion — surviving
// rows are what drive resume after a restart and the paused/error states the UI derives.
import { createLocalBee, storeEpoch } from '../core/store.js'
import { createKeyedLock } from '../core/concurrency.js'
import { createLogger } from '../core/logger.js'
import { Subsystem } from '../core/subsystem.js'
import { prefixRange } from '../core/bee-keys.js'
import { isUserBlockedFault } from './overlay/fetch-policy.js'
import { keepsOwnFolder } from './overlay/download-job.js'

const log = createLogger('pending-transfers')

let bee
let beeStore = -1
// Every write to one row goes through here in call order. A progress tick issued after an
// error write (chunks still landing after a mismatch) would otherwise read the row before the
// verdict and put it back without one.
const exclusive = createKeyedLock()
const rowKey = (spaceId, filePath) => spaceId + ':' + filePath

/** @internal production opens the bee through this file's own _open() */
export async function initPendingTransfers() {
  if (bee && beeStore === storeEpoch() && !bee.core.closed) return
  beeStore = storeEpoch()
  bee = createLocalBee('pending-transfers')
  await bee.ready()
  log.info('pending transfers initialized')
}

// The live bee, for tests that need a write to fail. Not for production callers.
/** @internal */
export function _pendingBeeForTests() {
  return bee
}

export function recordPending(spaceId, filePath, info) {
  const key = rowKey(spaceId, filePath)
  return exclusive(key, () => bee.put(key, { ...info, updatedAt: Date.now() }))
}

function withoutError(row) {
  const out = { ...row }
  delete out.errorCode
  delete out.erroredAt
  delete out.refusedByPreflight
  return out
}

// A kept row is the user's retry: its error goes, and it takes the click's folder unless it keeps its
// own (keepsOwnFolder, judged on the row as it stood).
function keptIntent(cur, info, folderAsked) {
  return keepsOwnFolder(cur, folderAsked) ? withoutError(cur) : { ...withoutError(cur), destDir: info.destDir }
}

// The user's click as a durable intent row. A row the same owner's transfer already advanced (bytes
// landed or a content hash) is kept, so the reconcile resumes it from where it stopped (keptIntent);
// `folderAsked` says the click named `info.destDir`. A loose key is the path alone, so another
// owner's row under it is replaced. Read and write share the key's lock, so a progress write cannot
// land between them.
export function recordPendingIntent(spaceId, filePath, info, { folderAsked = false } = {}) {
  const key = rowKey(spaceId, filePath)
  return exclusive(key, async () => {
    const cur = (await bee.get(key))?.value
    const keep = cur?.ownerKey === info.ownerKey && (cur.bytesTransferred > 0 || !!cur.contentHash)
    await bee.put(key, { ...(keep ? keptIntent(cur, info, folderAsked) : info), updatedAt: Date.now() })
  })
}

export function updatePendingProgress(spaceId, filePath, bytes, timing = null) {
  const key = rowKey(spaceId, filePath)
  return exclusive(key, async () => {
    const cur = await bee.get(key)
    if (!cur) return
    await bee.put(key, { ...cur.value, bytesTransferred: bytes, ...(timing ? { timing } : {}), updatedAt: Date.now() })
  })
}

export function clearPending(spaceId, filePath) {
  const key = rowKey(spaceId, filePath)
  return exclusive(key, () => bee.del(key))
}

// Many rows of one space in a single write. Every row's lock is taken before the write, all in one
// synchronous pass, so a write already queued for one of them lands first and cannot bring it back,
// and two of these cannot wait on each other. Resolves with the rows it deleted, by file path.
export async function clearPendingRows(spaceId, filePaths) {
  const wanted = new Set(filePaths)
  let release = () => {}
  const held = new Promise((resolve) => { release = () => resolve(undefined) })
  const entered = [...wanted].map((filePath) => new Promise((resolve) => {
    exclusive(rowKey(spaceId, filePath), () => { resolve(undefined); return held })
  }))
  try {
    await Promise.all(entered)
    const rows = new Map()
    const batch = bee.batch()
    for (const { spaceId: _spaceId, filePath, ...row } of await listPendingForSpace(spaceId)) {
      if (!wanted.has(filePath)) continue
      rows.set(filePath, row)
      await batch.del(rowKey(spaceId, filePath))
    }
    await batch.flush()
    return rows
  } finally {
    release()
  }
}

export async function getPendingFor(spaceId, filePath) {
  const entry = await bee.get(spaceId + ':' + filePath)
  return entry?.value || null
}

// `refusedByPreflight` names the check that produced the verdict, which is what decides whether the
// same check passing later is evidence the fault cleared. It is written on every error, so a second
// verdict cannot inherit the first one's answer.
export function recordPendingError(spaceId, filePath, errorCode, { refusedByPreflight = false } = {}) {
  const key = rowKey(spaceId, filePath)
  return exclusive(key, async () => {
    const cur = await bee.get(key)
    if (!cur) return
    await bee.put(key, {
      ...cur.value,
      errorCode,
      erroredAt: Date.now(),
      refusedByPreflight,
    })
  })
}

async function* pendingRows() {
  for await (const entry of bee.createReadStream()) {
    const sep = entry.key.indexOf(':')
    if (sep < 0) continue
    yield { spaceId: entry.key.slice(0, sep), filePath: entry.key.slice(sep + 1), ...entry.value }
  }
}

export async function listPending() {
  const out = []
  for await (const row of pendingRows()) out.push(row)
  return out
}

export async function listPendingForSpace(spaceId) {
  const out = []
  for await (const entry of bee.createReadStream(prefixRange(spaceId + ':'))) {
    out.push({
      spaceId,
      filePath: entry.key.slice(spaceId.length + 1),
      ...entry.value,
    })
  }
  return out
}

// The owned rows `keep` accepts, in one bee scan; `keep` sees each row as listPending returns it.
// Both convergence-tick reads go through here, so each is one scan.
async function keptPendingRows(keep) {
  const out = []
  for await (const row of pendingRows()) {
    if (typeof row.ownerKey === 'string' && row.ownerKey !== '' && keep(row)) out.push(row)
  }
  return out
}

// Owners of the rows `keep` accepts, deduped.
export async function listPendingOwnerKeys({ keep }) {
  return new Set((await keptPendingRows(keep)).map((row) => row.ownerKey))
}

// The (owner, space) pairs of the rows `keep` accepts, deduped: the key a reconcile is driven by.
export async function listPendingOwnerSpaces({ keep }) {
  const pairs = new Map()
  for (const row of await keptPendingRows(keep)) {
    pairs.set(row.ownerKey + ':' + row.spaceId, { ownerKey: row.ownerKey, spaceId: row.spaceId })
  }
  return [...pairs.values()]
}

// Leave-time purge. The deletes run through the SAME per-key chain as every single-row write,
// so a recordPending/updatePendingProgress already queued for one of these rows cannot land
// after the purge and resurrect a row for a space the user just left. Resolves with the rows it
// deleted: a row is the only record of where its partial sits.
export async function clearPendingForSpace(spaceId) {
  const rows = []
  for await (const entry of bee.createReadStream(prefixRange(spaceId + ':'))) {
    rows.push({ key: entry.key, ...entry.value })
  }
  await Promise.all(rows.map(({ key }) => exclusive(key, () => bee.del(key))))
  return rows
}

export const FAILED_ROW_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

// A failed row untouched past the cap is forgotten, so the partial sweep that runs after it reclaims
// the partial. A row without an error may be a pause, which is not durable, and a fault the user can
// clear (a folder unplugged, a full disk) resumes on its own once cleared; neither ages out.
// Resolves with the rows it deleted.
export async function forgetStaleFailures(now = Date.now()) {
  const stale = []
  for await (const { key, value } of bee.createReadStream()) {
    const failedAt = value?.erroredAt ?? value?.updatedAt ?? now
    if (!value?.errorCode || isUserBlockedFault(value.errorCode)) continue
    if (now - failedAt > FAILED_ROW_MAX_AGE_MS) stale.push({ key, ...value })
  }
  await Promise.all(stale.map(({ key }) => exclusive(key, () => bee.del(key))))
  return stale
}

export class PendingTransfersBee extends Subsystem {
  async _open() { await initPendingTransfers() }

  async _close() {
    const b = bee
    bee = undefined
    await b?.close()
  }
}
