// What a page of a folder listing means across successive reads. Pure, so the never-blank rule is
// testable without React; the query store holds the raw answers and never interprets them.
/** @import { ShareFolderListing } from '../../shared/contract/responses.js' */
/** @import { ShareFileRow } from '../types/types.js' */

/** @typedef {Error & { code?: string }} ListingError */

/**
 * The page worth showing after a new answer. A peer read can come back partial while the owner is
 * away or still indexing, so an incomplete answer never replaces a complete one; it does replace an
 * earlier incomplete one, which is the list filling in.
 * @param {ShareFolderListing | null} kept @param {ShareFolderListing | null} next
 * @returns {ShareFolderListing | null}
 */
export function foldPage(kept, next) {
  if (!next) return kept
  if (kept && kept.complete && !next.complete) return kept
  return kept ? { ...next, entries: keepRowIdentity(kept.entries, next.entries) } : next
}

// Every row field except the key. Typed total over `ShareFileRow`, so a new field fails `tsc` until
// it is compared here: an unchanged row keeps its old object AND values, so a field missing here
// would paint stale. Live transfer progress is not a row field; it reaches the row per path from
// the decoration channel, so a frame never touches the row object.
/** @type {Readonly<Record<Exclude<keyof ShareFileRow, 'relPath'>, true>>} */
const COMPARED = {
  size: true,
  hash: true,
  mtime: true,
  status: true,
  localPath: true,
  verified: true,
  mirrored: true,
  pendingBytes: true,
  errorCode: true,
  transferId: true,
}
const KEYS = /** @type {(keyof typeof COMPARED)[]} */ (Object.keys(COMPARED))

/**
 * A fresh read's rows, with the previous OBJECT wherever a row did not change: a re-read hands
 * every row a new identity, which would defeat the memo on the row and repaint the view on every
 * change anywhere in the share. The result always has exactly `next`'s content.
 * @param {readonly ShareFileRow[]} prev @param {ShareFileRow[]} next @returns {ShareFileRow[]}
 */
export function keepRowIdentity(prev, next) {
  if (prev.length === 0) return next
  const before = new Map(prev.map((row) => [row.relPath, row]))
  return next.map((row) => {
    const old = before.get(row.relPath)
    return old && KEYS.every((k) => old[k] === row[k]) ? old : row
  })
}

// A gone or access-revoked share is terminal: its rows are cleared, or a deleted share lingers as
// a phantom listing. Every other failure keeps what is on screen.
/** @type {Set<string | undefined>} */
const TERMINAL_CODES = new Set(['SHARE_NOT_FOUND', 'EOWNERSHIP'])

/** @param {ListingError | null} error @returns {boolean} */
export const isTerminalListingError = (error) => !!error && TERMINAL_CODES.has(error.code)

// A filter opens every folder it leaves, up to this many matches: beyond it the reveal would be a
// wall of rows, and the folders stay as the user had them.
export const REVEAL_MAX_MATCHES = 200
