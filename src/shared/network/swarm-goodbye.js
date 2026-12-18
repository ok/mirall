// @ts-check
// The swarms' leave-taking with the network at shutdown: telling the DHT nodes that hold a topic's
// announcement that this peer is gone. It is a courtesy with a round trip behind it, about half a
// second a topic on the public DHT, and an announcement nobody withdrew lapses by itself. The peers
// already connected are told separately, and first (the departure broadcast).
//
// So every leave runs at once, whichever swarm it belongs to, and the wait for them is bounded and
// taken once: left to run one by one, a few spaces spend the whole shutdown budget, and every
// subsystem after the swarms is never closed.

// A little over what the leaves of both swarms took on the public DHT.
export const GOODBYE_MS = 1000

/**
 * The leave-taking of the control swarm, to which a swarm sharing its DHT node adds its own.
 * @param {{ clear: () => unknown } | null} [swarm]
 * @param {{ withinMs?: number }} [opts]
 */
export function createGoodbye(swarm = null, { withinMs = GOODBYE_MS } = {}) {
  /** @type {Set<() => unknown>} */
  const leaves = new Set()
  if (swarm) leaves.add(() => swarm.clear())
  /** @type {Promise<unknown> | null} */
  let begun = null

  // Starts every leave registered so far, once. A leave that throws or rejects is its own loss.
  function begin() {
    begun ??= Promise.allSettled([...leaves].map((leave) => Promise.resolve().then(leave)))
    return begun
  }

  return {
    /** @param {() => unknown} leave */
    add(leave) { leaves.add(leave) },
    begin,
    // True once every leave has finished; false when the bound passed first, counted from here.
    async finish() {
      let timer = null
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve(false), withinMs) })
      try {
        return await Promise.race([begin().then(() => true), late])
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

// The running swarms' leave-taking: opened with the control swarm, added to by a swarm sharing its
// DHT node, begun by the root as the stop begins, and gone again once the control swarm is destroyed.
/** @type {ReturnType<typeof createGoodbye> | null} */
let current = null

/** @param {{ clear: () => unknown }} swarm the control swarm */
export function openGoodbye(swarm) { current = createGoodbye(swarm) }

/** @param {() => unknown} leave */
export function addGoodbye(leave) { current?.add(leave) }

// Starts every leave without waiting, so they run beside the closes that need no network.
export function beginGoodbye() { current?.begin() }

// Waits for the leave-taking, then destroys the swarm and the DHT node under it. Leaves still out
// are abandoned: the node goes first, which ends the requests they wait on, and `force` skips
// hyperswarm's own unbounded wait for them.
/**
 * @param {{ destroy: (opts: { force: boolean }) => Promise<unknown>, dht: { destroy: (opts: { force: boolean }) => Promise<unknown> } }} swarm
 * @param {{ info: (line: string) => void }} log
 * @param {{ finish: () => Promise<boolean> } | null} [goodbye]
 */
export async function destroyAfterGoodbye(swarm, log, goodbye = current) {
  current = null
  const said = goodbye ? await goodbye.finish() : true
  if (!said) {
    log.info('the network did not confirm the leave in time; the announcements lapse on their own')
    try { await swarm.dht.destroy({ force: true }) } catch {}
  }
  try { await swarm.destroy({ force: !said }) } catch {}
}
