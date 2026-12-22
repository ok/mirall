// The rows a folder screen shows, as a flat list the window draws a slice of. The list is never
// built row by row: it is a handful of segments (one per folder row, one per run of files directly
// in an open folder), so a folder of any size costs the same to lay out, and a row is found by its
// position. A folder that is open but whose contents have not been read yet is one pending row.
// Pure, so test/unit drives it under plain Node.
/** @import { ShareFolderRow } from '../../shared/contract/responses.js' */

/** @typedef {{ folders: readonly ShareFolderRow[], count: number }} FolderContents */
/** @typedef {{ kind: 'folder', start: number, size: 1, row: ShareFolderRow, depth: number, pos: number, setSize: number, open: boolean }} FolderSegment */
/** @typedef {{ kind: 'files', start: number, size: number, dir: string, depth: number, posBase: number, setSize: number }} FilesSegment */
/** @typedef {{ kind: 'pending', start: number, size: 1, dir: string, depth: number }} PendingSegment */
/** @typedef {FolderSegment | FilesSegment | PendingSegment} Segment */
/**
 * @typedef {{ kind: 'folder', segment: FolderSegment }
 *   | { kind: 'file', dir: string, at: number, depth: number, pos: number, setSize: number }
 *   | { kind: 'pending', dir: string, depth: number }} RowItem
 */

/** @param {string} path @returns {string} */
export const parentOf = (path) => path.slice(0, Math.max(path.lastIndexOf('/'), 0))

/**
 * @param {(dir: string) => FolderContents | null} contentsOf what has been read of a folder, null before
 * @param {(path: string) => boolean} isExpanded
 * @returns {{ segments: Segment[], length: number }}
 */
export function buildSegments(contentsOf, isExpanded) {
  /** @type {Segment[]} */
  const segments = []
  let at = 0
  /** @param {string} dir @param {number} depth */
  const walk = (dir, depth) => {
    const contents = contentsOf(dir)
    if (!contents) {
      segments.push({ kind: 'pending', start: at, size: 1, dir, depth })
      at += 1
      return
    }
    const setSize = contents.folders.length + contents.count
    contents.folders.forEach((row, i) => {
      const open = isExpanded(row.path)
      segments.push({ kind: 'folder', start: at, size: 1, row, depth, pos: i + 1, setSize, open })
      at += 1
      if (open) walk(row.path, depth + 1)
    })
    if (contents.count === 0) return
    segments.push({ kind: 'files', start: at, size: contents.count, dir, depth, posBase: contents.folders.length, setSize })
    at += contents.count
  }
  walk('', 0)
  return { segments, length: at }
}

/** @param {readonly Segment[]} segments @param {number} index @returns {Segment | null} */
export function segmentAt(segments, index) {
  let lo = 0
  let hi = segments.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const s = segments[mid]
    if (index < s.start) hi = mid - 1
    else if (index >= s.start + s.size) lo = mid + 1
    else return s
  }
  return null
}

/** @param {readonly Segment[]} segments @param {number} index @returns {RowItem | null} */
export function itemAt(segments, index) {
  const s = segmentAt(segments, index)
  if (!s) return null
  if (s.kind === 'folder') return { kind: 'folder', segment: s }
  if (s.kind === 'pending') return { kind: 'pending', dir: s.dir, depth: s.depth }
  const at = index - s.start
  return { kind: 'file', dir: s.dir, at, depth: s.depth, pos: s.posBase + at + 1, setSize: s.setSize }
}

/** @param {number} at @param {number} pageSize @returns {number} */
export const pageOffset = (at, pageSize) => Math.floor(at / pageSize) * pageSize

/**
 * The reads rows `first` to `last` rest on: each page of files in view, and the first page of every
 * folder in view or open there, which is what carries its subfolder rows and its file count.
 * @param {readonly Segment[]} segments @param {number} first @param {number} last @param {number} pageSize
 * @returns {{ dir: string, offset: number }[]}
 */
export function pagesInRange(segments, first, last, pageSize) {
  /** @type {Map<string, { dir: string, offset: number }>} */
  const out = new Map()
  /** @param {string} dir @param {number} offset */
  const want = (dir, offset) => { out.set(dir + '\n' + offset, { dir, offset }) }
  for (const s of segments) {
    if (s.start > last) break
    if (s.start + s.size <= first) continue
    if (s.kind === 'folder') {
      want(parentOf(s.row.path), 0)
      // An open folder that was read as empty has no row that asks for it, so its own row does.
      if (s.open) want(s.row.path, 0)
      continue
    }
    want(s.dir, 0)
    if (s.kind === 'pending') continue
    const from = Math.max(first, s.start) - s.start
    const to = Math.min(last, s.start + s.size - 1) - s.start
    for (let offset = pageOffset(from, pageSize); offset <= to; offset += pageSize) want(s.dir, offset)
  }
  return [...out.values()]
}

/**
 * Where a row sits in the list: a folder by its path, a file by its folder and its place in it.
 * @param {readonly Segment[]} segments @param {{ folder: string } | { dir: string, at: number }} row
 *   `at` is -1 for a file in no page that has been read
 * @returns {number} -1 when the row is not shown
 */
export function indexOfRow(segments, row) {
  if ('at' in row && row.at < 0) return -1
  for (const s of segments) {
    if ('folder' in row) {
      if (s.kind === 'folder' && s.row.path === row.folder) return s.start
    } else if (s.kind === 'files' && s.dir === row.dir) return row.at < s.size ? s.start + row.at : -1
  }
  return -1
}
