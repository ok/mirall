import test from 'brittle'
import fs from 'fs'
import Corestore from 'corestore'
import Hypercore from 'hypercore'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import c from 'compact-encoding'
import b4a from 'b4a'
import { tmpDir, sleep, eventually } from './_holepunch.js'

// Trust-but-verify of what stopping one core on a live connection rests on. Hypercore has no call
// for it: the replication gate unpairs the core with `replicator.detachFrom` and closes the core's
// channels itself, found by iterating the mux and matching `channel.userData.replicator`. None of
// this is documented, so a dependency bump that changes it has to fail here first. Side S serves
// selectively and stops cores; side R is a plain `store.replicate` peer.

const PROTOCOL = 'hypercore/alpha'
const hex = (buf) => b4a.toString(buf, 'hex')

async function makeStore(t, label) {
  const dir = tmpDir(`detach-${label}`)
  const store = new Corestore(dir)
  await store.ready()
  t.teardown(async () => {
    await store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }, { order: 10 })
  return store
}

// A connected pair of Noise streams, with every error and close recorded: a case that stops a core
// asserts that the connection itself was left alone.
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

// S answers an ask only for a core in `allowed`, and counts every ask and every refusal.
function serveAllowed(store, socket) {
  const served = { allowed: new Set(), asks: [], refused: 0 }
  Hypercore.createProtocolStream(socket, {
    ondiscoverykey(discoveryKey) {
      const id = hex(discoveryKey)
      served.asks.push(id)
      if (served.allowed.has(id)) return store._attachMaybe(socket.userData, discoveryKey)
      served.refused++
    },
  })
  return served
}

const channelsOf = (core, mux) => [...mux].filter((channel) => channel.userData?.replicator === core.replicator)
const channelOpen = (core, mux) => mux.opened({ protocol: PROTOCOL, id: core.discoveryKey })

// The sequence the gate uses. A core stopped before its stream opened is attached again by
// attachTo's own wait for the open, so the channels are closed once more after it.
function stopCore(core, mux, stillRefused) {
  core.replicator.detachFrom(mux)
  const closed = channelsOf(core, mux)
  for (const channel of closed) channel.close()
  mux.stream.opened.then((opened) => {
    if (!opened || !stillRefused() || core.replicator.attached(mux)) return
    for (const channel of channelsOf(core, mux)) channel.close()
  })
  return closed.length
}

function refuse(served, core, mux) {
  const id = hex(core.discoveryKey)
  served.allowed.delete(id)
  return stopCore(core, mux, () => !served.allowed.has(id))
}

async function writer(store, name, { blocks = ['0'], active = true } = {}) {
  const core = store.get({ name, active })
  await core.ready()
  await core.append(blocks)
  return core
}

async function mirror(store, key, opts = {}) {
  const core = store.get({ key, ...opts })
  await core.ready()
  return core
}

// A missing block is the subject of the assertion, so it is reported, not thrown.
const block = (core, index, ms = 5000) => core.get(index, { timeout: ms }).then((b) => b && b4a.toString(b), () => null)

// S holds X and Y and serves both; R mirrors them.
async function servingPair(t, { xActive = true } = {}) {
  const S = await makeStore(t, 's')
  const R = await makeStore(t, 'r')
  const X = await writer(S, 'x', { active: xActive })
  const Y = await writer(S, 'y')
  const { ours, theirs, events } = makeStreams(t)
  const served = serveAllowed(S, ours)
  for (const core of [X, Y]) served.allowed.add(hex(core.discoveryKey))
  R.replicate(theirs)
  await ours.opened
  const mX = await mirror(R, X.key)
  const mY = await mirror(R, Y.key)
  return { X, Y, mX, mY, served, ours, theirs, events, mux: ours.userData }
}

test('detachFrom alone keeps serving the core', async (t) => {
  const { X, mX, mux, events } = await servingPair(t)
  t.is(await block(mX, 0), '0', 'precondition: the remote reads the core')

  X.replicator.detachFrom(mux)
  await X.append('1')
  t.is(await block(mX, 1, 3000), '1', 'a block appended after the detach still arrives')
  t.ok(channelOpen(X, mux), 'the channel is still open')
  t.absent(X.replicator.attached(mux), 'although the replicator reports the core as not attached')
  t.alike(events, [])
})

test('detaching a core and closing its channels stops it and nothing else on the connection', async (t) => {
  const { X, Y, mX, mY, served, ours, theirs, events, mux } = await servingPair(t)
  const frames = []
  const appOurs = mux.createChannel({ protocol: 'app/frames' })
  const send = appOurs.addMessage({ encoding: c.string })
  appOurs.open()
  const appTheirs = theirs.userData.createChannel({ protocol: 'app/frames' })
  appTheirs.addMessage({ encoding: c.string, onmessage: (str) => frames.push(str) })
  appTheirs.open()
  t.is(await block(mX, 0), '0', 'precondition: the remote reads X')
  t.is(await block(mY, 0), '0', 'precondition: and Y')

  const asksBefore = served.asks.length
  t.is(refuse(served, X, mux), 1, 'exactly one channel is closed')
  await X.append('1')
  await Y.append('1')

  t.absent(channelOpen(X, mux), 'X has no channel on the mux')
  t.is(X.peers.length, 0, 'and no peer')
  t.is(Y.peers.length, 1, 'Y keeps its peer')
  t.ok(await eventually(() => mX.peers.length === 0), 'the remote loses its peer for X')
  t.is(await block(mX, 1, 1500), null, 'and reads no block appended afterwards')
  t.is(mX.length, 1, 'nor learns the new length')
  t.is(await block(mY, 1), '1', 'Y keeps flowing')
  send.send('after')
  t.ok(await eventually(() => frames.includes('after')), 'an app channel on the same mux still delivers')
  t.is(served.asks.length - asksBefore, 0, 'the remote does not ask again for a core we were reading too')
  t.ok(!ours.destroying && !theirs.destroying, 'both streams are alive')
  t.alike(events, [], 'and neither reported an error or a close')

  served.allowed.add(hex(X.discoveryKey))
  X.replicate(mux)
  t.is(await block(mX, 1), '1', 'attached again on the same connection, the core is served again')
  t.alike(events, [])
})

test('a remote that reads a core we only hold asks once more after the stop, and is refused', async (t) => {
  const { X, Y, mX, mY, served, events, mux } = await servingPair(t, { xActive: false })
  t.is(await block(mX, 0), '0', 'precondition: the remote reads X from an idle holder')
  t.absent(X.replicator.downloading, 'precondition: we are not reading X ourselves')

  const id = hex(X.discoveryKey)
  const asksBefore = served.asks.filter((ask) => ask === id).length
  refuse(served, X, mux)
  await sleep(1000)
  const afterOneSecond = served.asks.filter((ask) => ask === id).length - asksBefore
  await sleep(1000)
  const afterTwoSeconds = served.asks.filter((ask) => ask === id).length - asksBefore

  t.is(afterTwoSeconds, 1, 'one ask in two seconds')
  t.is(afterOneSecond, afterTwoSeconds, 'and the count does not grow')
  t.is(served.refused, 1, 'it is refused')
  t.absent(channelOpen(X, mux), 'X has no channel')
  await Y.append('1')
  t.is(await block(mY, 1), '1', 'the other core is unaffected')
  t.alike(events, [])
})

test('stopping a core in the middle of a transfer leaves the connection and the other cores intact', async (t) => {
  const S = await makeStore(t, 's')
  const R = await makeStore(t, 'r')
  const TOTAL = 2000
  const blocks = []
  for (let i = 0; i < TOTAL; i++) blocks.push(b4a.alloc(4096, i & 0xff))
  const X = await writer(S, 'x', { blocks })
  const Y = await writer(S, 'y')
  const { ours, theirs, events } = makeStreams(t)
  const served = serveAllowed(S, ours)
  for (const core of [X, Y]) served.allowed.add(hex(core.discoveryKey))
  R.replicate(theirs)
  await ours.opened
  const mX = await mirror(R, X.key)
  const mY = await mirror(R, Y.key)
  t.is(await block(mY, 0), '0', 'precondition: Y flows')

  // Blocks arrive out of order, so the count of stored blocks is the measure, not the length.
  let downloaded = 0
  let stopped = false
  mX.on('download', () => {
    if (++downloaded !== 100) return
    stopped = true
    refuse(served, X, ours.userData)
  })
  mX.download()
  await eventually(() => stopped)
  await sleep(500)
  const settled = downloaded
  await sleep(500)

  t.ok(downloaded < TOTAL, `the transfer did not complete (${downloaded} of ${TOTAL})`)
  t.is(downloaded, settled, 'no block arrives once the stop has settled')
  t.is(mX.peers.length, 0, 'the remote has no peer for X')
  await Y.append('1')
  t.is(await block(mY, 1), '1', 'Y is unaffected')
  t.alike(events, [], 'neither stream reported an error or a close')
})

// X is attached and stopped in the tick the streams were made, before anything has opened.
async function stoppedBeforeOpen(t, stop) {
  const S = await makeStore(t, 's')
  const R = await makeStore(t, 'r')
  const X = await writer(S, 'x')
  const Y = await writer(S, 'y')
  const mX = await mirror(R, X.key)
  const mY = await mirror(R, Y.key)
  const { ours, theirs, events } = makeStreams(t)
  const served = serveAllowed(S, ours)
  served.allowed.add(hex(Y.discoveryKey))
  const mux = ours.userData
  X.replicate(mux)
  Y.replicate(mux)
  t.absent(ours.handshakeHash, 'precondition: the stream has not opened')
  stop(X, mux)
  R.replicate(theirs)
  await ours.opened
  await sleep(300)
  return { X, Y, mX, mY, mux, events }
}

test('a core stopped before the stream opened is served again by the open', async (t) => {
  const { X, mX, mY, mux, events } = await stoppedBeforeOpen(t, (core, mux) => {
    core.replicator.detachFrom(mux)
    for (const channel of channelsOf(core, mux)) channel.close()
  })
  t.is(await block(mX, 0, 1500), '0', 'the stopped core is served once the stream opens')
  t.ok(channelOpen(X, mux), 'through a channel made after the stop')
  t.absent(X.replicator.attached(mux), 'while the replicator reports the core as not attached')
  t.is(await block(mY, 0), '0', 'the other core flows')
  t.alike(events, [])
})

test('closing its channels again after the open keeps such a core stopped', async (t) => {
  const { X, Y, mX, mY, mux, events } = await stoppedBeforeOpen(t, (core, mux) => stopCore(core, mux, () => true))
  t.is(await block(mX, 0, 1500), null, 'the remote reads nothing of the stopped core')
  t.is(mX.length, 0, 'nor learns its length')
  t.absent(channelOpen(X, mux), 'it has no channel')
  t.is(X.peers.length, 0, 'and no peer')
  await Y.append('1')
  t.is(await block(mY, 1), '1', 'the other core keeps flowing')
  t.alike(events, [])
})

// Our channel is open locally and the remote has not answered: the core has no peer yet.
async function stoppedWhileOpening(t, find) {
  const S = await makeStore(t, 's')
  const R = await makeStore(t, 'r')
  const X = await writer(S, 'x')
  const { ours, theirs, events } = makeStreams(t)
  serveAllowed(S, ours)
  const mux = ours.userData
  R.replicate(theirs)
  await ours.opened
  // Idle on R, so R never asks for it and the only channel is the one S opens.
  const mX = await mirror(R, X.key, { active: false })
  X.replicate(mux)
  await Promise.resolve()
  await Promise.resolve()
  const seen = { throughPeers: X.peers.some((peer) => peer.protomux === mux), onTheMux: channelsOf(X, mux).length }
  X.replicator.detachFrom(mux)
  const found = find(X, mux)
  for (const channel of found) channel.close()
  await sleep(300)
  return { X, mX, mux, events, seen, closed: found.length }
}

test('a channel that is still opening is found on the mux, not among the core\'s peers', async (t) => {
  const throughPeers = await stoppedWhileOpening(t, (core, mux) => core.peers.filter((peer) => peer.protomux === mux).map((peer) => peer.channel))
  t.alike(throughPeers.seen, { throughPeers: false, onTheMux: 1 }, 'the core has no peer yet, and one channel on the mux')
  t.is(throughPeers.closed, 0, 'so closing the peers\' channels closes nothing')
  t.is(await block(throughPeers.mX, 0, 1500), '0', 'and the stopped core is served')

  const onTheMux = await stoppedWhileOpening(t, channelsOf)
  t.is(onTheMux.closed, 1, 'iterating the mux finds the opening channel')
  t.absent(channelOpen(onTheMux.X, onTheMux.mux), 'which leaves no channel')
  t.is(await block(onTheMux.mX, 0, 1500), null, 'and the stopped core is not served')
  t.alike(onTheMux.events, [])
})
