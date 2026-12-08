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
 * `holds` says whether this device holds an entry's content; absent, nothing is counted as held.
 * @param {{ term?: string, holds?: (entry: { relPath: string, contentHash?: string | null }) => boolean }} [opts]
 * @returns {{ add: (entry: { relPath: string, size?: number, contentHash?: string | null }) => boolean, result: () => FolderSummary }}
 */
export function createFolderSummary({ term = '', holds = () => false } = {}) {
  const needle = filterNeedle(term)
  const folderMatches = createFolderMatcher(needle)
  const keeps = (dir, name) => needle === '' || folderMatches(dir) || nameMatches(name, needle)
  /** @type {Map<string, FolderRecord>} */
  const dirs = new Map([['', emptyRecord('', '')]])

  // The record for a folder, created with every folder above it; a new folder counts once in each
  // of those.
  function recordFor(dir) {
    const existing = dirs.get(dir)
    if (existing) return existing
    const parent = recordFor(parentDir(dir))
    const record = emptyRecord(dir.slice(dir.lastIndexOf('/') + 1), dir)
    dirs.set(dir, record)
    parent.folders.push(record.name)
    for (let up = parent.path; ; up = parentDir(up)) {
      /** @type {FolderRecord} */ (dirs.get(up)).folderCount += 1
      if (up === '') break
    }
    return record
  }

  return {
    add(entry) {
      const relPath = entry.relPath
      if (relKeyEscapes(relPath)) return false
      const cut = relPath.lastIndexOf('/')
      const dir = cut < 0 ? '' : relPath.slice(0, cut)
      if (!keeps(dir, relPath.slice(cut + 1))) return false
      recordFor(dir)
      const size = Number.isFinite(entry.size) ? /** @type {number} */ (entry.size) : 0
      const held = holds(entry)
      for (let up = dir; ; up = parentDir(up)) {
        const record = /** @type {FolderRecord} */ (dirs.get(up))
        record.fileCount += 1
        record.totalBytes += size
        if (!entry.contentHash) record.preparing += 1
        if (held) {
          record.onDevice += 1
          record.onDeviceBytes += size
        }
        if (up === '') break
      }
      return true
    },
    result() {
      for (const record of dirs.values()) record.folders.sort(compareListingOrder)
      return { dirs, needle, keeps }
    },
  }
}
