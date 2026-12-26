// How many files one mirror pass fetches at once. It asks for a single file until one lands, so an
// owner who is not there costs a pass one ask, then widens by one with every file that lands and
// halves with every one that does not. `width()` is the most the holder is worth asking for. A large
// file is bound by the link rather than by round trips, so a pass fetches one of them at a time,
// beside the small ones. Pure.
export function createFetchWindow({ width }) {
  const running = new Set()
  let large = 0
  let landed = false
  let ramp = 1

  function hasRoom(small) {
    if (!landed) return running.size === 0
    return small ? running.size - large < Math.min(ramp, width()) : large === 0
  }

  async function track(small, fetch) {
    if (!small) large++
    const ok = await fetch().catch(() => false)
    if (!small) large--
    if (ok) landed = true
    ramp = ok ? ramp + 1 : Math.max(1, ramp >> 1)
  }

  return {
    // Resolves true once a fetch may start, or false as soon as `halted()` says none should.
    async room(small, halted) {
      while (!halted() && !hasRoom(small)) await Promise.race(running)
      return !halted()
    },
    // `fetch` resolves whether the file landed.
    /** @param {boolean} small @param {() => Promise<boolean>} fetch */
    start(small, fetch) {
      const run = track(small, fetch).finally(() => running.delete(run))
      running.add(run)
    },
    async idle() { while (running.size > 0) await Promise.all(running) },
  }
}
