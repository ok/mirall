// What a listing built from a catalog, kept so paging through a folder and re-reading it build it
// once: the summary of a share's folders, and the sorted names of the files in the folders being
// read. Each is held at the version it describes, per filter term; the listing brings a kept one
// up to the live version from what changed, and reads whole only what it cannot. Both are bounded,
// so neither typing a filter nor opening folders can grow them: the oldest goes first. The names
// are the one thing here that grows with a folder's files, which is why few folders are kept. Beside
// them, and never in their place, the bytes of whole shares (share-totals.js).
import { compareListingOrder } from '../contract/listing-order.js'
/** @import { createFolderSummary } from './folder-summary.js' */
/** @import { createListingJournal } from './listing-journal.js' */

/**
 * `mode` is whose records say a file is held (the owner's, a mirror's, a browser's), `catalog` and
 * `records` the versions of the catalog and of the download history the summary counts. `journal`
 * names what changed in the listing while it was kept, and `transfers` is the state of the share's
 * transfers when a reader last asked for changes, null before the first asks.
 * @typedef {{ spaceId: string, shareId: string, mode: string, catalog: number, records: number, build: ReturnType<typeof createFolderSummary>, journal: ReturnType<typeof createListingJournal>, transfers: Map<string, string> | null }} KeptSummary
 */

const LIMIT = 8

/** @type {Map<string, KeptSummary>} */
const kept = new Map()

const keyOf = (spaceId, share, needle) => [spaceId, share.owner, share.id, needle].join('|')

/**
 * @param {string} spaceId
 * @param {{ owner: string, id: string }} share
 * @param {string} needle
 * @returns {KeptSummary | null}
 */
export function keptFolderSummary(spaceId, share, needle) {
  return kept.get(keyOf(spaceId, share, needle)) ?? null
}

/**
 * @param {string} spaceId
 * @param {{ owner: string, id: string }} share
 * @param {string} needle
 * @param {KeptSummary} summary
 */
export function keepFolderSummary(spaceId, share, needle, summary) {
  const key = keyOf(spaceId, share, needle)
  kept.delete(key)
  kept.set(key, summary)
  while (kept.size > LIMIT) kept.delete(/** @type {string} */ (kept.keys().next().value))
}

/** @param {string} spaceId @param {{ owner: string, id: string }} share @param {string} needle */
export function dropFolderSummary(spaceId, share, needle) {
  kept.delete(keyOf(spaceId, share, needle))
}

// One reader at a time brings a share's summary up to date, so a change is counted once and the
// readers behind it find the work done.
/** @type {Map<string, Promise<void>>} */
const turns = new Map()

/**
 * @template T
 * @param {string} spaceId
 * @param {{ owner: string, id: string }} share
 * @param {string} needle
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
export function inSummaryTurn(spaceId, share, needle, work) {
  const key = keyOf(spaceId, share, needle)
  const run = (turns.get(key) ?? Promise.resolve()).then(work)
  const tail = run.then(() => {}, () => {})
  turns.set(key, tail)
  tail.then(() => { if (turns.get(key) === tail) turns.delete(key) })
  return run
}

const NAMES_LIMIT = 4

/** @type {Map<string, { of: string, dir: string, version: number, names: string[] }>} */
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
  keptNames.set(key, { of: keyOf(spaceId, share, needle), dir, version, names })
  while (keptNames.size > NAMES_LIMIT) keptNames.delete(/** @type {string} */ (keptNames.keys().next().value))
}

// Where a name sits in a list in listing order, or where it would go.
function placeIn(names, name) {
  let low = 0
  let high = names.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (compareListingOrder(names[mid], name) < 0) low = mid + 1
    else high = mid
  }
  return low
}

const splitPath = (relPath) => {
  const cut = relPath.lastIndexOf('/')
  return { dir: cut < 0 ? '' : relPath.slice(0, cut), name: relPath.slice(cut + 1) }
}

/**
 * Brings the names kept for a share at one catalog version to a later one: the files `added` and
 * `removed` in between go into and out of their folder's list. A list kept at any other version
 * is left to miss.
 * @param {string} spaceId
 * @param {{ owner: string, id: string }} share
 * @param {string} needle
 * @param {{ from: number, to: number, added: string[], removed: string[] }} change
 */
export function moveFolderNames(spaceId, share, needle, { from, to, added, removed }) {
  const of = keyOf(spaceId, share, needle)
  for (const list of keptNames.values()) {
    if (list.of !== of || list.version !== from) continue
    for (const relPath of removed) {
      const { dir, name } = splitPath(relPath)
      const at = dir === list.dir ? placeIn(list.names, name) : -1
      if (at >= 0 && list.names[at] === name) list.names.splice(at, 1)
    }
    for (const relPath of added) {
      const { dir, name } = splitPath(relPath)
      if (dir !== list.dir) continue
      const at = placeIn(list.names, name)
      if (list.names[at] !== name) list.names.splice(at, 0, name)
    }
    list.version = to
  }
}

// The files of a share and their bytes, in all and held here, at the versions of the catalog and of
// the download history they count. A few numbers whatever the share's size, so there is room for every share of
// any space someone opens; the one read longest ago goes first. The key names the catalog and whose
// records say a file is held, so totals counted from one are never moved by the changes of another.
/** @typedef {{ catalog: number, records: number, files: number, totalBytes: number, heldBytes: number }} KeptTotals */
/** @typedef {{ spaceId: string, shareId: string, catalogKey: string | null, mode: string }} TotalsOf */

const TOTALS_LIMIT = 2000

/** @type {Map<string, KeptTotals>} */
const keptTotals = new Map()

/** @param {TotalsOf} of */
const totalsKey = ({ spaceId, shareId, catalogKey, mode }) => [spaceId, shareId, catalogKey, mode].join('|')

/** @param {TotalsOf} of @returns {KeptTotals | null} */
export function keptShareTotals(of) {
  return keptTotals.get(totalsKey(of)) ?? null
}

/** @param {TotalsOf} of @param {KeptTotals} totals */
export function keepShareTotals(of, totals) {
  const key = totalsKey(of)
  keptTotals.delete(key)
  keptTotals.set(key, totals)
  while (keptTotals.size > TOTALS_LIMIT) keptTotals.delete(/** @type {string} */ (keptTotals.keys().next().value))
}

// A poke of a listing that does not say where its change is recorded (`cause`) may have changed
// anything the listing shows: no reader follows its listing across it. A poke with no share id is
// every listing's in the space.
/** @param {{ kind: string, spaceId?: string, shareId?: string }} scope @param {{ cause?: string }} [payload] */
export function noteListingPoke(scope, payload = {}) {
  if (scope.kind !== 'share-files' || payload.cause) return
  for (const summary of kept.values()) {
    if (summary.spaceId !== scope.spaceId) continue
    if (!scope.shareId || summary.shareId === scope.shareId) summary.journal.forget()
  }
}

export function resetFolderSummaries() {
  kept.clear()
  keptTotals.clear()
  keptNames.clear()
  turns.clear()
}
