import test from 'brittle'
import { createAskBudget } from '../../src/shared/transfer/overlay/ask-budget.js'
import { createServePacer } from '../../src/shared/transfer/overlay/serve-pacer.js'

// A fake clock that runs every timer in order, letting promises settle between them.
function clock() {
  let t = 0
  let seq = 0
  const timers = new Set()
  const at = (fn, ms) => { const h = { fn, at: t + ms, seq: ++seq }; timers.add(h); return h }
  return {
    now: () => t,
    setTimer: at,
    clearTimer: (h) => timers.delete(h),
    async run(until, done = () => false) {
      for (;;) {
        await new Promise((r) => setImmediate(r))
        const [next] = [...timers].sort((a, b) => a.at - b.at || a.seq - b.seq)
        if (done() || !next || next.at > until) return
        timers.delete(next)
        t = Math.max(t, next.at)
        next.fn()
      }
    },
  }
}

// A holder behind a link: requests wait for its pacer, answers share one ordered, rate-limited pipe.
function holder(c, { rtt = 50, refillMs = 10, maxWaiting = 32, bytesPerMs = Infinity }) {
  const pacer = createServePacer({ burst: 32, refillMs, maxWaiting, ...c })
  const seen = { asked: 0, refused: 0, queuedMs: 0 }
  let pipeFree = 0
  const request = (size, answer) => c.setTimer(async () => {
    seen.asked++
    const verdict = await pacer.take('me')
    if (!verdict.ok) { seen.refused++; return }
    const from = Math.max(c.now(), pipeFree)
    seen.queuedMs = Math.max(seen.queuedMs, from - c.now())
    pipeFree = from + size / bytesPerMs
    c.setTimer(answer, pipeFree - c.now() + rtt / 2)
  }, rtt / 2)
  return { seen, request }
}

// One fetch as the fetch bracket runs it: ask, wait for the answer or the timeout, ask once more
// after a refused probe.
async function fetchOne(c, budget, link, { size, idle = 30_000, ...opts }) {
  const small = size <= 256 * 1024 && !opts.express
  let ask = await budget.acquire('owner', { size, small, ...opts })
  for (;;) {
    const limit = ask.timeout ?? idle
    const ok = await new Promise((resolve) => {
      const timer = c.setTimer(() => resolve(false), limit)
      link.request(size, () => { c.clearTimer(timer); resolve(true) })
    })
    if (ok) { ask.received(size); ask.settle({ asked: true }); return true }
    const probe = !!ask.timeout
    ask.settle({ asked: true, refused: true })
    if (!probe) return false
    ask = await ask.again()
  }
}

// `files` through `width` workers of one producer.
async function batch(c, budget, link, { files, size, width, ...opts }) {
  let next = 0
  let landed = 0
  await Promise.all(Array.from({ length: width }, async () => {
    while (next++ < files) if (await fetchOne(c, budget, link, { size, ...opts })) landed++
  }))
  return landed
}

async function finish(c, work, until = 3_600_000) {
  let result = null
  work.then((r) => { result = r })
  await c.run(until, () => result !== null)
  return result
}

for (const rtt of [2, 50, 150, 400]) {
  test(`a pacing holder never refuses two mirrors, a batch and clicks at once, ${rtt} ms away`, async (t) => {
    const c = clock()
    const budget = createAskBudget(c)
    const link = holder(c, { rtt })
    const work = Promise.all([
      batch(c, budget, link, { files: 400, size: 4096, width: 24, producer: 'mirror' }),
      batch(c, budget, link, { files: 400, size: 9000, width: 24, producer: 'mirror' }),
      batch(c, budget, link, { files: 30, size: 3 * 1024 * 1024, width: 6 }),
      batch(c, budget, link, { files: 60, size: 4096, width: 2, express: true }),
    ])
    t.alike(await finish(c, work), [400, 400, 30, 60], 'every file landed')
    t.is(link.seen.refused, 0, 'and none was refused')
    t.ok(budget.stats('owner').pacing, 'the holder was recognised as a pacing one')
  })
}

test('an old holder is found out by a few probes, and every file still lands', async (t) => {
  const c = clock()
  const budget = createAskBudget(c)
  const link = holder(c, { refillMs: 250, maxWaiting: 0 })
  t.is(await finish(c, batch(c, budget, link, { files: 500, size: 4096, width: 24 })), 500)
  t.absent(budget.stats('owner').pacing, 'it was never taken for a pacing holder')
  t.ok(link.seen.refused <= 24, `few asks were dropped: ${link.seen.refused}`)
})

for (const kBps of [500, 100, 50, 20]) {
  test(`small files never queue long behind each other at ${kBps} KB/s`, async (t) => {
    const c = clock()
    const budget = createAskBudget(c)
    const link = holder(c, { bytesPerMs: kBps * 1.024 })
    const work = batch(c, budget, link, { files: 60, size: 200 * 1024, width: 24, idle: Infinity })
    t.is(await finish(c, work), 60)
    t.ok(link.seen.queuedMs < 15_000, `half the 30 s a fetch waits, at most: ${Math.round(link.seen.queuedMs)} ms`)
  })
}

test('a link that slows down mid-way shrinks what small files may be owed', async (t) => {
  const c = clock()
  const budget = createAskBudget(c)
  const fast = holder(c, { bytesPerMs: 5000 })
  await finish(c, batch(c, budget, fast, { files: 100, size: 200 * 1024, width: 24 }))
  const slow = holder(c, { bytesPerMs: 100 })
  t.is(await finish(c, batch(c, budget, slow, { files: 40, size: 200 * 1024, width: 24 })), 40, 'nothing timed out')
})

test('the last asks are kept for a click', async (t) => {
  const c = clock()
  const budget = createAskBudget(c)
  const large = { size: 9e6 }
  for (let i = 0; i < 30; i++) await budget.acquire('owner', large)
  t.ok(budget.acquire('owner', large) instanceof Promise, 'automatic work waits')
  t.absent(budget.acquire('owner', { ...large, express: true }) instanceof Promise, 'a click does not')
  t.absent(budget.acquire('other', large) instanceof Promise, 'and another holder has its own budget')
  budget.close()
})

test('a drain releases its own producer only', async (t) => {
  const c = clock()
  const budget = createAskBudget(c)
  for (let i = 0; i < 30; i++) await budget.acquire('owner', {})
  let other = false
  const mine = budget.acquire('owner', { producer: 'mirror' })
  budget.acquire('owner', { producer: 'batch' }).then(() => { other = true })
  budget.drain('mirror')
  t.is(await mine, null)
  await new Promise((r) => setImmediate(r))
  t.absent(other)
  t.is(budget.stats('owner').waiting, 1)
  budget.close()
})

test('an ask that never reached the holder gives its place back at once', async (t) => {
  const c = clock()
  const budget = createAskBudget(c)
  const asks = []
  for (let i = 0; i < 30; i++) asks.push(await budget.acquire('owner', {}))
  const parked = budget.acquire('owner', {})
  asks[0].settle({ asked: false })
  t.ok(await parked)
  asks[1].settle({ asked: true })
  t.ok(budget.acquire('owner', {}) instanceof Promise, 'an abandoned one lingers with the holder')
  budget.close()
})
