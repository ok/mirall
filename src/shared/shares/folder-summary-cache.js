// What a listing built from a catalog, kept so paging through a folder and re-reading it build it
// once, not once per page: the summary of a share's folders, and the sorted names of the files in
// the folders being read. Each is valid for exactly the catalog version it was built from and the
// filter term it was built with; a read at any other version builds again. Both are bounded, so
// neither typing a filter nor opening folders can grow them: the oldest goes first. The names are
// the one thing here that grows with a folder's files, which is why few folders are kept.
/** @import { FolderSummary } from './folder-summary.js' */

const LIMIT = 8

/** @type {Map<string, { version: string, summary: FolderSummary }>} */
const kept = new Map()

const keyOf = (spaceId, share, needle) => [spaceId, share.owner, share.id, needle].join('|')

/**
 * @param {string} spaceId
 * @param {{ owner: string, id: string }} share
 * @param {string} version the catalog's version and, for a member, its download history's
 * @param {string} needle
 * @returns {FolderSummary | null}
 */
export function takeFolderSummary(spaceId, share, version, needle) {
  const hit = kept.get(keyOf(spaceId, share, needle))
  return hit && hit.version === version ? hit.summary : null
}

/**
 * @param {string} spaceId
 * @param {{ owner: string, id: string }} share
 * @param {string} version
 * @param {FolderSummary} summary
 */
export function keepFolderSummary(spaceId, share, version, summary) {
  const key = keyOf(spaceId, share, summary.needle)
  kept.delete(key)
  kept.set(key, { version, summary })
  while (kept.size > LIMIT) kept.delete(/** @type {string} */ (kept.keys().next().value))
}

const NAMES_LIMIT = 4

/** @type {Map<string, { version: number, names: string[] }>} */
const keptNames = new Map()

const namesKey = (spaceId, share, needle, dir) => keyOf(spaceId, share, needle) + '|' + dir

/**
 * @param {string} spaceId
 * @param {{ owner: string, id: string }} share
 * @param {{ version: number, needle: string, dir: string }} at
 * @returns {string[] | null}
 */
export function takeFolderNames(spaceId, share, { version, needle, dir }) {
  const hit = keptNames.get(namesKey(spaceId, share, needle, dir))
  return hit && hit.version === version ? hit.names : null
}

/**
 * @param {string} spaceId
 * @param {{ owner: string, id: string }} share
 * @param {{ version: number, needle: string, dir: string }} at
 * @param {string[]} names
 */
export function keepFolderNames(spaceId, share, { version, needle, dir }, names) {
  const key = namesKey(spaceId, share, needle, dir)
  keptNames.delete(key)
  keptNames.set(key, { version, names })
  while (keptNames.size > NAMES_LIMIT) keptNames.delete(/** @type {string} */ (keptNames.keys().next().value))
}

export function resetFolderSummaries() {
  kept.clear()
  keptNames.clear()
}
