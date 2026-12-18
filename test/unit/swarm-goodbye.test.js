import test from 'brittle'
import { createGoodbye, destroyAfterGoodbye } from '../../src/shared/network/swarm-goodbye.js'

const after = (ms, value) => new Promise((resolve) => { setTimeout(() => resolve(value), ms) })

test('every leave starts at once, and only once however often it is begun', async (t) => {
  const goodbye = createGoodbye(null, { withinMs: 500 })
  const started = []
  for (const name of ['control', 'content']) goodbye.add(() => { started.push(name); return after(60) })
  goodbye.begin()
  goodbye.begin()
  await Promise.resolve()
  t.alike(started, ['control', 'content'], 'both run before either has finished')
  const t0 = Date.now()
  t.is(await goodbye.finish(), true)
  t.ok(Date.now() - t0 < 200, 'waited for once, not one after the other')
  t.is(started.length, 2)
})

test('leaves that do not finish in time are given up on, and one that fails costs nothing', async (t) => {
  const stuck = createGoodbye(null, { withinMs: 80 })
  stuck.add(() => new Promise(() => {}))
  const t0 = Date.now()
  t.is(await stuck.finish(), false)
  t.ok(Date.now() - t0 < 400)

  const failing = createGoodbye(null, { withinMs: 500 })
  failing.add(() => { throw new Error('no network') })
  failing.add(() => Promise.reject(new Error('no answer')))
  t.is(await failing.finish(), true, 'a leave that fails has finished')

  t.is(await createGoodbye(null, { withinMs: 50 }).finish(), true, 'nothing to leave')
})

test('a swarm whose leave-taking was confirmed is destroyed in order; one given up on loses its DHT node first', async (t) => {
  const run = async (said) => {
    const calls = []
    const swarm = {
      destroy: async ({ force }) => { calls.push('swarm:' + force) },
      dht: { destroy: async ({ force }) => { calls.push('dht:' + force) } },
    }
    await destroyAfterGoodbye(swarm, { info: () => calls.push('logged') }, { finish: async () => said })
    return calls
  }
  t.alike(await run(true), ['swarm:false'])
  t.alike(await run(false), ['logged', 'dht:true', 'swarm:true'], 'so nothing after it waits on the network')
})

test('the control swarm leaves its topics with every other leave', async (t) => {
  const left = []
  const goodbye = createGoodbye({ clear: () => left.push('control') }, { withinMs: 200 })
  goodbye.add(() => left.push('content'))
  t.is(await goodbye.finish(), true)
  t.alike(left, ['control', 'content'])
})
