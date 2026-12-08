import test from 'brittle'
import fs from 'fs'
import Corestore from 'corestore'
import Hypercore from 'hypercore'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import crypto from 'hypercore-crypto'
import b4a from 'b4a'
import { tmpDir, sleep, eventually } from './_holepunch.js'

// Trust-but-verify of what serving cores one by one on a connection rests on. The replication gate
// never hands a socket to `store.replicate`: it answers each ask for a core through corestore's
// `_attachMaybe` and offers the cores it reads through hypercore's `replicator.attachTo`, driven by
// `store.watch` and `replicator.ondownloading`. None of these is a documented call, so a dependency
// bump that changes one has to fail here first. Side S attaches selectively; side R is a plain
// `store.replicate` peer unless a case says otherwise.

async function makeStore(t, label) {
  const dir = tmpDir(`selective-${label}`)
  const store = new Corestore(dir)
  await store.ready()
  t.teardown(async () => {
    await store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }, { order: 10 })
  return store
}

// A connected pair of Noise streams, with every error and close recorded: a case that stops a core
// or swaps a handler asserts that the connection itself was left alone.
function makeStreams(t) {
  const ours = new NoiseSecretStream(true)
  const theirs = new NoiseSecretStream(false)
  ours.rawStream.pipe(theirs.rawStream).pipe(ours.rawStream)
  const events = []
  for (const [name, stream] of [['ours', ours], ['theirs', theirs]]) {
    stream.on('error', (err) => events.push(`${name}:error:${err.message}`))
    stream.on('close', () => events.push(`${name}:close`))
  }
  t.teardown(() => { ours.destroy(); theirs.destroy() }, { order: 5 })
  return { ours, theirs, events }
}

// The handler the gate installs on an admitted socket.
function answerAsks(store, socket) {
  Hypercore.createProtocolStream(socket, {
    ondiscoverykey: (discoveryKey) => store._attachMaybe(socket.userData, discoveryKey),
  })
  return socket.userData
}

async function writer(store, name, opts = {}) {
  const core = store.get({ name, ...opts })
  await core.ready()
  await core.append('0')
  return core
}

async function mirror(store, key, opts = {}) {
  const core = store.get({ key, ...opts })
  await core.ready()
  return core
}

// A missing block is the subject of the assertion, so it is reported, not thrown.
const block = (core, index, ms = 5000) => core.get(index, { timeout: ms }).then((b) => b && b4a.toString(b), () => null)

async function selectivePair(t) {
  const S = await makeStore(t, 's')
  const R = await makeStore(t, 'r')
  const { ours, theirs, events } = makeStreams(t)
  const mux = answerAsks(S, ours)
  R.replicate(theirs)
  await ours.opened
  return { S, R, mux, events }
}

test('an ask for a held core is answered through _attachMaybe, and one for an unknown core is not', async (t) => {
  const { S, R, mux, events } = await selectivePair(t)
  const held = await writer(S, 'held', { active: false })
  t.is(await block(await mirror(R, held.key), 0), '0', 'the remote reads the core it asked for')
  t.ok(held.replicator.attached(mux), 'which is attached to that mux')

  const unknown = await mirror(R, crypto.keyPair().publicKey)
  await sleep(300)
  t.is(unknown.peers.length, 0, 'a core the store does not hold gets no peer')
  t.alike(events, [], 'and the connection is left alone')
})

test('a core we start reading after the handler was installed is not offered by itself', async (t) => {
  const { S, R, mux, events } = await selectivePair(t)
  const theirs = await writer(R, 'theirs', { active: false })

  const reader = await mirror(S, theirs.key)
  t.ok(reader.replicator.downloading, 'precondition: we are downloading it')
  await sleep(500)
  t.absent(reader.replicator.attached(mux), 'nothing attached it')
  t.is(reader.length, 0, 'and its length never arrived')

  reader.replicator.attachTo(mux)
  t.is(await block(reader, 0), '0', 'attachTo offers it and the block arrives')
  t.alike(events, [])
})

test('a store watcher sees a core before it opens, with the store\'s own downloading hook in place', async (t) => {
  const S = await makeStore(t, 's')
  const seen = []
  S.watch((core) => seen.push({ opened: core.opened, hook: typeof core.replicator.ondownloading }))

  const first = S.get({ name: 'watched' })
  await first.ready()
  const second = S.get({ name: 'watched' })
  await second.ready()
  t.alike(seen, [{ opened: false, hook: 'function' }], 'once per core, unopened, after the store set its hook')
})

test('a downloading hook chained in the watcher fires on the first read; chained after the open it has missed it', async (t) => {
  const S = await makeStore(t, 's')
  const R = await makeStore(t, 'r')
  const remote = await writer(R, 'remote')
  const fired = { early: 0, late: 0 }
  const chain = (replicator, label) => {
    const inner = replicator.ondownloading
    replicator.ondownloading = () => {
      inner?.()
      fired[label]++
    }
  }
  S.watch((core) => chain(core.replicator, 'early'))

  // An empty mirror turns downloading as it opens, whatever its session.
  const idle = await mirror(S, remote.key, { active: false })
  t.is(fired.early, 1, 'the hook chained in the watcher fires as an empty mirror opens')
  chain(idle.replicator, 'late')
  const reader = await mirror(S, remote.key)
  t.is(fired.late, 0, 'a hook chained after the open sees no further turn')
  t.is(fired.early, 1, 'and a later reader fires nothing while the core stays downloading')
  await reader.close()

  // A core with data that opens idle turns downloading with its first reader.
  const own = await writer(S, 'own', { active: false })
  t.is(fired.early, 1, 'an idle open of a core with data fires nothing')
  const first = await mirror(S, own.key)
  t.is(fired.early, 2, 'its first reader does')
  const second = await mirror(S, own.key)
  t.is(fired.early, 2, 'a second reader does not')
  await Promise.all([first.close(), second.close()])
})

test('the chained hook offers a core we start reading later, with no call from the reader', async (t) => {
  const { S, R, mux, events } = await selectivePair(t)
  const theirs = await writer(R, 'theirs', { active: false })
  let offers = 0
  S.watch((core) => {
    const inner = core.replicator.ondownloading
    core.replicator.ondownloading = () => {
      inner?.()
      if (core.replicator.attached(mux)) return
      offers++
      core.replicator.attachTo(mux)
    }
  })

  const reader = await mirror(S, theirs.key)
  t.is(await block(reader, 0), '0', 'the core syncs from the hook alone')
  t.is(offers, 1, 'after one offer')
  t.alike(events, [])
})

// Both sides answer asks themselves, as two gated peers do. R's handler takes the given shape.
async function bothSelective(t, answer) {
  const S = await makeStore(t, 's')
  const R = await makeStore(t, 'r')
  const held = await writer(R, 'held', { active: false })
  const { ours, theirs, events } = makeStreams(t)
  const muxS = answerAsks(S, ours)
  Hypercore.createProtocolStream(theirs, { ondiscoverykey: (discoveryKey) => answer(R, theirs.userData, discoveryKey) })
  let rejects = 0
  const muxR = theirs.userData
  const rejectSession = muxR._rejectSession
  muxR._rejectSession = function (...args) {
    rejects++
    return rejectSession.apply(this, args)
  }
  await ours.opened

  const reader = await mirror(S, held.key)
  reader.replicator.attachTo(muxS)
  return { got: await block(reader, 0, 3000), rejects, events }
}

test('a handler that returns the attaching promise is answered before protomux rejects the channel', async (t) => {
  const { got, rejects, events } = await bothSelective(t, (store, mux, discoveryKey) => store._attachMaybe(mux, discoveryKey))
  t.is(rejects, 0, 'the channel is not rejected')
  t.is(got, '0', 'and the core syncs')
  t.alike(events, [])
})

test('a handler that returns before it attaches has its channel rejected', async (t) => {
  const { rejects, events } = await bothSelective(t, (store, mux, discoveryKey) => {
    sleep(50).then(() => store._attachMaybe(mux, discoveryKey))
  })
  t.is(rejects, 1, 'protomux rejects the unanswered channel')
  t.alike(events, [], 'without an error or a close')
})

test('a core attached before the handler is replaced keeps flowing on the same mux', async (t) => {
  const S = await makeStore(t, 's')
  const R = await makeStore(t, 'r')
  const lent = await writer(S, 'lent')
  const other = await writer(S, 'other', { active: false })
  const { ours, theirs, events } = makeStreams(t)
  // Before admission the gate records asks and attaches nothing.
  Hypercore.createProtocolStream(ours, { ondiscoverykey() {} })
  const mux = ours.userData
  R.replicate(theirs)
  await ours.opened
  const lentMirror = await mirror(R, lent.key)
  const otherMirror = await mirror(R, other.key)
  await sleep(200)

  lent.replicate(mux)
  t.is(await block(lentMirror, 0), '0', 'the lent core is read before admission')
  t.is(await block(otherMirror, 0, 800), null, 'and no other core is')

  t.is(answerAsks(S, ours), mux, 'installing the admitted handler keeps the mux')
  await lent.append('1')
  t.is(await block(lentMirror, 1), '1', 'the lent core keeps flowing')
  other.replicator.attachTo(mux)
  t.is(await block(otherMirror, 0), '0', 'and a core offered afterwards is read')
  t.alike(events, [], 'with no error or close')
})

test('a restoring writer at length 0 downloads its own core from a selective holder', async (t) => {
  const W = await makeStore(t, 'w')
  const S = await makeStore(t, 's')
  const R = await makeStore(t, 'r')
  const keyPair = crypto.keyPair()
  const total = 50
  const original = W.get({ keyPair })
  await original.ready()
  await original.append(Array.from({ length: total }, (_, i) => `block-${i}`))

  const seed = makeStreams(t)
  W.replicate(seed.ours)
  S.replicate(seed.theirs)
  const held = await mirror(S, original.key)
  await held.download({ start: 0, end: total }).done()
  t.is(held.contiguousLength, total, 'precondition: the holder has every block')
  seed.ours.destroy()
  seed.theirs.destroy()
  await original.close()

  const { ours, theirs, events } = makeStreams(t)
  const mux = answerAsks(S, ours)
  R.replicate(theirs)
  await ours.opened

  const restored = R.get({ keyPair, writable: false })
  await restored.ready()
  t.is(restored.length, 0, 'precondition: the restored core starts empty')
  restored.download({ start: 0, end: -1 })
  t.ok(await eventually(() => restored.contiguousLength === total), 'the restore reaches every block')
  t.ok(held.replicator.attached(mux), 'served over the selective mux')
  t.alike(events, [], 'with no error or close')
})
