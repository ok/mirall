// The one publishing-progress reporter both publish sides use. Our own row is 'publishing' (we are
// adding this file); the peers we broadcast to see 'preparing' (they are waiting on our hash). Same
// ticker, one phase per side. The terminal frames go out only for a bar this reporter raised: a
// peer's decoration map is cleared only by `done`.
//
// A file's first chunk raises its bar at once, for a handful of files: LEAD_BURST of them, and one
// more per tick after that. A file advertised beyond that raises a bar only if it is still hashing a
// tick later, so a file published at once sends nothing. That bounds the frames a folder scan puts
// on the wire: a peer meters every frame it receives and cuts off a sender that outruns its budget,
// and two frames for every small file of a large folder did exactly that. The bound has to stay
// well under a peer's refill (peerFrameRefillMs), which presence and the rest share. Imports
// nothing that only loads under Bare.
import { makeProgressTicker } from '../progress-ticker.js'

const TICK_MS = 250
const LEAD_BURST = 8

let emit = null
let broadcast = null
let leads = { used: 0, at: 0 }   // immediate bars taken, decaying by one per tick

export function initPublishProgress(d) { emit = d.emit; broadcast = d.broadcast; leads = { used: 0, at: 0 } }
export function resetPublishProgress() { emit = null; broadcast = null; leads = { used: 0, at: 0 } }

function takeLead(t) {
  leads.used = Math.max(0, leads.used - (t - leads.at) / TICK_MS)
  leads.at = t
  if (leads.used + 1 > LEAD_BURST) return false
  leads.used += 1
  return true
}

export function makePublishProgress({ spaceId, shareId, relPath, decoKey }, { now = Date.now } = {}) {
  let ticker = null
  let raised = false
  const deco = (patch) => emit?.('event:decoration', { channel: 'transfer', spaceId, key: decoKey, ...patch })
  return {
    onAdvertised(size) {
      const leading = takeLead(now())
      ticker = makeProgressTicker(size, ({ bytes, total, speed, eta }) => {
        raised = true
        deco({ phase: 'publishing', bytes, total, speed, eta })
        broadcast?.(spaceId, { shareId, relPath, bytes, total, eta })
      }, { intervalMs: TICK_MS, now, leading })
    },
    onProgress(len) { ticker?.push(len) },
    done() {
      if (!raised) return
      deco({ done: true })
      broadcast?.(spaceId, { shareId, relPath, done: true })
    },
  }
}
