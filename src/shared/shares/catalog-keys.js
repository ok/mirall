// The catalog's key grammar: how an entry is addressed inside a catalog bee, how the catalog's own
// key is written into a record, and how an entry node is classified once read.
//
// One owner for the field convention, read and write, so a future variant cannot drift across the
// many sites that touch it. Pure — no bee, no space record, no store — which is what lets the four
// modules that only need the grammar stop importing the catalog itself.

// PERSISTED: this prefix addresses every entry inside a catalog bee. Changing it re-addresses
// every row a peer has already replicated.
export const FILE_PREFIX = 'file/'

export function sharePrefixKey(shareId) {
  return FILE_PREFIX + shareId + '/'
}

export function fileKey(shareId, relPath) {
  return sharePrefixKey(shareId) + relPath
}

// A canonical 32-byte core key in lowercase hex. A peer's catalog key is self-asserted (its
// handshake or profile bee), and a wrong-length or non-string value throws out of store.get.
const CATALOG_KEY_HEX = /^[0-9a-f]{64}$/

export function isValidCatalogKey(catalogKeyHex) {
  return typeof catalogKeyHex === 'string' && CATALOG_KEY_HEX.test(catalogKeyHex)
}

// The in-memory row every catalog read hands out for one live entry value.
export function catalogEntry(relPath, value) {
  return { relPath, size: value.size, mtime: value.mtime, contentHash: value.contentHash ?? null }
}

// An SCK epoch: the non-negative integer naming which vault key decrypts a catalog.
export function isEpoch(value) {
  return Number.isInteger(value) && value >= 0
}

// The epoch field paired with a key prefix: 'catalogKey' → 'catalogEpoch', 'looseCatalogKey' →
// 'looseCatalogEpoch'.
function epochFieldFor(prefix) {
  return prefix.replace(/Key$/, 'Epoch')
}

// The catalog-key field convention has ONE owner (read + write) so a future variant can't drift
// across the many sites that touch it. A v2 (SCK-encrypted) key lives in the '<prefix>Enc'
// field with the epoch whose key decrypts it beside it, a v1/plaintext key in '<prefix>' alone;
// prefix is 'catalogKey' for share records/jobs, 'looseCatalogKey' for profile/handshake/member
// records.
export function catalogKeyField(keyHex, encrypted, prefix = 'catalogKey', epoch = 0) {
  return encrypted
    ? { [prefix + 'Enc']: keyHex, [epochFieldFor(prefix)]: epoch }
    : { [prefix]: keyHex }
}

// The epoch of an encrypted catalog record. A record that predates the field, or carries a
// malformed one, reads as epoch 0 — the only epoch a record without the field can be at.
export function readCatalogEpoch(rec) {
  const epoch = rec?.catalogKeyEnc ? rec.catalogEpoch : rec?.looseCatalogEpoch
  return isEpoch(epoch) ? epoch : 0
}

// Read the catalog key, whether it's encrypted and (if so) under which epoch from a
// share/member/job/pending record. The …Enc field wins; a plaintext key (written before catalog
// encryption, or by a peer that has not yet migrated) falls back and has no epoch. Recognises
// both the 'catalogKey' and 'looseCatalogKey' field pairs so one reader serves shares, members,
// and persisted rows.
export function readCatalogKey(rec) {
  const enc = rec?.catalogKeyEnc || rec?.looseCatalogKeyEnc || null
  if (enc) return { keyHex: enc, encrypted: true, epoch: readCatalogEpoch(rec) }
  return { keyHex: rec?.catalogKey || rec?.looseCatalogKey || null, encrypted: false, epoch: 0 }
}

// The Hyperbee block an entry's content was published at. Every write of an entry is its own
// block, and a publish — a re-add of identical content included — is its own publication. The one
// write that is not a publication is the mtime refresh, which names the block it carries forward
// in `contentSeq`. The field is the owner's own claim: one that cannot name an earlier block is
// ignored.
function publishedSeq(node) {
  const claimed = node.value.contentSeq
  return Number.isInteger(claimed) && claimed >= 0 && claimed < node.seq ? claimed : node.seq
}

// The value an mtime refresh writes over `node`: the same publication under a new mtime. Null when
// there is nothing to refresh — no entry, a tombstone, a hash still pending, or the mtime it has.
export function mtimeRefreshedValue(node, mtime) {
  const value = node?.value
  if (!value || value.deletedAt || !value.contentHash || value.mtime === mtime) return null
  return { ...value, mtime, contentSeq: publishedSeq(node) }
}

// Map a raw catalog node to the consumer-visible entry state — the one place that encodes
// tombstone vs. mid-rehash vs. absent. null = absent/unreadable (UNKNOWN, never "removed").
// `seq` is the block the entry's content was published at (publishedSeq): monotonic per key,
// bumped by every publish (so a remove+re-add lands a higher seq even for identical content),
// replicated identically across peers — the migration-free generation marker a receiver uses to
// spot a re-publish.
export function classifyEntryNode(node) {
  if (!node?.value) return null
  if (node.value.deletedAt) return { removed: true }
  return { removed: false, seq: publishedSeq(node), size: node.value.size, mtime: node.value.mtime, contentHash: node.value.contentHash ?? null }
}
