// The names a mirror's running fetches will write, per mount. The disk cannot answer for a file
// that has not landed, so a walk that decides the next file while others are in flight asks here
// too: it waits for a fetch whose result its decision depends on, and never picks a name one holds.
// Together with a walk that decides one entry at a time, that makes every decision see the disk a
// one-file-at-a-time mirror would have seen.
//
// Names are compared as the least discerning disk would: case, accent encoding and the trailing
// dots and spaces Windows drops do not tell two names apart, nor does a partial's suffix. Folding too
// much costs a wait; folding too little could put two files under one name.
import { PARTIAL_SUFFIX } from '../contract/paths.js'

const foldSegment = (name) => {
  const folded = name.normalize('NFKC').toUpperCase().toLowerCase().normalize('NFKC')
  return folded.replace(/[. ]+$/, '') || folded
}

const segmentsOf = (rel) => {
  const spelled = (rel.endsWith(PARTIAL_SUFFIX) ? rel.slice(0, -PARTIAL_SUFFIX.length) : rel).split('/')
  return spelled.map((name) => ({ name, folded: foldSegment(name) }))
}

// The two cannot both exist as files: one name, or one is a folder on the other's path.
function sameSpot(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i].folded !== b[i].folded) return false
  return true
}

// Which of the two lands first shows on disk: the same spot, or a folder they share but spell
// differently, which takes the first one's spelling.
function orderMatters(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i].folded !== b[i].folded) return false
    if (a[i].name !== b[i].name) return true
  }
  return true
}

export function createNameReservations() {
  // mirrorKey → Set<{ segments, released: Promise<void>, release: () => void }>
  const mounts = new Map()

  function reserve(key, rel) {
    const held = mounts.get(key) ?? new Set()
    mounts.set(key, held)
    let resolve
    const released = new Promise((r) => { resolve = r })
    let segments = null
    const entry = {
      // Worked out when another name is first compared: most walks find every file already there.
      get segments() { return (segments ??= segmentsOf(rel)) },
      released,
      release: () => {
        held.delete(entry)
        if (held.size === 0 && mounts.get(key) === held) mounts.delete(key)
        resolve()
      },
    }
    held.add(entry)
    return entry.release
  }

  const find = (key, rel, clashes) => {
    const held = mounts.get(key)
    if (!held?.size) return null
    const segments = segmentsOf(rel)
    for (const entry of held) if (clashes(entry.segments, segments)) return entry
    return null
  }

  return {
    /** @returns {() => void} the release */
    reserve,
    taken: (key, rel) => find(key, rel, sameSpot) !== null,
    // The fetch a decision about `rel` has to wait for, as a promise of its end, or null.
    /** @returns {Promise<void> | null} */
    blocking: (key, rel) => find(key, rel, orderMatters)?.released ?? null,
    // A mount whose fetches were abandoned: whoever waits for one goes on.
    drop(key) {
      for (const entry of [...mounts.get(key) ?? []]) entry.release()
    },
  }
}
