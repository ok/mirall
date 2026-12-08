// The two orders a folder's names are held in. Shared, because the window reads a selection's
// runs in the same order the worker lists and resolves them in.

// The catalog compares keys as UTF-8 bytes, which is code-point order. A plain string comparison is
// UTF-16 order and differs for names beyond the basic plane.
/** @param {string} a @param {string} b @returns {number} */
export function compareCatalogOrder(a, b) {
  const ai = a[Symbol.iterator]()
  const bi = b[Symbol.iterator]()
  for (;;) {
    const x = ai.next()
    const y = bi.next()
    if (x.done || y.done) return x.done ? (y.done ? 0 : -1) : 1
    const d = /** @type {number} */ (x.value.codePointAt(0)) - /** @type {number} */ (y.value.codePointAt(0))
    if (d !== 0) return d
  }
}

// The order a listing shows names in: letters without regard to case or accent, and a run of digits
// as the number it spells, so "Track 2" comes before "Track 10". Names that order alike fall back to
// the catalog's order, which makes the order total: the same names always sort the same way.
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/** @param {string} a @param {string} b @returns {number} */
export const compareListingOrder = (a, b) => collator.compare(a, b) || compareCatalogOrder(a, b)
