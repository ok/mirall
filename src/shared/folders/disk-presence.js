import fs from 'bare-fs'
import path from 'bare-path'
import { volumeUnmounted } from './volume-root.js'

// Is a file present under EXACTLY this name? A following stat says "yes" for a file that only
// changed case (APFS and NTFS fold), changed Unicode normalization, or was replaced by a symlink
// — but the diff that decides a retire compares exact readdir names, and a retire confirmed
// against a weaker test than the one that proposed it never runs: the folded name stays
// advertised to every peer forever. Stat first, so a genuinely missing file costs no readdir.
export function fileExactlyPresent(absPath) {
  try {
    if (!fs.statSync(absPath).isFile()) return false
  } catch {
    return false
  }
  const name = path.basename(absPath)
  let entries
  try {
    entries = fs.readdirSync(path.dirname(absPath), { withFileTypes: true })
  } catch {
    return false
  }
  for (const entry of entries) if (entry.name === name) return entry.isFile()
  return false
}

// Exact-name presence for a pass over many files: each folder is listed once, without blocking,
// and every file in it is answered from that listing, under the same rule as fileExactlyPresent.
// Asking per file instead lists a folder once for each file in it. A listing is only as fresh as
// the pass that made it, so one is made per pass and never kept.
export function createFolderListing({ readdir = fs.promises.readdir } = {}) {
  const folders = new Map()
  const filesIn = (dir) => {
    let names = folders.get(dir)
    if (!names) {
      names = readdir(dir, { withFileTypes: true })
        .then((entries) => new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name)), () => null)
      folders.set(dir, names)
    }
    return names
  }
  return {
    async filePresent(absPath) {
      const names = await filesIn(path.dirname(absPath))
      return names ? names.has(path.basename(absPath)) : false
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
// link, all of it is asked of the target.
/** @param {{ sourcePath: string, volumeRoot: string | null }} source @returns {LooseSourceState} */
export function looseSourceState({ sourcePath: absPath, volumeRoot }) {
  if (fileStatPresent(absPath)) return 'present'
  if (volumeUnmounted(volumeRoot)) return 'unavailable'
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
