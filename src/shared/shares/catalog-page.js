// The files directly inside a folder of a share, read from the catalog. A catalog keys a file by
// its whole path, so the files of a folder are interleaved with everything below its subfolders;
// the walk steps over each subfolder with one seek, and costs the files of the folder plus one seek
// per subfolder, never the folder's whole subtree.
//
// A listing shows names in an order the catalog does not hold (compareListingOrder), so a folder's
// names are read once, sorted and kept, and a page is a slice of them.
//
// Pure: the catalog arrives as `openRange`, so test/unit drives it over a sorted array.
import { prefixRange } from '../core/bee-keys.js'
import { relKeyEscapes } from '../folders/path-keys.js'
import { sharePrefixKey } from './catalog-keys.js'

/** @typedef {{ key: string, value: object | null }} CatalogNode */
/** @typedef {(range: { gte: string, lt: string }) => AsyncIterable<CatalogNode>} OpenRange */

// The first key past everything below `folderKey + '/'`.
const pastFolder = (folderKey) => prefixRange(folderKey + '/').lt

/** @param {string} shareId @param {string} dir @returns {string} */
export const folderKeyPrefix = (shareId, dir) => sharePrefixKey(shareId) + (dir ? dir + '/' : '')

/**
 * The files directly inside a folder, in the catalog's order.
 * @param {OpenRange} openRange
 * @param {{ shareId: string, dir: string }} at
 * @returns {AsyncGenerator<{ name: string, node: CatalogNode }>}
 */
export async function* directFiles(openRange, { shareId, dir }) {
  const base = folderKeyPrefix(shareId, dir)
  const { lt } = prefixRange(base)
  let from = base
  for (;;) {
    let seek = null
    for await (const node of openRange({ gte: from, lt })) {
      const name = node.key.slice(base.length)
      const cut = name.indexOf('/')
      if (cut < 0) { yield { name, node }; continue }
      seek = pastFolder(base + name.slice(0, cut))
      break
    }
    if (seek === null || seek >= lt) return
    from = seek
  }
}

/**
 * The names of the live files directly in a folder that the filter shows, in the catalog's order.
 * @param {OpenRange} openRange
 * @param {{ shareId: string, dir: string, keeps: (dir: string, name: string) => boolean }} at
 * @returns {Promise<string[]>}
 */
export async function readFolderNames(openRange, { shareId, dir, keeps }) {
  const names = []
  for await (const { name, node } of directFiles(openRange, { shareId, dir })) {
    const value = /** @type {{ deletedAt?: number } | null} */ (node.value)
    if (!value || value.deletedAt || !keeps(dir, name)) continue
    if (!relKeyEscapes(dir ? dir + '/' + name : name)) names.push(name)
  }
  return names
}
