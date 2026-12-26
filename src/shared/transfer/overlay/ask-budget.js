// How fast this device asks one holder for files, across every producer: mirrors, batch downloads
// and clicks. A holder's serve gate refuses in silence, and a refused ask costs its fetch a whole
// stall timeout, so the budget keeps every ask inside what the holder will answer:
//  - A pacing holder (serve-pacer.js) queues asks past its burst and refuses past a waiting room of
//    the same size, so at most OUTSTANDING_MAX asks are unanswered at once.
//  - An older holder has the same burst, answers LEGACY_REFILL_MS apart after it, and drops the rest.
//    Nothing on the wire tells the two apart, so a holder is taken for an old one until it answers
//    an ask an old one must have dropped. A few asks past the old budget (probes, on a short
//    timeout) find out; when they go unanswered, small files are asked at the old rate for a while.
// `window` is how many small files are worth having in flight: it grows while answers come back
// promptly and shrinks when they queue, so a full link or a busy holder keeps room for a click.
// A holder sends one device's files in the order they were asked for, and a fetch gives up after a
// time without a byte, so what small files are owed is also bounded, by what the holder has been
// delivering: with QUEUE_MS of others ahead, the next one waits.
// Only small files wait for the pace and the window. Pure: clock and timers are injected.

const HOLDER_BURST = 32
const OUTSTANDING_MAX = 32
// Kept free for a click when automatic work fills the budget.
const EXPRESS_RESERVE = 2
const LEGACY_REFILL_MS = 250
// Below the burst, so a bunched-up arrival at an old holder still fits.
const LEGACY_SAFE = 28
const PROBE_MAX = 8
const PROBE_TIMEOUT_MS = 3000
const REFUSED_MEMORY_MS = 30_000
const REFUSED_MEMORY_MAX_MS = 600_000
// An abandoned ask may still sit in the holder's waiting room, which empties well within this.
const LINGER_MS = 1000
const WINDOW_START = 6
const WINDOW_MIN = 2
const WINDOW_MAX = 24
const REFUSED_WIDTH = 4
// An answer later than this many times the quickest recent one, plus the slack, has been queueing.
const QUEUEING_FACTOR = 1.5
const QUEUE_SLACK_MS = 40
const QUICKEST_SPAN_MS = 10_000
const QUEUE_MS = 3000
// Before a holder has delivered anything to go by.
const OWED_START_BYTES = 256 * 1024
const OWED_MAX_BYTES = 4 * 1024 * 1024
// What a large file counts for, since it requests a few chunks at a time.
const LARGE_OWES_BYTES = 640 * 1024

// `timeout` is set on a probe only. `again` asks for the same file once more, at the holder's pace.
/** @typedef {{ timeout: number | undefined, received: (bytes: number) => void, settle: (end: { asked: boolean, refused?: boolean }) => void, again: () => Ask | Promise<Ask | null> }} Ask */

function createHolder(t) {
  return {
    used: 0, usedAt: t, seq: 0, uncertainSeq: 0,
    unanswered: new Set(), smallInFlight: 0, waiters: [], timer: null,
    pacing: false, refusals: 0, refusedUntil: 0,
    owed: 0, delivered: 0, rate: 0,
    window: WINDOW_START, latency: 0, quickest: { from: t, now: Infinity, before: Infinity },
  }
}

// The debt an old holder would keep for us: asks it admitted, one forgotten per refill.
function decay(h, t) {
  h.used = Math.max(0, h.used - (t - h.usedAt) / LEGACY_REFILL_MS)
  h.usedAt = t
}

const refusing = (h, t) => !h.pacing && t < h.refusedUntil

function paceLimit(h, t) {
  if (h.pacing) return Infinity
  if (refusing(h, t)) return LEGACY_SAFE
  // Enough past the burst that the debt is still over it when the answer is back.
  return HOLDER_BURST + Math.min(PROBE_MAX, 2 + Math.ceil(h.latency / LEGACY_REFILL_MS))
}

function refresh(h, t) {
  decay(h, t)
  for (const ask of h.unanswered) if (ask.lingersUntil <= t) h.unanswered.delete(ask)
}

function hasRoom(h, w, t) {
  if (h.unanswered.size >= OUTSTANDING_MAX - (w.express ? 0 : EXPRESS_RESERVE)) return false
  if (!w.small) return true
  if (h.smallInFlight > 0 && h.owed >= owedLimit(h)) return false
  return h.smallInFlight < h.window && h.used + 1 <= paceLimit(h, t)
}

const owedLimit = (h) => (h.rate > 0 ? Math.min(OWED_MAX_BYTES, h.rate * QUEUE_MS) : OWED_START_BYTES)

// Bytes per ms the holder delivered, to every fetch together, while this one was under way.
function noteRate(h, ask, t) {
  const sample = (h.delivered - ask.deliveredBefore) / Math.max(1, t - ask.sentAt)
  if (sample > 0) h.rate = h.rate > 0 ? (h.rate + sample) / 2 : sample
}

// The quickest answer of the last one to two spans: a route that got longer is relearned.
function noteLatency(h, ms, t) {
  const q = h.quickest
  if (t - q.from >= QUICKEST_SPAN_MS) h.quickest = { from: t, now: ms, before: q.now }
  else q.now = Math.min(q.now, ms)
  h.latency = ms
  return ms > QUEUEING_FACTOR * Math.min(h.quickest.now, h.quickest.before) + QUEUE_SLACK_MS
}

function moveWindow(h, queueing) {
  if (queueing) h.window = Math.max(WINDOW_MIN, h.window - 1)
  else if (h.smallInFlight * 2 >= h.window) h.window = Math.min(WINDOW_MAX, h.window + 1)
}

// An answer proves the holder paces when an old one, at the least debt it can have had on seeing
// this ask, had no room for it. The least: every ask before it arrived the moment it was sent,
// those still unanswered were dropped, and this one arrived only now.
function provesPacing(h, ask, t) {
  if (ask.seq <= h.uncertainSeq) return false
  let maybeDropped = 0
  for (const other of h.unanswered) if (other.seq < ask.seq) maybeDropped++
  return ask.usedAfter - (t - ask.sentAt) / LEGACY_REFILL_MS - maybeDropped > HOLDER_BURST
}

function noteRefusal(h, t) {
  if (h.pacing) { h.pacing = false; return }
  if (refusing(h, t)) return
  h.refusedUntil = t + Math.min(REFUSED_MEMORY_MAX_MS, REFUSED_MEMORY_MS * 2 ** h.refusals)
  h.refusals++
}

export function createAskBudget({ now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const holders = new Map()

  const holderOf = (id) => {
    if (!holders.has(id)) holders.set(id, createHolder(now()))
    return holders.get(id)
  }

  function admit(h, w, t) {
    const { small } = w
    h.used = Math.min(HOLDER_BURST + PROBE_MAX, h.used + 1)
    if (small) h.smallInFlight++
    h.owed += w.owes
    const probe = small && !h.pacing && h.used > LEGACY_SAFE
    const record = { seq: ++h.seq, sentAt: t, usedAfter: h.used, lingersUntil: Infinity, deliveredBefore: h.delivered }
    h.unanswered.add(record)
    let settled = false
    let seen = null

    /** @type {Ask} */
    const ask = {
      timeout: probe ? Math.max(PROBE_TIMEOUT_MS, 6 * h.latency) : undefined,
      // `bytes` is the fetch's running total, which starts at whatever a resumed file already had.
      received(bytes) {
        if (settled) return
        if (seen !== null || small) h.delivered += Math.max(0, bytes - (seen ?? 0))
        seen = Math.max(bytes, seen ?? 0)
        const at = now()
        if (!h.unanswered.delete(record)) return
        const queueing = noteLatency(h, at - record.sentAt, at)
        if (small) moveWindow(h, queueing)
        if (!h.pacing && provesPacing(h, record, at)) { h.pacing = true; h.refusals = 0 }
        pump(h)
      },
      // `asked` is false for a fetch that never reached the holder; `refused` marks one that waited
      // out its timeout without an answer.
      settle({ asked, refused = false }) {
        if (settled) return
        settled = true
        const at = now()
        if (small) h.smallInFlight--
        h.owed -= w.owes
        if (small) noteRate(h, record, at)
        if (h.unanswered.has(record)) {
          decay(h, at)
          h.used = Math.max(0, h.used - 1)
          h.uncertainSeq = h.seq
          if (asked) record.lingersUntil = at + LINGER_MS
          else h.unanswered.delete(record)
          if (asked) h.window = Math.max(WINDOW_MIN, h.window >> 1)
          if (refused) noteRefusal(h, at)
        }
        pump(h)
      },
      again: () => acquire(h, w),
    }
    return ask
  }

  // When a parked ask could be admitted with nothing settling in between.
  function nextRoomIn(h, t) {
    let ms = Infinity
    for (const ask of h.unanswered) ms = Math.min(ms, ask.lingersUntil - t)
    const over = h.used + 1 - paceLimit(h, t)
    if (over > 0) ms = Math.min(ms, over * LEGACY_REFILL_MS)
    if (refusing(h, t)) ms = Math.min(ms, h.refusedUntil - t)
    return ms
  }

  function pump(h) {
    const t = now()
    refresh(h, t)
    for (let i = 0; i < h.waiters.length; i++) {
      if (!hasRoom(h, h.waiters[i], t)) continue
      const [w] = h.waiters.splice(i--, 1)
      w.resolve(admit(h, w, t))
    }
    if (h.timer !== null) clearTimer(h.timer)
    h.timer = null
    const ms = h.waiters.length > 0 ? nextRoomIn(h, t) : Infinity
    if (ms < Infinity) h.timer = setTimer(() => { h.timer = null; pump(h) }, Math.max(1, Math.ceil(ms)))
  }

  /** @returns {Ask | Promise<Ask | null>} */
  function acquire(h, { small, owes, express, producer, onQueued }) {
    const t = now()
    refresh(h, t)
    const w = { small, owes, express, producer, onQueued, resolve: null }
    if (hasRoom(h, w, t)) return admit(h, w, t)
    return new Promise((resolve) => {
      w.resolve = resolve
      h.waiters.push(w)
      onQueued?.()
      pump(h)
    })
  }

  return {
    // The ask at once when the holder has room, else a promise of it, which resolves null when drained.
    acquire: (id, { size = Infinity, small = false, express = false, producer = null, onQueued = null } = {}) =>
      acquire(holderOf(id), { small, owes: Math.min(size, LARGE_OWES_BYTES), express, producer, onQueued }),
    // How many small files are worth having in flight with this holder.
    width(id) {
      const h = holders.get(id)
      if (!h) return WINDOW_START
      return refusing(h, now()) ? REFUSED_WIDTH : h.window
    },
    stats(id) {
      const h = holders.get(id)
      return h ? { unanswered: h.unanswered.size, waiting: h.waiters.length, window: h.window, pacing: h.pacing, refusing: refusing(h, now()) } : null
    },
    // No argument releases every waiter; a producer releases only its own.
    drain(producer) {
      for (const h of holders.values()) {
        const drained = h.waiters.filter((w) => producer == null || w.producer === producer)
        h.waiters = h.waiters.filter((w) => !drained.includes(w))
        for (const w of drained) w.resolve(null)
      }
    },
    close() {
      this.drain()
      for (const h of holders.values()) if (h.timer !== null) clearTimer(h.timer)
      holders.clear()
    },
  }
}
