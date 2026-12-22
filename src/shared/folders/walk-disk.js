// Stat-only recursive walk of a mount root, producing '/'-separated relative keys
// ready for catalog comparison (Windows long-path prefixes stripped, ignores applied).
import fs from 'bare-fs'
import path from 'bare-path'
import { relToDriveKey, isAbsoluteDriveKey, relKeyEscapes, shouldIgnore, shouldPruneDir, stripLongPathPrefix } from './path-keys.js'
import { createLogger } from '../core/logger.js'
import { createLoopBudget } from '../core/loop-budget.js'
import { createVolumeTally } from './volume-root.js'

const log = createLogger('walk-disk')

// Every aborted walk raises this, not just a cancelled preview: the code is named for the first
// caller and kept because it is the on-the-wire value a catch already tests for. A caller that
// aborts a scan, a reconcile or a preview sees PREVIEW_CANCELLED and must treat it as "the walk
// stopped because I asked", never as a failure. The token's reason, when it carries one, says
// why the walk was ended and rides along in the message; the code is the same either way.
export class AbortError extends Error {
  constructor(reason = null) {
    super(reason?.message ? `preview cancelled: ${reason.message}` : 'preview cancelled')
    this.code = 'PREVIEW_CANCELLED'
  }
}

// One readdir entry -> its '/'-separated key relative to the root, or null when the entry must be
// skipped: outside the root, unrepresentable, or ignored. Shared by the stat-ing walk and the
// stat-free count below, so "already at the destination" counts exactly the files the walk sees.
function entryKey(entry, root, cleanRoot, ignore) {
  const dir = entry.parentPath ?? entry.path ?? root
  const abs = path.join(dir, entry.name)
  const rel = relToDriveKey(path.relative(cleanRoot, stripLongPathPrefix(abs)), path.sep)
  if (!rel) return null
  if (rel === '..' || rel.startsWith('../') || isAbsoluteDriveKey(rel)) {
    log.warn('skipping file outside mount root:', abs, '→', rel)
    return null
  }
  if (shouldIgnore(rel, ignore)) return null
  return { abs, rel }
}

// How many files already sit at a destination — the count the mount preview reports. Stat-free on
// purpose: it answers "how many", not "how big", and walkDisk's per-file statSync is a blocking
// syscall on the worker's only thread, so paying it for a number nobody reads stalls the dialog the
// user is standing in front of. It also counts a file the walk would set aside as unreadable, which
// is still very much at the destination.
export async function countDiskFiles(root, ignore) {
  const cleanRoot = stripLongPathPrefix(root)
  const entries = await fs.promises.readdir(root, { recursive: true, withFileTypes: true })
  const budget = createLoopBudget()
  let count = 0
  for (const entry of entries) {
    if (budget.spent()) await budget.cede()
    if (entry.isFile() && entryKey(entry, root, cleanRoot, ignore)) count += 1
  }
  return count
}

// Whether a directory's whole subtree is ignored, so the descent can be skipped. Conservative at
// every uncertainty: an unrepresentable or out-of-root directory is descended into, leaving the
// stat pass to warn about its files and discard them.
function dirIsPruned(abs, cleanRoot, ignore) {
  const rel = relToDriveKey(path.relative(cleanRoot, stripLongPathPrefix(abs)), path.sep)
  if (!rel || rel === '..' || rel.startsWith('../') || isAbsoluteDriveKey(rel)) return false
  return shouldPruneDir(rel, ignore)
}

// One directory per await, BFS over an index (same order as a recursive readdir, without the O(n²)
// of shifting a queue). Every directory is a checkpoint: progress is reported and the abort signal
// is checked between directories, where a single recursive readdir is one un-interruptible syscall
// that reports nothing until the whole tree is read — a slow enumeration then reads as wedged and a
// recovery starts a second walk beside it. An unreadable directory PROPAGATES, as the recursive form
// does (measured: EACCES rejects, it does not skip): swallowing it would report every file beneath
// as absent, and the reconcile diff turns absent into tombstones.
//
// A directory whose whole subtree is ignored is not descended into; ignores are otherwise applied
// per FILE in the stat pass below, because only some glob shapes cover everything beneath the
// directory they name. The stat pass stays the authority on what publishes — pruning only avoids
// reading what that pass would discard.
//
// A directory's own entries are a loop without an await, so one directory holding most of the
// tree cedes inside it; the abort is still honoured per directory.
async function enumerateFiles(root, cleanRoot, ignore, { onProgress, signal, budget }) {
  const files = []
  const leftOut = noneLeftOut()
  const dirs = [root]
  for (let i = 0; i < dirs.length; i++) {
    if (signal?.aborted) throw new AbortError(signal.reason)
    const dir = dirs[i]
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      if (budget.spent()) await budget.cede()
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!dirIsPruned(abs, cleanRoot, ignore)) dirs.push(abs)
      } else if (entry.isFile()) files.push({ name: entry.name, parentPath: dir })
      else if (entryKey({ name: entry.name, parentPath: dir }, root, cleanRoot, ignore)) leftOut[entry.isSymbolicLink() ? 'links' : 'special'] += 1
    }
    onProgress?.({ phase: 'enumerating', scanned: 0, total: files.length, bytes: 0 })
  }
  return { files, leftOut }
}

// What a folder holds that its share does not, by reason. A link is never followed, to a file or
// to a folder: its target can lie outside the shared folder, and what lies behind a link to a
// folder is not counted. Entries the ignore rules withhold are not left out, they are not asked
// about. Each reason is counted where the walk meets it, so the numbers are of one pass.
export function noneLeftOut() {
  return { links: 0, special: 0, unreadable: 0, names: 0 }
}

// Returns { onDisk: Map<relKey, { size, mtime }>, unreadable: Set<relKey>, leftOut, volumes }, where
// `volumes` says which volumes the files are on (volume-root.js).
// Stat-only — reads no file contents. `unreadable` holds paths that exist but
// couldn't be stat'd; they are skipped, never reported as absent — callers must
// not treat them as "absent" either, or the reconcile diff would see them as
// deleted and remove them from the share.
//
// statSync blocks the worker's only thread, so the loop cedes the event loop whenever its budget is
// spent. The abort check opens every iteration, which makes it the first thing to run after a cede:
// a pause or a cancel that arrived while the loop was ceded ends the walk before the next stat.
export async function walkDisk(root, ignore, { onProgress = null, signal = null, budget = createLoopBudget() } = {}) {
  const onDisk = new Map()
  const unreadable = new Set()
  const volumes = createVolumeTally(root)
  // Under Bare on Windows, recursive readdir can return a `\\?\E:\…`-prefixed
  // parentPath while `root` has none; normalising both sides keeps path.relative
  // from emitting the absolute target verbatim as a key.
  const cleanRoot = stripLongPathPrefix(root)
  const { files, leftOut } = await enumerateFiles(root, cleanRoot, ignore, { onProgress, signal, budget })
  const total = files.length
  let scanned = 0
  let bytes = 0
  onProgress?.({ phase: 'enumerating', scanned: 0, total, bytes: 0 })

  for (const entry of files) {
    if (budget.spent()) await budget.cede()
    if (signal?.aborted) throw new AbortError(signal.reason)
    const key = entryKey(entry, root, cleanRoot, ignore)
    if (!key) continue
    const { abs, rel } = key
    // A name no catalog key can carry (a '\' in a POSIX file name) is left out here, so the count
    // of files on disk is the count that can be shared.
    if (relKeyEscapes(rel)) { leftOut.names += 1; continue }
    let stat
    try { stat = fs.statSync(abs) } catch { unreadable.add(rel); leftOut.unreadable += 1; continue }
    const info = { size: stat.size, mtime: stat.mtimeMs }
    onDisk.set(rel, info)
    volumes.saw(rel, stat.dev)
    scanned += 1
    bytes += stat.size
    onProgress?.({ phase: 'scanning', scanned, total, bytes })
  }
  return { onDisk, unreadable, leftOut, volumes: volumes.result() }
}
