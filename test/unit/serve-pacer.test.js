import test from 'brittle'
import { createServePacer } from '../../src/shared/transfer/overlay/serve-pacer.js'

// A fake clock whose timers fire when it is advanced past them.
function clock() {
  let t = 0
  const timers = new Set()
  return {
    now: () => t,
    setTimer: (fn, ms) => { const h = { fn, at: t + ms }; timers.add(h); return h },
    clearTimer: (h) => timers.delete(h),
    advance(ms) {
      t += ms
      for (const h of [...timers]) if (h.at <= t) { timers.delete(h); h.fn() }
    },
    pending: () => timers.size,
  }
}

const settled = async (p) => Promise.race([Promise.resolve(p).then((r) => r.ok), new Promise((r) => setImmediate(() => r('waiting')))])

test('requests inside the burst are admitted at once', (t) => {
  const c = clock()
  const pacer = createServePacer({ burst: 3, refillMs: 10, ...c })
  for (let i = 0; i < 3; i++) t.alike(pacer.take('m'), { ok: true })
})

// REGRESSION (FIX-793: a request past the burst was refused, and a refusal is a silent drop the
// requester waits out for a full stall timeout, so a batch of small files landed one burst per
// timeout.)
test('a request past the burst waits its turn instead of being refused', async (t) => {
  const c = clock()
  const pacer = createServePacer({ burst: 2, refillMs: 10, ...c })
  pacer.take('m'); pacer.take('m')
  const third = pacer.take('m')
  const fourth = pacer.take('m')
  t.is(await settled(third), 'waiting')
  c.advance(10)
  t.is(await settled(third), true, 'admitted one refill later')
  t.is(await settled(fourth), 'waiting', 'the one behind it waits its own turn')
  c.advance(10)
  t.is(await settled(fourth), true)
})

test('a request past the waiting room is refused, and the refusal costs no turn', async (t) => {
  const c = clock()
  const pacer = createServePacer({ burst: 2, refillMs: 10, maxWaiting: 1, ...c })
  pacer.take('m'); pacer.take('m')
  const waiting = pacer.take('m')
  t.alike(pacer.take('m'), { ok: false }, 'the flood is refused at once')
  t.alike(pacer.take('m'), { ok: false })
  c.advance(10)
  t.is(await settled(waiting), true, 'the refused ones did not push the waiting one back')
})

test('one requester waiting does not hold up another', (t) => {
  const c = clock()
  const pacer = createServePacer({ burst: 1, refillMs: 10, ...c })
  pacer.take('m'); pacer.take('m')
  t.alike(pacer.take('other'), { ok: true })
})

test('the budget refills with time', (t) => {
  const c = clock()
  const pacer = createServePacer({ burst: 2, refillMs: 10, ...c })
  pacer.take('m'); pacer.take('m')
  c.advance(20)
  t.alike(pacer.take('m'), { ok: true })
  t.alike(pacer.take('m'), { ok: true })
})

test('a zero burst switches the budget off', (t) => {
  const pacer = createServePacer({ burst: 0, refillMs: 10, ...clock() })
  for (let i = 0; i < 1000; i++) t.alike(pacer.take('m'), { ok: true })
})

test('teardown refuses every waiting request and leaves no timer', async (t) => {
  const c = clock()
  const pacer = createServePacer({ burst: 1, refillMs: 10, ...c })
  pacer.take('m')
  const waiting = pacer.take('m')
  pacer.destroy()
  t.is(await settled(waiting), false)
  t.is(c.pending(), 0)
  t.alike(pacer.take('m'), { ok: false })
})
