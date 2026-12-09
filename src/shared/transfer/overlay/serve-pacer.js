// The serve gate's per-requester budget, as a pacer: a request past the burst waits for its turn
// instead of being refused. A refusal is a silent drop (overlay-authorize.js), and a requester
// cannot tell a drop from a holder that is slow, so each dropped request cost it a full stall
// timeout: a member downloading a folder of small files landed one burst per timeout.
//
// The bucket keeps the debt (requests admitted, decaying by one per refillMs). A request inside
// `burst` is admitted at once; one inside `burst + maxWaiting` is admitted when the debt ahead of
// it has decayed; one beyond that is refused, which is the bound a flood meets. The longest wait,
// maxWaiting x refillMs, must stay far below the requester's stall timeout (30 s). burst 0 switches
// the budget off. Pure: clock and timers are injected.

export function createServePacer({ burst, refillMs, maxWaiting = burst, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const buckets = new Map()   // requester → { used, last }
  const waiters = new Set()   // { timer, resolve } of every request waiting its turn
  let destroyed = false

  function wait(ms) {
    return new Promise((resolve) => {
      const waiter = { timer: null, resolve }
      waiter.timer = setTimer(() => { waiters.delete(waiter); resolve({ ok: !destroyed }) }, ms)
      waiters.add(waiter)
    })
  }

  return {
    // { ok } at once, or a promise of it for a request that waits.
    take(key) {
      if (destroyed) return { ok: false }
      if (!burst) return { ok: true }
      const t = now()
      let b = buckets.get(key)
      if (!b) buckets.set(key, b = { used: 0, last: t })
      b.used = Math.max(0, b.used - (t - b.last) / refillMs)
      b.last = t
      if (b.used + 1 > burst + maxWaiting) return { ok: false }
      b.used += 1
      return b.used <= burst ? { ok: true } : wait((b.used - burst) * refillMs)
    },
    // Teardown: nothing is served any more, so every waiting request is refused now.
    destroy() {
      destroyed = true
      for (const waiter of waiters) { clearTimer(waiter.timer); waiter.resolve({ ok: false }) }
      waiters.clear()
      buckets.clear()
    },
  }
}
