import test from 'brittle'
import {
  initWakeRecovery, startWakeRecovery, recoverFromWake, resetWakeRecovery,
} from '../../src/shared/network/wake-recovery.js'
import { connectedPeers, spaceDiscoveries, resetRegistries } from '../../src/shared/network/swarm-registries.js'

// Drains every pending continuation: the module awaits a handful of promises between two timers.
const settle = () => new Promise((resolve) => setImmediate(resolve))

// A machine with a clock the test moves, sockets that answer or do not, and a DHT that does too.
function machine(t, { random = 0 } = {}) {
  const env = { now: 1_000_000, networkUp: true, lookups: [], onLookup: () => {}, timers: null }
  const queue = []
  env.timers = {
    closed: false,
    setTimeout: (fn, ms) => queue.push({ fn, at: env.now + ms }),
    close() { this.closed = true; queue.length = 0 },
  }
  const requests = { responses: 0 }
  const swarm = { connections: new Set(), dht: { stats: { requests } } }

  env.socket = ({ answers }) => {
    const socket = {
      destroying: false,
      rawStream: { packetsReceived: 5 },
      sendKeepAlive() { if (socket.answers && env.networkUp) socket.rawStream.packetsReceived++ },
      destroy() { socket.destroying = true; swarm.connections.delete(socket) },
      answers,
    }
    swarm.connections.add(socket)
    return socket
  }
  env.person = (key, spaces, socket) => connectedPeers.set(key, { socket, spaces: new Set(spaces) })
  env.spaces = (count) => {
    for (let i = 0; i < count; i++) {
      const spaceId = 's' + i
      spaceDiscoveries.set(spaceId, {
        refresh: async () => { env.lookups.push(spaceId); if (env.networkUp) requests.responses++; env.onLookup(spaceId) },
      })
    }
  }
  env.pass = async (ms) => {
    const until = env.now + ms
    for (;;) {
      await settle()
      queue.sort((a, b) => a.at - b.at)
      if (!queue.length || queue[0].at > until) break
      const next = queue.shift()
      env.now = Math.max(env.now, next.at)
      next.fn()
    }
    env.now = until
  }
  env.pending = () => queue.length

  initWakeRecovery({ getSwarm: () => swarm, random: () => random, now: () => env.now })
  startWakeRecovery(env.timers)
  t.teardown(() => { resetWakeRecovery(); resetRegistries() })
  return env
}

test('a wake whose sockets all answer drops nothing and looks nothing up', async (t) => {
  const env = machine(t)
  env.spaces(3)
  const live = env.socket({ answers: true })
  env.person('ana', ['s0'], live)
  recoverFromWake()
  await env.pass(300_000)
  t.absent(live.destroying)
  t.is(env.lookups.length, 0)
})

test('a silent socket is dropped, the answering one beside it is kept', async (t) => {
  const env = machine(t)
  env.spaces(1)
  const live = env.socket({ answers: true })
  const dead = env.socket({ answers: false })
  env.person('ana', ['s0'], live)
  env.person('ben', ['s0'], dead)
  recoverFromWake()
  await env.pass(1600)
  t.ok(dead.destroying)
  t.absent(live.destroying)
  t.alike(env.lookups, ['s0'], 'ben is looked for at once, although ana is connected')
})

test('a peer that re-dials during the probe does not hide the others we lost', async (t) => {
  const env = machine(t)
  env.spaces(2)
  const old = env.socket({ answers: true })
  env.person('ana', ['s0'], old)
  recoverFromWake()
  await env.pass(500)
  old.destroy()
  env.person('ana', ['s0'], env.socket({ answers: true }))
  await env.pass(10_000)
  t.alike(env.lookups, ['s0', 's1'], 'ana is back, and every space is still looked up once')
})

test('packets queued before the sleep do not pass for an answer', async (t) => {
  const env = machine(t)
  env.spaces(1)
  const dead = env.socket({ answers: false })
  recoverFromWake()
  await env.pass(100)
  dead.rawStream.packetsReceived += 3
  await env.pass(1500)
  t.ok(dead.destroying)
})

test('people sharing a space cost one lookup, and it stops once they are back', async (t) => {
  const env = machine(t)
  env.spaces(2)
  env.person('ana', ['s0', 's1'], env.socket({ answers: false }))
  env.person('ben', ['s0'], env.socket({ answers: false }))
  env.onLookup = () => {
    env.person('ana', ['s0', 's1'], env.socket({ answers: true }))
    env.person('ben', ['s0'], env.socket({ answers: true }))
  }
  recoverFromWake()
  await env.pass(300_000)
  t.alike(env.lookups, ['s0', 's1'], 'the shared space, then the other one once')
})

test('someone who stays away is looked for a bounded number of times', async (t) => {
  const env = machine(t)
  env.spaces(200)
  env.person('ana', ['s0'], env.socket({ answers: false }))
  recoverFromWake()
  await env.pass(600_000)
  t.is(env.lookups.filter((id) => id === 's0').length, 4)
  t.is(env.lookups.length, 203, 'every other space is looked up once')
  t.is(env.pending(), 0)
})

test('while the network is down one batch is tried at a time, and it gives up', async (t) => {
  const env = machine(t)
  env.networkUp = false
  env.spaces(200)
  env.socket({ answers: false })
  recoverFromWake()
  await env.pass(10_000)
  t.ok(env.lookups.length <= 8 * 4, 'the other 192 spaces wait')
  env.networkUp = true
  await env.pass(5000)
  t.is(new Set(env.lookups).size, 200, 'all are looked up once it is back')

  env.networkUp = false
  env.now += 100_000
  env.socket({ answers: false })
  recoverFromWake()
  await env.pass(600_000)
  t.is(env.pending(), 0, 'it does not try forever')
})

test('a second wake replaces the first run and still looks for who it lost', async (t) => {
  const env = machine(t)
  env.networkUp = false
  env.spaces(1)
  env.person('ana', ['s0'], env.socket({ answers: false }))
  recoverFromWake()
  await env.pass(2000)
  connectedPeers.clear()
  recoverFromWake()
  t.is(env.pending(), 2, 'the first run has a pause in flight')
  env.networkUp = true
  env.lookups.length = 0
  await env.pass(2000)
  t.alike(env.lookups, ['s0'], 'one run is looking, and it knows ana is missing')
})

test('repeated wakes do not repeat the lookups of the spaces nobody was lost in', async (t) => {
  const env = machine(t)
  env.spaces(50)
  for (let i = 0; i < 4; i++) {
    recoverFromWake()
    await env.pass(15_000)
  }
  t.is(env.lookups.length, 50)
})

test('a stop ends the run and leaves no timer behind', async (t) => {
  const env = machine(t)
  env.spaces(1)
  const dead = env.socket({ answers: false })
  recoverFromWake()
  await env.pass(400)
  resetWakeRecovery()
  env.timers.close()
  await env.pass(300_000)
  t.absent(dead.destroying)
  t.is(env.lookups.length, 0)
  recoverFromWake()
  t.is(env.pending(), 0, 'a late signal after the stop arms nothing')
})
