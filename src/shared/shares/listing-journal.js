// What changed in one listing, in the order it changed, so a reader can ask for everything since
// the point it last read to. An entry names a file whose row changed, or a folder whose files or
// subfolders came or went. The journal is bounded: a reader further behind than it reaches, one
// holding a token from another journal, and any reader after `forget` is told to read again.
//
// Pure, so test/unit drives it under plain Node.

/** @typedef {{ paths: Set<string>, relisted: Set<string> }} ListingChanges */

const SEPARATOR = '.'

/**
 * @param {{ id: string, limit?: number }} opts `id` tells this journal's tokens from any other's
 */
export function createListingJournal({ id, limit = 1000 }) {
  /** @type {{ seq: number, relPath?: string, dir?: string }[]} */
  let entries = []
  let seq = 0
  // The last point the journal no longer answers from.
  let floor = 0

  function push(entry) {
    seq += 1
    entries.push({ seq, ...entry })
    if (entries.length <= limit) return
    floor = entries[0].seq
    entries = entries.slice(1)
  }

  return {
    /** A file's row changed. @param {string} relPath */
    touch: (relPath) => push({ relPath }),
    /** A folder's files or subfolders came or went. @param {string} dir */
    relist: (dir) => push({ dir }),
    /** Something changed that the journal cannot name: no reader may follow across this point. */
    forget() {
      seq += 1
      floor = seq
      entries = []
    },
    /** @returns {string} */
    token: () => id + SEPARATOR + seq,
    /**
     * What changed since a token this journal gave out; null when it cannot say.
     * @param {string} token @returns {ListingChanges | null}
     */
    since(token) {
      const cut = String(token).lastIndexOf(SEPARATOR)
      const at = cut < 0 ? NaN : Number(token.slice(cut + 1))
      if (cut < 0 || token.slice(0, cut) !== id || !Number.isInteger(at) || at < floor || at > seq) return null
      const changes = { paths: /** @type {Set<string>} */ (new Set()), relisted: /** @type {Set<string>} */ (new Set()) }
      for (const entry of entries) {
        if (entry.seq <= at) continue
        if (entry.relPath !== undefined) changes.paths.add(entry.relPath)
        else changes.relisted.add(/** @type {string} */ (entry.dir))
      }
      return changes
    },
  }
}
