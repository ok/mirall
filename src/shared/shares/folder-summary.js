// What a folder row says about files nobody has loaded: one record per subfolder of a share, built
// in a single pass over its catalog. A record holds the names of the subfolders directly inside it
// and, for everything below it, the file count, the size, the subfolder count, how many files their
// owner is still preparing, and how many of them, and how many bytes, this device holds. Memory
// grows with the number of subfolders, never with the number of files.
//
// With a filter term the same pass keeps only what matches: a file whose name matches, and every
// file under a folder whose name matches. A folder that does not match stays only for the matches
// below it, and its numbers describe those matches.
//
// Pure, so test/unit drives it under plain Node.
import { relKeyEscapes } from '../folders/path-keys.js'
import { foldSearchText } from '../contract/text-fold.js'
import { compareListingOrder } from '../contract/listing-order.js'

/** @typedef {{ name: string, path: string, folders: string[], fileCount: number, totalBytes: number, folderCount: number, preparing: number, onDevice: number, onDeviceBytes: number }} FolderRecord */
/** @typedef {{ dirs: Map<string, FolderRecord>, needle: string, keeps: (dir: string, name: string) => boolean }} FolderSummary */
/** @typedef {{ relPath: string, size?: number, contentHash?: string | null }} SummaryEntry */

/** @param {string} term @returns {string} */
export const filterNeedle = (term) => foldSearchText(String(term || '').trim())

const nameMatches = (name, needle) => foldSearchText(name).includes(needle)

/** @param {string} name @param {string} path @returns {FolderRecord} */
const emptyRecord = (name, path) => ({ name, path, folders: [], fileCount: 0, totalBytes: 0, folderCount: 0, preparing: 0, onDevice: 0, onDeviceBytes: 0 })

/** @param {string} dir @returns {string} */
export const parentDir = (dir) => dir.slice(0, Math.max(dir.lastIndexOf('/'), 0))

// Whether a folder, or one above it, matches the term: such a folder keeps every file below it.
function createFolderMatcher(needle) {
  const known = new Map([['', false]])
  return function matches(dir) {
    const hit = known.get(dir)
    if (hit !== undefined) return hit
    const answer = matches(parentDir(dir)) || nameMatches(dir.slice(dir.lastIndexOf('/') + 1), needle)
    known.set(dir, answer)
    return answer
  }
}

/**
 * A summary that follows its catalog: `add` counts an entry, `remove` takes back one that was
 * counted, each with whether this device held its content at the time. A folder left with no file
 * below it goes, with every folder above it that it leaves empty. `result` is one object for the
 * summary's life, current after every call. `onFolders` hears of each folder that gains or loses
 * a subfolder.
 * @param {{ term?: string, onFolders?: (dir: string) => void }} [opts]
 * @returns {{ add: (entry: SummaryEntry, held?: boolean) => boolean, remove: (entry: SummaryEntry, held?: boolean) => boolean, result: () => FolderSummary }}
 */
export function createFolderSummary({ term = '', onFolders = () => {} } = {}) {
  const needle = filterNeedle(term)
  const folderMatches = createFolderMatcher(needle)
  const keeps = (dir, name) => needle === '' || folderMatches(dir) || nameMatches(name, needle)
  /** @type {Map<string, FolderRecord>} */
  const dirs = new Map([['', emptyRecord('', '')]])
  const summary = { dirs, needle, keeps }
  // Records whose subfolder names were added to since they were last put in listing order.
  /** @type {Set<FolderRecord>} */
  const unsorted = new Set()
  const recordOf = (dir) => /** @type {FolderRecord} */ (dirs.get(dir))

  function countFolder(from, by) {
    for (let up = from; ; up = parentDir(up)) {
      recordOf(up).folderCount += by
      if (up === '') break
    }
  }

  // The record for a folder, created with every folder above it; a new folder counts once in each
  // of those.
  function recordFor(dir) {
    const existing = dirs.get(dir)
    if (existing) return existing
    const parent = recordFor(parentDir(dir))
    const record = emptyRecord(dir.slice(dir.lastIndexOf('/') + 1), dir)
    dirs.set(dir, record)
    parent.folders.push(record.name)
    unsorted.add(parent)
    countFolder(parent.path, 1)
    onFolders(parent.path)
    return record
  }

  function dropIfEmpty(dir) {
    for (let at = dir; at !== '' && recordOf(at).fileCount === 0; at = parentDir(at)) {
      const record = recordOf(at)
      const parent = recordOf(parentDir(at))
      dirs.delete(at)
      unsorted.delete(record)
      parent.folders.splice(parent.folders.indexOf(record.name), 1)
      countFolder(parent.path, -1)
      onFolders(parent.path)
    }
  }

  function count(dir, entry, held, by) {
    const size = Number.isFinite(entry.size) ? /** @type {number} */ (entry.size) : 0
    for (let up = dir; ; up = parentDir(up)) {
      const record = recordOf(up)
      record.fileCount += by
      record.totalBytes += by * size
      if (!entry.contentHash) record.preparing += by
      if (held) {
        record.onDevice += by
        record.onDeviceBytes += by * size
      }
      if (up === '') break
    }
  }

  // Where a counted entry sits, or null for one the summary does not count.
  function placeOf(relPath) {
    if (relKeyEscapes(relPath)) return null
    const cut = relPath.lastIndexOf('/')
    const dir = cut < 0 ? '' : relPath.slice(0, cut)
    return keeps(dir, relPath.slice(cut + 1)) ? dir : null
  }

  return {
    add(entry, held = false) {
      const dir = placeOf(entry.relPath)
      if (dir === null) return false
      recordFor(dir)
      count(dir, entry, held, 1)
      return true
    },
    remove(entry, held = false) {
      const dir = placeOf(entry.relPath)
      if (dir === null || !dirs.has(dir)) return false
      count(dir, entry, held, -1)
      dropIfEmpty(dir)
      return true
    },
    result() {
      for (const record of unsorted) record.folders.sort(compareListingOrder)
      unsorted.clear()
      return summary
    },
  }
}
