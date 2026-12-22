// File-level operations for a space: the local `downloads-meta` bee (downloaded-copy
// claims, hash-verified records, owned-source paths), the add/remove entry points for
// loose files, the aggregated file listing (rows folded by file-dedupe), and
// reveal-in-file-manager. "On your device" is always re-verified against
// the disk before it is reported — the bee rows are claims, the file is the truth.
//
// The `downloads-meta` bee holds three namespaces, distinguished by prefix rather than by
// separator, so a scan of one must not see another:
//   <spaceId>:<filePath>            the downloaded-copy claim
//   verified:<spaceId>:<key>        a hash-verified record: { hash, at, local, mtime, ino }
//   src:<spaceId>:<filePath>        the owned source of a loose file: { sourcePath, addedAt, volumeRoot, restoreMark }
import { verifiedPrefix } from '../contract/entry-ref.js'
import { createLogger } from '../core/logger.js'
import { Subsystem } from '../core/subsystem.js'

import { createLocalBee, getStoragePath, storeEpoch } from '../core/store.js'
import { readRestoreMark } from '../core/restore-mark.js'

import fs from 'bare-fs'
import path from 'bare-path'

import { getDownloadDir, getNewSpaceDownloadDir, isInsideDownloadDir } from '../core/paths.js'

import { volumeRootOfFile } from '../folders/volume-root.js'
import { claimVerdict } from './download-claim.js'
import { fingerprintMatches, isMirrorRecord } from './verified-copy.js'
import { prefixRange } from '../core/bee-keys.js'

// Reveal keeps its address here: the IPC layer reaches a file's on-disk location through this
// module, and the resolution it needs is the claim path this bee records.

const log = createLogger('files')

let downloadsBee
let downloadsStore = -1
/** @type {string | null} */
let restoreMark = null

/** @internal production opens downloads through this file's own _open() */
export async function initDownloads() {
  if (downloadsBee && downloadsStore === storeEpoch() && !downloadsBee.core.closed) return
  downloadsStore = storeEpoch()
  downloadsBee = createLocalBee('downloads-meta')
  await downloadsBee.ready()
  restoreMark = readRestoreMark(getStoragePath())
  log.info('download history initialized')
}

export async function markDownloaded(spaceId, filePath, localPath = null, meta = {}) {
  // Persist the ACTUAL landed path — a collision-avoiding download may not live
  // at <Downloads>/<basename>, so reveal/status must use this, not a recomputed
  // basename. Also record the content `hash` so the claim can tell a
  // still-current copy from a stale one after the owner replaces the file, and the
  // folder it was downloaded into (`destDir`) with that folder's device (`destDev`),
  // which together answer for its volume.
  await downloadsBee.put(spaceId + ':' + filePath, {
    downloadedAt: Date.now(),
    localPath,
    hash: meta.hash || null,
    destDir: meta.destDir || null,
    destDev: typeof meta.destDev === 'number' ? meta.destDev : null,
  })
  log.info('marked as downloaded:', filePath, 'in space', spaceId)
}

export async function getDownloadedPath(spaceId, filePath) {
  const entry = await downloadsBee.get(spaceId + ':' + filePath)
  return entry?.value?.localPath || null
}

// Records that a file's bytes were hash-verified equal to `hash` on landing
// (overlay downloads verify the content hash incrementally during the transfer).
// `key` identifies the file within the space (e.g. `<shareId>|<relPath>`). Kept
// under a `verified:` namespace; cleaned per-space by cleanupDownloadHistory.
//
// `local` is where the bytes actually landed, addressed the way the writer addresses them: the
// mount-relative path for a mirror, the absolute final path for a manual download. The key names
// the OWNER's path, and neither writer is obliged to use it — a mirror renames onto a free sibling
// when a user file holds the natural name — so only `local` says which file the hash describes.
//
// `stat` fingerprints the exact file the hash was proven against — mtime floored to the integer-ms
// resolution this record stores, plus the inode — so the fast path can demand the SAME file back
// rather than merely one no newer than the record. It must be the stat the content was proven
// against, never a fresher re-stat: a re-stat fingerprints bytes nobody checked. A caller that
// cannot stat passes none, and the record falls back to the weaker rule in verified-copy.js.
export async function markVerified(spaceId, key, hash, { local = null, stat = null } = {}) {
  const fingerprint = stat ? { mtime: Math.floor(stat.mtimeMs), ino: Number(stat.ino) || 0 } : {}
  await downloadsBee.put('verified:' + spaceId + ':' + key, { hash, at: Date.now(), local, ...fingerprint })
}

// The hash this app last verified for `key`, or null. `expectLocal` is the path the caller is asking
// about, and it takes the same grammar as isVerifiedUnchanged: pass it whenever the answer is about
// one FILE rather than about the owner's path, and a record written for anywhere else answers null.
//
// The key names the OWNER's path, which two writers addressing `local` differently both write — a
// mirror in mount-relative form, a manual download as an absolute path in the downloads folder — so
// without it the answer is "some local path held this content", not "this file does."
export async function getVerifiedHash(spaceId, key, { expectLocal = null } = {}) {
  const rec = await getVerifiedRecord(spaceId, key)
  if (!rec) return null
  if (expectLocal !== null && rec.local !== expectLocal) return null
  return rec.hash || null
}

// Bulk form of getVerifiedHash for one share: relPath -> verified hash, in a single
// range scan. The space-storage summary joins this map against the owner's catalog
// to sum a mirror's on-device bytes without stat'ing each file, and asks for the mirror's own
// records (`mirrorOnly`): a download of the same share writes under the same keys. The map is
// transient and worker-only (never serialized over IPC); for a fully-mirrored huge share it
// holds O(files) short strings — bounded, unlike retaining full row arrays.
export async function listVerifiedForShare(spaceId, shareId, { keep = null, mirrorOnly = false } = {}) {
  return await scanVerified(spaceId, shareId, keep, (rec) => rec.hash, null, mirrorOnly ? isMirrorRecord : null)
}

// The same scan keeping the whole record, for a listing that must judge whether each local copy is
// still the file the record fingerprinted. `keep` bounds retention to the rows it renders.
export async function listVerifiedRecordsForShare(spaceId, shareId, { keep = null, span = null } = {}) {
  return await scanVerified(spaceId, shareId, keep, (rec) => rec, span)
}

// The range of one share's records, or of the `span` of paths a page of its listing covers: the
// records are keyed by path like the catalog, so a page's rows sit between its first and last path.
function recordRange(prefix, span) {
  return span ? { gte: prefix + span.first, lte: prefix + span.last } : prefixRange(prefix)
}

async function scanVerified(spaceId, shareId, keep, project, span = null, accept = null) {
  const prefix = verifiedPrefix(spaceId, shareId)
  const map = new Map()
  for await (const node of downloadsBee.createReadStream(recordRange(prefix, span))) {
    const relPath = node.key.slice(prefix.length)
    if (keep && !keep.has(relPath)) continue
    if (node.value?.hash && (!accept || accept(node.value))) map.set(relPath, project(node.value))
  }
  return map
}

// Bulk form of the downloaded-claim read for one share: drivePath -> claim record, in a single
// range scan. The share listing needs the same record up to three times per row; one scan answers
// every row.
//
// `keep` bounds RETENTION, not the scan. A listing renders at most listFilesCap rows, so holding a
// claim for a row nobody will see is memory spent on nothing. It also settles the share-name prefix
// question: a share named 'a' scans the claims of a share named 'a/b' too — their keys are
// genuinely under that prefix — and those are dropped here, where a lookup by exact drivePath
// could never have matched them anyway.
export async function listDownloadClaimsForShare(spaceId, shareName, { keep = null, span = null } = {}) {
  const prefix = spaceId + ':/' + shareName + '/'
  const map = new Map()
  for await (const node of downloadsBee.createReadStream(recordRange(prefix, span))) {
    const drivePath = node.key.slice(spaceId.length + 1)
    if (keep && !keep.has(drivePath)) continue
    if (node.value) map.set(drivePath, node.value)
  }
  return map
}

// Moves with every write to the download history: what a reader counted from it is valid for
// exactly this version.
export const downloadRecordsVersion = () => downloadsBee.version

// The records that say whether this device holds a share's files: what a mirror verified in its own
// folder, or what a browser downloaded. Each is read down to a mark: the content hash it names, ''
// for a download that names none, undefined where there is no record. A download writes a verified
// record under the mirror's key too, and that one is no mark of the mirror's (isMirrorRecord).
const holdPrefix = (spaceId, share, mirrored) => (mirrored ? verifiedPrefix(spaceId, share.id) : spaceId + ':/' + share.name + '/')
function holdMark(value, mirrored) {
  if (!value) return undefined
  if (!mirrored) return value.hash || ''
  return isMirrorRecord(value) ? value.hash || undefined : undefined
}

// Every such mark of a share by path, with the version of the history they were read at.
/** @returns {Promise<{ version: number, marks: Map<string, string> }>} */
export async function listHoldMarks(spaceId, share, { mirrored }) {
  const prefix = holdPrefix(spaceId, share, mirrored)
  const marks = new Map()
  // The stream reads the history as it stands when it is created, which is this version.
  const version = downloadsBee.version
  for await (const node of downloadsBee.createReadStream(prefixRange(prefix))) {
    const mark = holdMark(node.value, mirrored)
    if (mark !== undefined) marks.set(node.key.slice(prefix.length), mark)
  }
  return { version, marks }
}

// The marks that changed since an earlier version of the history: each path with its mark before
// and after. Null when `since` is not an earlier version, or more than `limit` changed.
/** @returns {Promise<{ version: number, changes: Map<string, { before: string | undefined, after: string | undefined }> } | null>} */
export async function diffHoldMarks(spaceId, share, { mirrored, since, limit = Infinity }) {
  const prefix = holdPrefix(spaceId, share, mirrored)
  const now = downloadsBee.checkout(downloadsBee.version)
  try {
    if (since > now.version) return null
    const changes = new Map()
    if (since < now.version) {
      for await (const { left, right } of now.createDiffStream(since, prefixRange(prefix))) {
        if (changes.size >= limit) return null
        changes.set((left || right).key.slice(prefix.length), { before: holdMark(right?.value, mirrored), after: holdMark(left?.value, mirrored) })
      }
    }
    return { version: now.version, changes }
  } finally {
    await now.close().catch(() => {})
  }
}

// The marks of these paths as one version of the history held them.
/** @returns {Promise<Map<string, string>>} */
export async function holdMarksAt(spaceId, share, { mirrored, version, relPaths }) {
  const prefix = holdPrefix(spaceId, share, mirrored)
  const at = downloadsBee.checkout(version)
  try {
    const nodes = await Promise.all(relPaths.map((relPath) => at.get(prefix + relPath)))
    const marks = new Map()
    relPaths.forEach((relPath, i) => {
      const mark = holdMark(nodes[i]?.value, mirrored)
      if (mark !== undefined) marks.set(relPath, mark)
    })
    return marks
  } finally {
    await at.close().catch(() => {})
  }
}

// The loose claims of one space: drivePath -> claim record. A loose file's drivePath is '/' + its
// flat name, so its claim key has no separator after the space prefix, while a folder share's
// claims sit in a <space>:/<shareName>/ subtree. The scan steps over each such subtree the moment it
// meets one — the first key past it is <shareName> followed by the character after '/' — so a space
// full of folder downloads costs one seek per share, not one node per claim. `keep` bounds retention
// to the rows the listing renders.
export async function listLooseDownloadClaims(spaceId, { keep = null } = {}) {
  const prefix = spaceId + ':/'
  const map = new Map()
  let range = prefixRange(prefix)
  let subtree = null
  do {
    subtree = null
    for await (const node of downloadsBee.createReadStream(range)) {
      const name = node.key.slice(prefix.length)
      const slash = name.indexOf('/')
      if (slash !== -1) {
        subtree = prefix + name.slice(0, slash)
        break
      }
      const drivePath = '/' + name
      if (keep && !keep.has(drivePath)) continue
      if (node.value) map.set(drivePath, node.value)
    }
    if (subtree) range = { gte: subtree + '0', lt: range.lt }
  } while (subtree)
  return map
}

// Every own loose file's recorded source, by drive path: one range scan per listing instead of a
// point read per row.
export async function listOwnedSources(spaceId) {
  const prefix = 'src:' + spaceId + ':'
  const map = new Map()
  for await (const node of downloadsBee.createReadStream(prefixRange(prefix))) {
    if (node.value?.sourcePath) map.set(node.key.slice(prefix.length), node.value.sourcePath)
  }
  return map
}

// Drops a single file's claim AND its owned-source record — what a removal leaves behind on the
// bee. Exported so the listing half can retire a file without reaching for the bee itself.
export async function forgetFileRecords(spaceId, filePath) {
  await downloadsBee.del(spaceId + ':' + filePath)
  await downloadsBee.del('src:' + spaceId + ':' + filePath)
}

// Prune the claims a listing found stale, in ONE batch after its rows are assembled. Deferred out
// of the row loop because a del is a WRITE: inline, a read path took a write turn per stale row.
//
// Best-effort by design and never rethrown into the listing: a claim is a cache of a fact the disk
// owns, so a failed prune costs one more re-check on the next listing, never correctness. A listing
// that failed because its own cleanup failed would be the worse bug.
export async function pruneDownloadClaims(spaceId, drivePaths) {
  if (!drivePaths.length) return 0
  const batch = downloadsBee.batch()
  try {
    for (const drivePath of drivePaths) await batch.del(spaceId + ':' + drivePath)
    await batch.flush()
  } catch (err) {
    try { await batch.close() } catch {}
    log.debug('claim prune failed:', err.message)
    return 0
  }
  log.info('pruned', drivePaths.length, 'stale on-device claims')
  return drivePaths.length
}

// The whole record for `key`, or null — for a caller that must weigh the fingerprint itself.
export async function getVerifiedRecord(spaceId, key) {
  const entry = await downloadsBee.get('verified:' + spaceId + ':' + key)
  return entry?.value || null
}

// True when the verified-download record proves the on-disk file (described by `stat`) is still the
// unchanged content of `contentHash`/`expectedSize` without re-reading it: same hash, same size, and
// the same file the record fingerprinted — same mtime, same inode. `key` = `<shareId>|<relPath>`.
//
// Equality, not "no newer than the record": `at` is stamped AFTER the bytes land, so a file merely
// older than it is every mtime-preserving restore there is (cp -p, rsync -t, tar -x, a backup
// restore). Nothing else ever re-reads a mirrored file — the mirror's watcher asks only whether a
// file is still the one that landed, and the full-walk backstop hits this same short-circuit — so
// anything admitted here is admitted for the life of the mount.
//
// Still a proxy, and deliberately so: a same-size write that leaves both mtime and inode untouched
// (a coarse-granularity filesystem, an in-place write inside its resolution) slips past, the cost of
// not hashing on every check. `ctime` would catch that and is NOT used: it also moves on metadata
// alone — xattrs, Finder tags, quarantine flags, antivirus — which would re-hash the whole mirror
// on a tick, the CPU cost this fast path exists to remove.
//
// `expectLocal` is the path the caller is asking about; pass it whenever the record's key does not
// by itself prove which file the hash describes (see markVerified). A record written before the
// landing path was recorded carries none, so it vouches for nothing and the caller falls back to a
// hash — transient, and healed by the next landing or confirmation, which rewrites the record.
export async function isVerifiedUnchanged(spaceId, key, contentHash, expectedSize, stat, { expectLocal = null } = {}) {
  if (!contentHash || !stat) return false
  if (typeof expectedSize === 'number' && stat.size !== expectedSize) return false
  let rec = null
  try { rec = await getVerifiedRecord(spaceId, key) } catch { return false }
  if (!rec || rec.hash !== contentHash) return false
  return fingerprintMatches(rec, stat, expectedSize, { expectLocal })
}

// True when `stat` describes exactly the file the record for `key` fingerprinted at `expectLocal`
// — the mirror's own landing, as opposed to a write by anyone else. Weaker than
// isVerifiedUnchanged on purpose: the caller has no catalog entry, so hash and size are not asked.
export async function isVerifiedLanding(spaceId, key, stat, { expectLocal }) {
  let rec = null
  try { rec = await getVerifiedRecord(spaceId, key) } catch { return false }
  return fingerprintMatches(rec, stat, undefined, { expectLocal })
}

export function statOrNull(absPath) {
  try { return fs.statSync(absPath) } catch { return null }
}

// The device of the nearest folder at or above `dir` that exists, or null when none does: a drive
// letter that is gone has no parent to answer for it.
function nearestDevice(dir) {
  for (let at = dir; ; at = path.dirname(at)) {
    const stat = statOrNull(at)
    if (stat) return stat.dev
    if (path.dirname(at) === at) return null
  }
}

// Whether the volume a copy's folder was on is still here. A folder that exists answers yes. A
// missing one answers by the device its claim recorded: the nearest folder above it that still
// exists is on that device when the folder was moved or deleted on a present volume, and on another
// device when the volume itself is gone. Without a recorded device the two cannot be told apart, and
// a missing folder answers as a missing volume.
function volumeProbe(exists, deviceOf) {
  return (dir, dev = null) => exists(dir) || (dev !== null && deviceOf(dir) === dev)
}

const volumePresent = volumeProbe(fs.existsSync, nearestDevice)

function memoised(fn) {
  const seen = new Map()
  return (dir) => {
    if (!seen.has(dir)) seen.set(dir, fn(dir))
    return seen.get(dir)
  }
}

// Answers the volume question once per folder instead of once per claim.
//
// The probe only runs for a claim whose FILE is missing, so on a healthy volume it never runs at
// all. The case it exists for is the opposite one: a detached or unreachable volume, where every
// row misses and every miss is a blocking probe against a dead mount — a capped listing would pay
// thousands of them for a question with one answer. A claim below a download root asks about the
// root, so those thousands of claims resolve into a handful of directories at most.
//
// The memo lives exactly one listing: callers create a probe per pass and drop it, so a volume that
// comes back is seen by the next listing. Within one pass a single answer is also the CORRECT one —
// the row loop is synchronous and the listing already renders one consistent snapshot. `deviceOf`
// is the device lookup, injectable so a test can stand in for a volume it cannot unplug.
export function createDirProbe({ deviceOf = nearestDevice } = {}) {
  return volumeProbe(memoised(fs.existsSync), memoised(deviceOf))
}

// "Downloaded / on your device" must reflect bytes ACTUALLY present on disk, wherever they were
// downloaded to. The downloads-meta record is only a hint; the file is the truth.
//
// The filesystem + config half of that decision; download-claim.js holds the rule and the order.
// Synchronous: every fact it needs is a stat or an in-memory config read, so a batched listing can
// call it per row without the loop yielding. The volume is asked about ONLY when the file is
// missing, so the common case still costs one stat, which rides the verdict as `stat` for a caller
// that fingerprints the same file. A caller looping over many claims passes a `dirProbe` from
// createDirProbe so the volume question is asked once per folder, not once per row; the default
// keeps the single-claim callers on a plain probe.
export function verdictForClaim(spaceId, filePath, rec, currentHash = null, dirProbe = volumePresent) {
  if (!rec) return claimVerdict({ rec: null })
  const onDisk = claimedPathFor(filePath, rec)
  const stat = statOrNull(onDisk)
  const volume = volumeOf(spaceId, onDisk, rec)
  const verdict = claimVerdict({
    rec,
    exists: stat !== null,
    volumePresent: stat !== null || dirProbe(volume.dir, volume.dev),
    currentHash,
  })
  return { ...verdict, stat }
}

// The folder whose absence means the VOLUME may be gone rather than the copy: the folder the copy
// was downloaded into, with the device the claim recorded for it, so a deleted batch subfolder under
// a present folder prunes and an unplugged drive keeps. A claim that does not name its folder asks
// the space's and the app's, then its own, and has no device to tell a deletion from a drive.
function volumeOf(spaceId, onDisk, rec) {
  if (typeof rec?.destDir === 'string' && rec.destDir) {
    return { dir: rec.destDir, dev: typeof rec.destDev === 'number' ? rec.destDev : null }
  }
  for (const root of [getDownloadDir(spaceId), getNewSpaceDownloadDir()]) {
    if (isInsideDownloadDir(onDisk, root)) return { dir: root, dev: null }
  }
  return { dir: path.dirname(onDisk), dev: null }
}

// The point-read form: one claim, read and acted on. Built on the same verdict as the batched
// listing path so the two can never drift.
async function verifyOnDevice(spaceId, filePath, currentHash = null) {
  const key = spaceId + ':' + filePath
  const node = await downloadsBee.get(key)
  if (!node) return false
  const rec = node.value || {}
  const verdict = verdictForClaim(spaceId, filePath, rec, currentHash)
  if (verdict.prune) {
    await downloadsBee.del(key)
    log.info('reset on-device claim (' + verdict.reason + '):', filePath)
  } else if (verdict.reason === 'volume-unavailable') {
    log.debug('claim folder unavailable, keeping claim:', filePath)
  }
  return verdict.downloaded
}

export async function isDownloadedFile(spaceId, filePath, currentHash = null) {
  return await verifyOnDevice(spaceId, filePath, currentHash)
}

// Whether a copy of exactly this content is on the device, with no side effect: the claim is keyed
// by name, which two owners' files can share, so a listing that still holds the claim for one
// owner's file must not lose it to a check made on behalf of the other's.
export async function hasDownloadedCopy(spaceId, filePath, contentHash) {
  if (!contentHash) return false
  const node = await downloadsBee.get(spaceId + ':' + filePath)
  const rec = node?.value
  if (!rec || rec.hash !== contentHash) return false
  return statOrNull(claimedPathFor(filePath, rec)) !== null
}

// Strict form for callers that DROP work when the answer is yes (the resume scan's
// completed-row guard): the claim must name the same content hash we are being asked about.
// verifyOnDevice compares hashes only when BOTH sides carry one, so a hashless claim — an older
// record, or a loose intent row — would otherwise answer "downloaded" for content it has never
// seen and the pending row would be discarded instead of fetched.
export async function isDownloadedWithHash(spaceId, filePath, contentHash) {
  if (!contentHash) return false
  const node = await downloadsBee.get(spaceId + ':' + filePath)
  if (node?.value?.hash !== contentHash) return false
  return await verifyOnDevice(spaceId, filePath, contentHash)
}

// For a file you OWN (added/shared by you, never downloaded), remember where its
// local source lives so "Open in folder" reveals the real file instead of
// guessing <Downloads>/<basename>. Kept under a separate `src:` key namespace so
// it never trips the downloaded check (which would mis-flag a peer copy as "downloaded").
// The volume root (folders/volume-root.js) is read only while the file is there: a link re-recorded
// for a file that is away keeps what it knew. The same goes for `restoreMark` (core/restore-mark.js):
// it is this store's once the file was seen on this computer.
export async function markOwnedSource(spaceId, filePath, sourcePath) {
  const known = await getOwnedSource(spaceId, filePath)
  const here = statOrNull(sourcePath) !== null
  const kept = known?.sourcePath === sourcePath ? known : null
  await putOwnedSource(spaceId, filePath, {
    sourcePath,
    volumeRoot: here ? volumeRootOfFile(sourcePath) : kept?.volumeRoot ?? null,
    seenHere: here || (kept?.seenHere ?? true),
  })
}

// Puts back a link read earlier, as it was: its file may be away.
/** @param {string} spaceId @param {string} filePath @param {OwnedSource} source */
export async function restoreOwnedSource(spaceId, filePath, source) {
  await putOwnedSource(spaceId, filePath, source)
}

async function putOwnedSource(spaceId, filePath, { sourcePath, volumeRoot, seenHere }) {
  await downloadsBee.put('src:' + spaceId + ':' + filePath, { sourcePath, addedAt: Date.now(), volumeRoot, restoreMark: seenHere ? restoreMark : null })
}

// `seenHere` is false for a link a restored backup brought whose file has not been on this computer
// since: a missing file is then one not copied back yet, not a deleted one.
/** @typedef {{ sourcePath: string, volumeRoot: string | null, seenHere: boolean }} OwnedSource */
/** @param {string} spaceId @param {string} filePath @returns {Promise<OwnedSource | null>} */
export async function getOwnedSource(spaceId, filePath) {
  const { value } = (await downloadsBee.get('src:' + spaceId + ':' + filePath)) ?? {}
  if (!value?.sourcePath) return null
  return { sourcePath: value.sourcePath, volumeRoot: value.volumeRoot ?? null, seenHere: (value.restoreMark ?? null) === restoreMark }
}

export async function getOwnedSourcePath(spaceId, filePath) {
  return (await getOwnedSource(spaceId, filePath))?.sourcePath ?? null
}

export async function clearOwnedSource(spaceId, filePath) {
  await downloadsBee.del('src:' + spaceId + ':' + filePath)
}

// Where a claim's file lives. `localPath` is authoritative — a collision-avoiding
// download may not sit at <root>/<basename>. Rows written before localPath existed have
// no recorded path; those can only ever have landed under the app's folder, since
// per-space folders did not exist when they were written.
export function claimedPathFor(filePath, rec) {
  return rec?.localPath || path.join(getNewSpaceDownloadDir(), path.basename(filePath))
}

// Every folder the claims of these spaces name: the folder a copy was downloaded into, or the one it
// sits in for a claim from before claims named their folder. One range scan per space, so the
// verified and source namespaces are never read.
/** @param {Iterable<string>} spaceIds @returns {Promise<string[]>} */
export async function listClaimFolders(spaceIds) {
  const folders = new Set()
  for (const spaceId of spaceIds) {
    for await (const { value } of downloadsBee.createReadStream(prefixRange(spaceId + ':'))) {
      const folder = claimFolder(value)
      if (folder) folders.add(folder)
    }
  }
  return [...folders]
}

function claimFolder(rec) {
  if (typeof rec?.destDir === 'string' && rec.destDir) return rec.destDir
  return typeof rec?.localPath === 'string' && rec.localPath ? path.dirname(rec.localPath) : null
}

export async function cleanupDownloadHistory(spaceId) {
  const batch = downloadsBee.batch()
  for (const prefix of [spaceId + ':', 'verified:' + spaceId + ':', 'src:' + spaceId + ':']) {
    for await (const entry of downloadsBee.createReadStream(prefixRange(prefix))) {
      await batch.del(entry.key)
    }
  }
  await batch.flush()
  log.info('cleaned download history for space', spaceId)
}

// A mirror's verified rows hold a mount-relative `local`; a manual download of the same share holds
// an absolute one and keeps its row.
export async function forgetMirrorVerified(spaceId, shareId) {
  const batch = downloadsBee.batch()
  for await (const { key, value } of downloadsBee.createReadStream(prefixRange(verifiedPrefix(spaceId, shareId)))) {
    if (typeof value?.local === 'string' && !path.isAbsolute(value.local)) await batch.del(key)
  }
  await batch.flush()
}

export class DownloadsBee extends Subsystem {
  async _open() { await initDownloads() }

  async _close() {
    const bee = downloadsBee
    downloadsBee = undefined
    await bee?.close()
  }
}
