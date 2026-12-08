// Which spaces a catalog core belongs to, by discovery key: the question replication asks about a
// core, answered without a read. A catalog is one core per (member, space), so a core normally
// names one space. A member's catalog key is self-asserted, so two spaces can name the same core;
// every claim is kept and the reader decides what several of them mean.
//
// Filled from two sides, which together cover every catalog core the store can hold: the catalogs
// on disk when the worker starts (CatalogSpaces in storage/space-catalog-cores.js), and each one
// resolved or opened afterwards (own-catalog.js, peer-catalog.js). A core this index does not know
// is not a catalog of a current space. Pure: no store, no bee, no space record.
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { isValidCatalogKey } from './catalog-keys.js'

const HEX64 = /^[0-9a-f]{64}$/

// discovery key hex → ids of the spaces that name the core as one of their catalogs
const spacesByCore = new Map()

/** @param {string} spaceId @param {string} discoveryKeyHex */
export function noteCatalogCore(spaceId, discoveryKeyHex) {
  if (!spaceId || !HEX64.test(discoveryKeyHex)) return
  const spaces = spacesByCore.get(discoveryKeyHex)
  if (spaces) spaces.add(spaceId)
  else spacesByCore.set(discoveryKeyHex, new Set([spaceId]))
}

// A key that is not a core key names no core: it is skipped, as the catalog reads skip it.
/** @param {string} spaceId @param {string | null} catalogKeyHex */
export function noteCatalogKey(spaceId, catalogKeyHex) {
  if (!isValidCatalogKey(catalogKeyHex)) return
  noteCatalogCore(spaceId, b4a.toString(crypto.discoveryKey(b4a.from(catalogKeyHex, 'hex')), 'hex'))
}

// Empty for a core no space names as a catalog: a profile, a local bee, a stranger's core.
/** @param {string} discoveryKeyHex @returns {string[]} */
export function spacesOfCore(discoveryKeyHex) {
  const spaces = spacesByCore.get(discoveryKeyHex)
  return spaces ? [...spaces] : []
}

// A space this device left names no core any more. A core only that space named becomes unknown.
/** @param {string} spaceId */
export function forgetSpaceCatalogs(spaceId) {
  for (const [discoveryKeyHex, spaces] of spacesByCore) {
    if (spaces.delete(spaceId) && spaces.size === 0) spacesByCore.delete(discoveryKeyHex)
  }
}

export function resetCatalogSpaces() {
  spacesByCore.clear()
}
