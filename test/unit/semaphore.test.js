import test from 'brittle'
import { createSemaphore } from '../../src/shared/core/concurrency.js'

const tick = () => new Promise((r) => setTimeout(r, 0))

// REGRESSION (FIX-DL-ADMIT: runReconcile started every pending row at once — 200 rows meant 200
// chunk schedulers, watchdog timers, fds and progress tickers alive together.)
test('REGRESSION (FIX-DL-ADMIT): concurrency never exceeds the limit', async (t) => {
  const sem = createSemaphore({ limit: 3, expressLanes: 0 })
  let live = 0
  let peak = 0
  const releases = []

  const jobs = Array.from({ length: 20 }, async () => {
    const release = await sem.acquire()
    live += 1
    peak = Math.max(peak, live)
    releases.push(() => { live -= 1; release() })
  })

  // Drain in waves so every job gets its turn.
  for (let i = 0; i < 20; i++) {
    await tick()
    releases.shift()?.()
  }
  await Promise.all(jobs)
  t.is(peak, 3, 'never more than three at once')
})

test('the express lane may exceed the limit by exactly expressLanes', async (t) => {
  const sem = createSemaphore({ limit: 2, expressLanes: 1 })
  await sem.acquire()
  await sem.acquire()
  t.is(sem.stats().held, 2, 'both bulk slots taken')

  let expressAdmitted = false
  sem.acquire({ express: true }).then(() => { expressAdmitted = true })
  await tick()
  t.ok(expressAdmitted, 'the express job started anyway')

  let secondExpress = false
  sem.acquire({ express: true }).then(() => { secondExpress = true })
  await tick()
  t.absent(secondExpress, 'but only one express lane exists')
})

test('bulk waiters are admitted in acquire order', async (t) => {
  const sem = createSemaphore({ limit: 1, expressLanes: 0 })
  const first = await sem.acquire()
  const order = []
  const waits = [1, 2, 3].map((n) => sem.acquire().then((rel) => { order.push(n); return rel }))

  first()
  const r1 = await waits[0]
  r1()
  const r2 = await waits[1]
  r2()
  await waits[2]
  t.alike(order, [1, 2, 3], 'FIFO')
})

test('an express acquire jumps a queue of bulk waiters', async (t) => {
  const sem = createSemaphore({ limit: 1, expressLanes: 1 })
  const held = await sem.acquire()
  const order = []
  sem.acquire().then(() => order.push('bulk'))
  sem.acquire({ express: true }).then(() => order.push('express'))
  await tick()
  t.alike(order, ['express'], 'express started while the bulk slot was still held')
  held()
  await tick()
  t.alike(order, ['express', 'bulk'], 'bulk followed when the slot freed')
})

test('a limit of zero admits everything (the rollback path)', async (t) => {
  const sem = createSemaphore({ limit: 0 })
  for (let i = 0; i < 50; i++) await sem.acquire()
  t.is(sem.stats().queued, 0, 'nothing ever queued')
  t.is(sem.stats().held, 50)
})

test('the limit is re-read per acquire', async (t) => {
  let cap = 1
  const sem = createSemaphore({ limit: () => cap, expressLanes: 0 })
  await sem.acquire()
  let second = false
  sem.acquire().then(() => { second = true })
  await tick()
  t.absent(second, 'blocked at cap 1')
  cap = 5
  // The pump only runs on release, so a raised cap takes effect on the next admission event.
  const third = await sem.acquire()
  t.ok(third, 'the raised cap admits a fresh acquire immediately')
})

test('drain resolves every queued waiter and their releases are inert', async (t) => {
  const sem = createSemaphore({ limit: 1, expressLanes: 0 })
  await sem.acquire()
  const parked = [sem.acquire(), sem.acquire()]
  t.is(sem.stats().queued, 2)
  sem.drain()
  const releases = await Promise.all(parked)
  t.is(sem.stats().queued, 0, 'nothing left parked')
  for (const rel of releases) rel()
  t.is(sem.stats().held, 1, 'the drained releases did not decrement the real holder')
})

// One gate is now shared by subsystems that close at different times (the mirror closes before the
// overlay backend), so a close must be able to release its OWN parked callers without releasing
// work the later subsystem is still guarding.
test('drain(owner) releases only that owner and leaves the rest queued in order', async (t) => {
  const sem = createSemaphore({ limit: 1, expressLanes: 0 })
  await sem.acquire()
  const mine = sem.acquire({ owner: 'mirror' })
  const theirs = [sem.acquire({ owner: 'folder' }), sem.acquire({ owner: 'folder' })]
  t.is(sem.stats().queued, 3)

  sem.drain('mirror')
  const release = await mine
  t.is(sem.stats().queued, 2, 'only the mirror waiter was released')
  release()
  t.is(sem.stats().held, 1, 'and its release is inert')

  let order = []
  theirs[0].then(() => order.push(0))
  theirs[1].then(() => order.push(1))
  sem.drain()
  await Promise.all(theirs)
  t.alike(order, [0, 1], 'the survivors kept their acquire order across the scoped drain')
})

test('an untagged drain still releases an owner-tagged waiter', async (t) => {
  const sem = createSemaphore({ limit: 1, expressLanes: 0 })
  await sem.acquire()
  const parked = sem.acquire({ owner: 'mirror' })
  sem.drain()
  await parked
  t.is(sem.stats().queued, 0, 'no argument means everyone, tagged or not')
})

// Two engines each carried one express lane, so the shared gate has to carry two or a click on a
// loose file would queue behind a click on a folder file.
test('expressLanes: 2 admits two express acquires over a saturated limit', async (t) => {
  const sem = createSemaphore({ limit: 1, expressLanes: 2 })
  await sem.acquire()
  t.is(sem.stats().held, 1, 'the single bulk slot is taken')

  const admitted = []
  sem.acquire({ express: true }).then(() => admitted.push('a'))
  sem.acquire({ express: true }).then(() => admitted.push('b'))
  await tick()
  t.is(admitted.length, 2, 'both express lanes are available')

  let third = false
  sem.acquire({ express: true }).then(() => { third = true })
  await tick()
  t.absent(third, 'and the third express caller waits')
})

test('releasing twice does not double-decrement', async (t) => {
  const sem = createSemaphore({ limit: 2, expressLanes: 0 })
  const a = await sem.acquire()
  await sem.acquire()
  t.is(sem.stats().held, 2)
  a()
  a()
  a()
  t.is(sem.stats().held, 1, 'only the first release counted')
})

test('onQueued fires only for a waiter that was parked', async (t) => {
  const sem = createSemaphore({ limit: 1, expressLanes: 0 })
  let queued = 0
  const first = await sem.acquire({ onQueued: () => { queued += 1 } })
  t.is(queued, 0, 'a waiter admitted at once is never reported as queued')
  const second = sem.acquire({ onQueued: () => { queued += 1 } })
  t.is(queued, 1, 'a parked waiter is reported synchronously')
  first()
  const release = await second
  t.is(queued, 1, 'admission does not report again')
  release()
})

test('a bulk acquire beyond the cap parks while an express acquire still runs', async (t) => {
  const sem = createSemaphore({ limit: 1, expressLanes: 1 })
  const held = await sem.acquire()
  let bulkQueued = false
  let expressQueued = false
  const bulk = sem.acquire({ onQueued: () => { bulkQueued = true } })
  const express = await sem.acquire({ express: true, onQueued: () => { expressQueued = true } })
  t.ok(bulkQueued, 'the bulk waiter parked behind the cap')
  t.absent(expressQueued, 'the express lane admitted the click at once')
  express()
  held()
  const release = await bulk
  release()
})

// REGRESSION (FIX-RESUME-ALL-CAP: express holders were left out of the count while a bulk slot was
// free, so 200 express acquires on an idle gate all ran at once.)
test('REGRESSION (FIX-RESUME-ALL-CAP): express acquires on an idle gate stop at the limit plus the lanes', async (t) => {
  const sem = createSemaphore({ limit: 6, expressLanes: 2 })
  for (let i = 0; i < 200; i++) sem.acquire({ express: true })
  t.alike(sem.stats(), { held: 8, queued: 192, express: 8 })
})

test('express holders past the lanes use bulk slots, and only those', async (t) => {
  const sem = createSemaphore({ limit: 3, expressLanes: 1 })
  await sem.acquire({ express: true })
  await sem.acquire({ express: true })
  sem.acquire()
  sem.acquire()
  t.is(sem.stats().held, 4, 'one express on the lane, one on a bulk slot, two bulk beside them')
  sem.acquire()
  t.is(sem.stats().queued, 1, 'and the next bulk acquire waits')
})

test('a steady stream of express acquires does not starve a queued bulk waiter', async (t) => {
  const sem = createSemaphore({ limit: 2, expressLanes: 1 })
  const running = []
  const click = () => sem.acquire({ express: true }).then((release) => running.push(release))
  for (let i = 0; i < 3; i++) click()
  let bulk = false
  sem.acquire().then(() => { bulk = true })
  let finished = 0
  while (!bulk && finished < 20) {
    click()
    await tick()
    running.shift()()
    finished += 1
    await tick()
  }
  t.is(finished, 1, 'the first slot to free goes to the bulk waiter at the head of the queue')
})

test('limit zero admits express work without counting lanes', async (t) => {
  const sem = createSemaphore({ limit: 0, expressLanes: 1 })
  for (let i = 0; i < 50; i++) await sem.acquire({ express: i % 2 === 0 })
  t.alike(sem.stats(), { held: 50, queued: 0, express: 25 })
})

// A small deterministic generator, so a failure names a seed that reproduces it.
function randomFrom(seed) {
  let s = seed
  return (n) => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0
    return (s >>> 8) % n
  }
}

// Checked after every step: the total stays within limit + lanes, bulk within the limit, nobody
// waits while there is room for them, and each lane is served in acquire order.
async function runRandomSchedule(seed) {
  const pick = randomFrom(seed)
  const limit = 1 + pick(6)
  const expressLanes = pick(4)
  const sem = createSemaphore({ limit, expressLanes })
  const holding = []
  const queued = { express: [], bulk: [] }
  const faults = []
  let nextId = 0

  const acquire = (express) => {
    const lane = express ? 'express' : 'bulk'
    const id = nextId++
    queued[lane].push(id)
    sem.acquire({ express }).then((release) => {
      if (queued[lane][0] !== id) faults.push(`${lane} ${id} overtook ${queued[lane][0]}`)
      queued[lane].splice(queued[lane].indexOf(id), 1)
      holding.push({ express, release })
    })
  }
  const check = (step) => {
    const express = holding.filter((h) => h.express).length
    const bulk = holding.length - express
    const at = `seed ${seed} step ${step} limit ${limit} lanes ${expressLanes}: ${bulk} bulk + ${express} express`
    if (holding.length > limit + expressLanes) faults.push('over the total, ' + at)
    if (bulk > limit) faults.push('bulk over the limit, ' + at)
    if (queued.express.length && holding.length < limit + expressLanes) faults.push('express waits beside a free slot, ' + at)
    if (queued.bulk.length && bulk + Math.max(0, express - expressLanes) < limit) faults.push('bulk waits beside a free slot, ' + at)
  }

  for (let step = 0; step < 200; step++) {
    if (holding.length && pick(5) < 2) holding.splice(pick(holding.length), 1)[0].release()
    else acquire(pick(2) === 0)
    await Promise.resolve()
    await Promise.resolve()
    check(step)
  }
  while (holding.length) {
    holding.shift().release()
    await Promise.resolve()
    await Promise.resolve()
  }
  if (queued.express.length + queued.bulk.length) faults.push(`seed ${seed}: work left queued on an idle gate`)
  return faults
}

test('random acquires and releases keep every bound and never strand a waiter', async (t) => {
  const faults = []
  for (let seed = 1; seed <= 300; seed++) faults.push(...await runRandomSchedule(seed))
  t.alike(faults.slice(0, 5), [])
})
