import fs from 'bare-fs'
import path from 'bare-path'
import { volumeUnmounted } from './volume-root.js'

// The errors that say a path is not there. Any other (no permission, an I/O error, a share that
// stopped answering) says only that it could not be looked at.
function saysGone(err) {
  return err?.code === 'ENOENT' || err?.code === 'ENOTDIR'
}

// Is a file present under EXACTLY this name? A following stat says "yes" for a file that only
// changed case (APFS and NTFS fold), changed Unicode normalization, or was replaced by a symlink
// — but the diff that decides a retire compares exact readdir names, and a retire confirmed
// against a weaker test than the one that proposed it never runs: the folded name stays
// advertised to every peer forever. Stat first, so a genuinely missing file costs no readdir.
//
// With `root`, the folders between it and the file are held to the same rule: a folder renamed by
// letter case still opens every file in it under the old path.
//
// A path that may not be read counts as present: nothing says its file is gone, and a retire
// withdraws it from everyone.
/** @param {string} absPath @param {string | null} [root] */
export function fileExactlyPresent(absPath, root = null) {
  return exactlyPresent(absPath, root, () => false)
}

// `renamedAway` may answer a file that still opens as absent before any folder is listed for it.
function exactlyPresent(absPath, root, renamedAway) {
  try {
    if (!fs.statSync(absPath).isFile()) return false
  } catch (err) {
    return !saysGone(err)
  }
  if (root !== null && renamedAway(absPath, root)) return false
  if (!exactlyIn(path.dirname(absPath), path.basename(absPath), (entry) => entry.isFile())) return false
  if (root === null) return true
  let dir = root
  for (const name of foldersBetween(root, absPath)) {
    if (!exactlyIn(dir, name, (entry) => entry.isDirectory())) return false
    dir = path.join(dir, name)
  }
  return true
}

function exactlyIn(dir, name, isKind) {
  try {
    const entry = fs.readdirSync(dir, { withFileTypes: true }).find((e) => e.name === name)
    return entry ? isKind(entry) : false
  } catch (err) {
    return !saysGone(err)
  }
}

const foldersBetween = (root, absPath) => path.relative(root, absPath).split(path.sep).slice(0, -1)

// How long a retire may use a folder listing another retire made: long enough that a rename of a
// whole folder lists it a few times rather than once per file, and well inside the time a bulk
// tombstone waits in the catalog batch before anyone sees it.
const RETIRE_LISTING_MS = 500

// fileExactlyPresent for the retires of a scan, where a rename by letter case alone asks it about
// every file in the folder. Only an absence is ever answered early, and only when two witnesses
// agree: the volume, asked now, spells the path in another case, and a listing at most
// RETIRE_LISTING_MS old lacks the exact name. Neither is enough alone. A listing misses a file that
// came back since, and FAT answers with the spelling last looked up, not the one on the disk.
// Everything else is answered by fileExactlyPresent.
export function createRetireConfirm({ now = Date.now } = {}) {
  const listings = new Map()

  function recentListing(dir) {
    const at = now()
    for (const [key, listing] of listings) {
      if (at < listing.at || at - listing.at > RETIRE_LISTING_MS) listings.delete(key)
    }
    let listing = listings.get(dir)
    if (!listing) {
      listing = { at, ...namesOf(fs.readdirSync(dir, { withFileTypes: true })) }
      listings.set(dir, listing)
    }
    return listing
  }

  function listedAbsent(absPath, root) {
    let dir = root
    for (const name of foldersBetween(root, absPath)) {
      if (!recentListing(dir).folders.has(name)) return true
      dir = path.join(dir, name)
    }
    return !recentListing(dir).files.has(path.basename(absPath))
  }

  function renamedAway(absPath, root) {
    try {
      return spelledInAnotherCase(absPath, root) && listedAbsent(absPath, root)
    } catch {
      return false
    }
  }

  return {
    /** @param {string} absPath @param {string | null} [root] */
    filePresent: (absPath, root = null) => exactlyPresent(absPath, root, renamedAway),
    forget: () => listings.clear(),
  }
}

// Whether the volume's own spelling of a path differs from this one by letter case alone. A
// link on the way or another Unicode form is not that, and is left to fileExactlyPresent.
function spelledInAnotherCase(absPath, root) {
  const asked = path.join(fs.realpathSync(root), path.relative(root, absPath))
  const onDisk = fs.realpathSync(absPath)
  return onDisk !== asked && onDisk.toLowerCase() === asked.toLowerCase()
}

const namesOf = (entries) => ({
  files: new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name)),
  folders: new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)),
})

// Exact-name presence for a pass over many files: each folder is listed once, without blocking,
// and every file in it is answered from that listing, under the same rule as fileExactlyPresent.
// Asking per file instead lists a folder once for each file in it. A listing is only as fresh as
// the pass that made it, so one is made per pass and never kept. null: the folder could not be
// listed, which says nothing about the files in it.
export function createFolderListing({ readdir = fs.promises.readdir } = {}) {
  const listings = new Map()
  const listingOf = (dir) => {
    let names = listings.get(dir)
    if (!names) {
      names = readdir(dir, { withFileTypes: true }).then(namesOf, (err) => (saysGone(err) ? namesOf([]) : null))
      listings.set(dir, names)
    }
    return names
  }
  return {
    /** @param {string} absPath @param {string} root */
    async filePresent(absPath, root) {
      let dir = root
      for (const name of foldersBetween(root, absPath)) {
        const names = await listingOf(dir)
        if (!names) return null
        if (!names.folders.has(name)) return false
        dir = path.join(dir, name)
      }
      const names = await listingOf(dir)
      return names ? names.files.has(path.basename(absPath)) : null
    },
  }
}

// Presence as the app will OPEN the path — a following stat. For a file whose identity is its
// recorded absolute path (a loose share), a case-only rename on a folding volume or a symlinked
// source keeps it readable, so it stays shared.
export function fileStatPresent(absPath) {
  try {
    return fs.statSync(absPath).isFile()
  } catch {
    return false
  }
}

function linkTarget(absPath) {
  try { return path.resolve(path.dirname(absPath), fs.readlinkSync(absPath)) } catch { return absPath }
}

/** @typedef {'present' | 'deleted' | 'unavailable'} LooseSourceState */

// A loose file's folder plays the part a folder share's root plays. The file missing from a folder
// that is there is a deletion; a folder that is not there (an unmounted share, an unplugged disk, a
// rename above it) is ambiguous and never a delete, and so is one whose volume is not mounted. For a
// link, all of it is asked of the target. A file that may not be looked at is out of reach too, and
// so is one a restored backup names that has not been on this computer since: its folder can be there
// long before the files are copied back into it.
/** @param {{ sourcePath: string, volumeRoot: string | null, seenHere: boolean }} source @returns {LooseSourceState} */
export function looseSourceState({ sourcePath: absPath, volumeRoot, seenHere }) {
  try {
    if (fs.statSync(absPath).isFile()) return 'present'
  } catch (err) {
    if (!saysGone(err)) return 'unavailable'
  }
  if (!seenHere || volumeUnmounted(volumeRoot)) return 'unavailable'
  try {
    return fs.statSync(path.dirname(linkTarget(absPath))).isDirectory() ? 'deleted' : 'unavailable'
  } catch {
    return 'unavailable'
  }
}

// Whether a path is something a folder's share leaves out: a link, or a special file. Asked of
// the entry itself, never of what a link points at, which is the folder walk's rule too. A path
// that is gone is not left out; its event is what retires it.
export function isLinkOrSpecial(absPath) {
  try {
    return !fs.lstatSync(absPath).isFile()
  } catch {
    return false
  }
}

// The enqueue-time facts of a path: size feeds the ordering, size+mtime the fold/supersede test.
export function statFacts(absPath) {
  try {
    const st = fs.statSync(absPath)
    return { size: st.size, mtime: st.mtimeMs }
  } catch {
    return { size: 0, mtime: 0 }
  }
}
