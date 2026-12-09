// What changed in one share between an earlier version of a catalog and the version read now: each
// changed path with its live entry before and after, null where it had none. The comparison walks
// only the parts of the catalog that differ, so it costs the change, not the share.
import { prefixRange } from '../core/bee-keys.js'
import { sharePrefixKey, fileKey, catalogEntry } from './catalog-keys.js'

/** @typedef {{ relPath: string, size: number, mtime: number, contentHash: string | null }} CatalogEntry */
/** @typedef {{ before: CatalogEntry | null, after: CatalogEntry | null }} EntryChange */

const liveEntry = (relPath, node) => (node?.value && !node.value.deletedAt ? catalogEntry(relPath, node.value) : null)

/**
 * `also` names paths to report whether or not they changed, read at the same version as the rest.
 * Null when `since` is not an earlier version of this catalog, or more than `limit` paths changed:
 * the caller reads the share whole.
 * @param {import('hyperbee')} bee
 * @param {string} shareId
 * @param {{ since: number, also?: string[], limit?: number }} opts
 * @returns {Promise<{ version: number, changes: Map<string, EntryChange> } | null>}
 */
export async function diffShareEntries(bee, shareId, { since, also = [], limit = Infinity }) {
  const now = bee.checkout(bee.version)
  try {
    if (since > now.version) return null
    const prefix = sharePrefixKey(shareId)
    /** @type {Map<string, EntryChange>} */
    const changes = new Map()
    if (since < now.version) {
      for await (const { left, right } of now.createDiffStream(since, prefixRange(prefix))) {
        if (changes.size >= limit) return null
        const relPath = (left || right).key.slice(prefix.length)
        changes.set(relPath, { before: liveEntry(relPath, right), after: liveEntry(relPath, left) })
      }
    }
    const rest = also.filter((relPath) => !changes.has(relPath))
    const nodes = await Promise.all(rest.map((relPath) => now.get(fileKey(shareId, relPath))))
    rest.forEach((relPath, i) => {
      const entry = liveEntry(relPath, nodes[i])
      changes.set(relPath, { before: entry, after: entry })
    })
    return { version: now.version, changes }
  } finally {
    await now.close().catch(() => {})
  }
}
