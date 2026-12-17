import test from 'brittle'
import { startSelfUnlock } from '../../src/worker/key-self-unlock.js'
import { createKeyWait } from '../../src/worker/key-wait.js'
import { KEY_STORE_STATE } from '../../src/shared/core/key-store.js'
import { AppError } from '../../src/shared/core/errors.js'
import { CODES } from '../../src/shared/contract/errors.js'

const KEK = 'ab'.repeat(32)
const APP_KEK = 'cd'.repeat(32)

// Timers the test fires by hand, so a retry is a step and never a sleep.
function manualTimers() {
  const armed = []
  return {
    armed,
    setTimer: (fn, ms) => { const timer = { fn, ms, cleared: false }; armed.push(timer); return timer },
    clearTimer: (timer) => { timer.cleared = true },
    async fire() {
      const timer = armed.shift()
      timer.fn()
      await new Promise((resolve) => setImmediate(resolve))
    },
  }
}

function harness({ reads, open = async () => 'root' }) {
  const lines = []
  const seen = []
  const wait = createKeyWait({ open: (key) => { seen.push(key); return open(key) } })
  const timers = manualTimers()
  let asked = 0
  const store = { read: async () => reads[Math.min(asked++, reads.length - 1)] }
  const run = startSelfUnlock({
    store, unlock: wait.unlock, log: { warn: (line) => lines.push(line) },
    waiting: () => wait.code === CODES.IDENTITY_AWAITING_KEY,
    firstRetryMs: 10, maxRetryMs: 40, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
  })
  return { wait, run, timers, lines, seen, asked: () => asked }
}

test('a stored key opens the identity with no host, and no relay seed is invented', async (t) => {
  const h = harness({ reads: [{ kek: KEK, state: null }] })
  await h.run.first
  t.is(h.wait.code, null, 'open')
  t.alike(h.seen, [{ kek: KEK, relaySeed: null }])
  t.is(h.timers.armed.length, 0)
})

test('no stored key ends the attempt: only a host can change that', async (t) => {
  const h = harness({ reads: [{ kek: null, state: KEY_STORE_STATE.MISSING }] })
  await h.run.first
  t.is(h.wait.code, CODES.IDENTITY_AWAITING_KEY, 'still waiting for a host')
  t.is(h.timers.armed.length, 0, 'and not asking again')
  t.ok(h.lines[0].includes('waiting for the app'))
  await h.wait.unlock({ kek: APP_KEK, relaySeed: null })
  t.is(h.wait.code, null, 'the host\'s key opens it as before')
})

test('a locked store is asked again, at a growing interval, until it opens; then the identity opens', async (t) => {
  const lockedRead = { kek: null, state: KEY_STORE_STATE.LOCKED }
  const h = harness({ reads: [lockedRead, lockedRead, lockedRead, lockedRead, { kek: KEK, state: null }] })
  await h.run.first
  t.is(h.wait.code, CODES.IDENTITY_AWAITING_KEY, 'nothing is served while it is locked')
  const waits = []
  while (h.timers.armed.length) {
    waits.push(h.timers.armed[0].ms)
    await h.timers.fire()
  }
  t.alike(waits, [10, 20, 40, 40], 'doubling up to the ceiling')
  t.is(h.wait.code, null, 'open once the store answered')
  t.alike(h.seen, [{ kek: KEK, relaySeed: null }])
  t.is(h.lines.filter((line) => line.includes('locked')).length, 1, 'said once')
})

test('a store that does not answer yet is asked again too', async (t) => {
  const h = harness({ reads: [{ kek: null, state: KEY_STORE_STATE.NONE }, { kek: KEK, state: null }] })
  await h.run.first
  t.is(h.timers.armed.length, 1)
  await h.timers.fire()
  t.is(h.wait.code, null)
})

test('a host that hands its key first ends the retries: the store is not read again', async (t) => {
  const h = harness({ reads: [{ kek: null, state: KEY_STORE_STATE.LOCKED }] })
  await h.run.first
  await h.wait.unlock({ kek: APP_KEK, relaySeed: null })
  await h.timers.fire()
  t.is(h.asked(), 1, 'one read, before the host\'s key')
  t.is(h.timers.armed.length, 0)
  t.alike(h.seen, [{ kek: APP_KEK, relaySeed: null }])
})

test('a stored key that no longer opens the identity locks the worker, and the host\'s key then opens it', async (t) => {
  const h = harness({
    reads: [{ kek: KEK, state: null }],
    open: async ({ kek }) => { if (kek === KEK) throw new AppError(CODES.IDENTITY_UNLOCK_FAILED, 'identity unlock failed'); return 'root' },
  })
  await h.run.first
  t.is(h.wait.code, CODES.IDENTITY_UNLOCK_FAILED, 'locked, serving the recoveries')
  t.ok(h.lines[0].includes(CODES.IDENTITY_UNLOCK_FAILED))
  t.is(h.timers.armed.length, 0, 'a key that does not fit is not tried again')
  await h.wait.unlock({ kek: APP_KEK, relaySeed: null })
  t.is(h.wait.code, null)
})

test('stopped, an armed retry never reads the store', async (t) => {
  const h = harness({ reads: [{ kek: null, state: KEY_STORE_STATE.LOCKED }] })
  await h.run.first
  const [timer] = h.timers.armed
  h.run.stop()
  t.ok(timer.cleared)
  await h.timers.fire()
  t.is(h.asked(), 1)
})
