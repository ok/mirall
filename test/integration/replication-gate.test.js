import test from 'brittle'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import b4a from 'b4a'
import hcrypto from 'hypercore-crypto'
import { freshPeer } from '../helpers/store.js'
import { makePeer } from '../helpers/peer-bee.js'
import { until } from '../helpers/bare-poll.js'
import { scaled } from '../helpers/bare-timing.js'
import { getStore } from '../../src/shared/core/store.js'
import { connectedPeers, detachPeerFromSpace, socketToPeers } from '../../src/shared/network/swarm-registries.js'
import { noteCatalogCore, resetCatalogSpaces } from '../../src/shared/shares/catalog-spaces.js'
import { getProfileKey } from '../../src/shared/spaces/profile.js'
import { attachPeerCore, gateReplication, holdPeerCore, initReplicationGate, lendPeerCores, replicateOn, resetReplicationGate, withdrawOn } from '../../src/shared/network/replication-gate.js'

// Our side runs the gate on a real Noise socket; the remote is a plain corestore that replicates
// everything, as any peer on the topic can. The remote needs nothing but a core key to ask for a
// core, so each case hands it one.
async function connect(t) {
  // The swarm wires the gate's store; these tests boot without one.
  initReplicationGate({ getStore })
  t.teardown(resetReplicationGate)
  const remote = await makePeer(t)
  return { ours: await link(t, remote), remote }
}

// One more gated socket of ours to the remote's store.
async function link(t, remote) {
  const ours = new NoiseSecretStream(true)
  const theirs = new NoiseSecretStream(false)
  ours.rawStream.pipe(theirs.rawStream).pipe(ours.rawStream)
  for (const s of [ours, theirs]) s.on('error', () => {})
  t.teardown(() => { ours.destroy(); theirs.destroy() })
  gateReplication(ours)
  remote.store.replicate(theirs)
  await ours.opened
  return ours
}

async function mirrorOf(remote, key) {
  const core = remote.store.get({ key })
  await core.ready()
  return core
}

// A missing block is the assertion's subject, so it is reported, not thrown.
const firstBlock = (core, ms) => core.get(0, { timeout: scaled(ms) }).catch(() => null)

// Long enough for a request to cross the in-process pipe many times over.
const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, scaled(ms)))

test('REGRESSION (MIR-47: a socket nobody admitted replicates none of our cores)', async (t) => {
  await freshPeer(t)
  const { remote } = await connect(t)
  const mirror = await mirrorOf(remote, getProfileKey())

  t.is(await firstBlock(mirror, 1500), null, 'no block of our profile reaches the remote')
  t.is(mirror.length, 0, 'nor its length')
})

test('admitting the socket replicates our cores, once', async (t) => {
  await freshPeer(t)
  const { ours, remote } = await connect(t)
  const mirror = await mirrorOf(remote, getProfileKey())
  await settle()

  t.ok(replicateOn(ours), 'the gated socket attaches')
  t.ok(await firstBlock(mirror, 5000), 'the remote reads our profile')
  t.absent(replicateOn(ours), 'a second admission attaches nothing more')
})

// A core the remote holds without a reader of its own: the remote never opens its channel, so the
// block arrives only when our side offers the core on the admitted socket.
async function heldByRemote(remote, name) {
  const held = remote.store.get({ name, active: false })
  await held.ready()
  await held.append(name)
  return held.key
}

test('a core we were already reading is offered when the socket is admitted', async (t) => {
  await freshPeer(t)
  const { ours, remote } = await connect(t)
  const reader = getStore().get({ key: await heldByRemote(remote, 'gate-reading-before') })
  await reader.ready()
  t.teardown(() => reader.close())
  await settle()

  t.ok(replicateOn(ours), 'the gated socket attaches')
  t.ok(await firstBlock(reader, 5000), 'the core we were reading is fetched from the remote')
})

test('a core we start reading after admission is offered on the admitted socket', async (t) => {
  await freshPeer(t)
  const { ours, remote } = await connect(t)
  const key = await heldByRemote(remote, 'gate-reading-after')
  t.ok(replicateOn(ours), 'the gated socket attaches')
  await settle()

  const reader = getStore().get({ key })
  t.teardown(() => reader.close())
  t.ok(await firstBlock(reader, 5000), 'the core opened afterwards is fetched from the remote')
})

test('the store tracks no stream for an admitted socket', async (t) => {
  await freshPeer(t)
  const { ours } = await connect(t)
  const tracked = getStore().streamTracker.records.length

  t.ok(replicateOn(ours), 'the gated socket attaches')
  t.is(getStore().streamTracker.records.length, tracked, 'so only the gate attaches a core to it')
})

test('REGRESSION (MIR-47: a core the remote asked for before admission replicates after it)', async (t) => {
  await freshPeer(t)
  // Held on disk but not downloading here, so attaching the store alone never opens its channel.
  const held = getStore().get({ name: 'gate-early-ask', active: false })
  await held.ready()
  await held.append('early')
  t.teardown(() => held.close())

  const { ours, remote } = await connect(t)
  const mirror = await mirrorOf(remote, held.key)
  await settle()

  t.ok(replicateOn(ours), 'the gated socket attaches')
  t.ok(await firstBlock(mirror, 5000), 'the core it asked for early is offered and read')
})

test('REGRESSION (MIR-47: a peer\'s own core read over its socket serves it nothing else)', async (t) => {
  await freshPeer(t)
  const { ours, remote } = await connect(t)
  const mirror = await mirrorOf(remote, getProfileKey())
  await settle()

  const theirs = await attachPeerCore(ours, remote.key)
  t.teardown(() => theirs?.close())
  t.ok(theirs && await firstBlock(theirs, 5000), 'we read the peer\'s own core over its socket')
  t.is(await firstBlock(mirror, 1500), null, 'while it still reads nothing of ours')
  t.is(await attachPeerCore(ours, 'not-a-key'), null, 'a malformed key attaches nothing')
})

test('REGRESSION (FIX-551: a core held on a gated socket is served there and nothing else is)', async (t) => {
  await freshPeer(t)
  const held = getStore().get({ name: 'gate-held-other', active: false })
  await held.ready()
  await held.append('other')
  t.teardown(() => held.close())

  const { ours, remote } = await connect(t)
  const mirror = await mirrorOf(remote, getProfileKey())
  const other = await mirrorOf(remote, held.key)
  await settle()

  t.ok(await holdPeerCore(ours, b4a.toString(getProfileKey(), 'hex')), 'the gated socket holds our profile core')
  t.ok(await firstBlock(mirror, 5000), 'the remote reads it')
  t.is(await firstBlock(other, 1500), null, 'and no other core of ours')
})

test('a socket that already replicates holds nothing extra', async (t) => {
  await freshPeer(t)
  const { ours } = await connect(t)
  replicateOn(ours)

  t.absent(await holdPeerCore(ours, b4a.toString(getProfileKey(), 'hex')), 'an admitted socket is already served every core')
  t.absent(await holdPeerCore(ours, 'not-a-key'), 'as is a malformed key')
})

test('a socket that closed before admission is never attached', async (t) => {
  await freshPeer(t)
  const { ours } = await connect(t)
  ours.destroy()

  t.absent(replicateOn(ours), 'a closing socket is refused')
  t.absent(replicateOn({}), 'as is one the gate never saw')
})

test('cores lent to a gated socket are served for the hold and nothing else is', async (t) => {
  await freshPeer(t)
  const lent = getStore().get({ name: 'gate-lent', active: false })
  const other = getStore().get({ name: 'gate-lent-other', active: false })
  await Promise.all([lent.ready(), other.ready()])
  await lent.append('first')
  await other.append('other')
  t.teardown(() => Promise.all([lent.close(), other.close()]))

  const { ours, remote } = await connect(t)
  const mirror = await mirrorOf(remote, lent.key)
  const otherMirror = await mirrorOf(remote, other.key)
  await settle()

  await lendPeerCores(ours, [b4a.toString(lent.key, 'hex')], scaled(1500))
  t.ok(await firstBlock(mirror, 5000), 'the remote reads the lent core')
  t.is(await firstBlock(otherMirror, 1500), null, 'and no other core of ours')

  await settle(2000)
  t.ok(ours.destroyed, 'the unadmitted socket is closed when the hold ends')
  await lent.append('second')
  t.is(await mirror.get(1, { timeout: scaled(1500) }).catch(() => null), null, 'so nothing appended after it reaches the remote')
})

test('a socket admitted during the hold stays open', async (t) => {
  await freshPeer(t)
  const lent = getStore().get({ name: 'gate-lent-admitted', active: false })
  await lent.ready()
  t.teardown(() => lent.close())

  const { ours } = await connect(t)
  await lendPeerCores(ours, [b4a.toString(lent.key, 'hex')], scaled(500))
  socketToPeers.set(ours, new Set())
  t.teardown(() => socketToPeers.delete(ours))
  await settle(1000)
  t.absent(ours.destroyed, 'an admitted socket is left open')
})

// Why a refused membership walk closes its socket: an attached core stays served after its session
// closes, appends included.
test('closing an attached core\'s session leaves it served on the socket', async (t) => {
  await freshPeer(t)
  const walked = getStore().get({ name: 'gate-walked', active: false })
  await walked.ready()
  await walked.append('first')
  const walkedKey = b4a.toString(walked.key, 'hex')
  await walked.close()

  const { ours, remote } = await connect(t)
  const mirror = await mirrorOf(remote, b4a.from(walkedKey, 'hex'))
  await settle()

  const attached = await attachPeerCore(ours, walkedKey)
  t.ok(await firstBlock(mirror, 5000), 'precondition: the remote reads it over the gated socket')
  await attached.close()

  const writer = getStore().get({ key: b4a.from(walkedKey, 'hex') })
  await writer.ready()
  t.teardown(() => writer.close())
  await writer.append('second')
  t.ok(await mirror.get(1, { timeout: scaled(5000) }).catch(() => null), 'an append after the close still reaches the remote')
})

// A core of ours that the given spaces name as a catalog.
async function catalogOf(t, name, spaces) {
  const core = getStore().get({ name, active: false })
  await core.ready()
  await core.append(name)
  t.teardown(() => core.close())
  claim(t, core.discoveryKey, spaces)
  return core
}

function claim(t, discoveryKey, spaces) {
  for (const spaceId of spaces) noteCatalogCore(spaceId, b4a.toString(discoveryKey, 'hex'))
  t.teardown(resetCatalogSpaces)
}

// Someone on the socket who is in these spaces with us, as a handshake leaves it.
function seat(t, socket, spaces, profileKey = 'peer-on-the-socket') {
  const peer = { socket, profileKey, spaces: new Set(spaces), looseCatalogKeys: new Map() }
  connectedPeers.set(peer.profileKey, peer)
  socketToPeers.set(socket, new Set([peer.profileKey]))
  t.teardown(() => {
    connectedPeers.delete(peer.profileKey)
    socketToPeers.delete(socket)
  })
  return peer
}

test('a space\'s catalog is served to a socket carrying a member of that space', async (t) => {
  await freshPeer(t)
  const catalog = await catalogOf(t, 'gate-catalog-member', ['space-a'])
  const { ours, remote } = await connect(t)
  seat(t, ours, ['space-a'])
  replicateOn(ours)

  t.ok(await firstBlock(await mirrorOf(remote, catalog.key), 5000), 'the member reads the catalog')
})

test('a space\'s catalog is not served to a socket whose peer is only in another space', async (t) => {
  await freshPeer(t)
  const catalog = await catalogOf(t, 'gate-catalog-outsider', ['space-a'])
  const { ours, remote } = await connect(t)
  seat(t, ours, ['space-b'])
  replicateOn(ours)

  t.is(await firstBlock(await mirrorOf(remote, catalog.key), 1500), null, 'the catalog does not reach it')
  t.ok(await firstBlock(await mirrorOf(remote, getProfileKey()), 5000), 'a core of no space does')
})

test('a refused ask is served once the peer is in the space, without a second ask', async (t) => {
  await freshPeer(t)
  const catalog = await catalogOf(t, 'gate-catalog-later-member', ['space-a'])
  const { ours, remote } = await connect(t)
  const peer = seat(t, ours, ['space-b'])
  replicateOn(ours)
  const mirror = await mirrorOf(remote, catalog.key)
  t.is(await firstBlock(mirror, 1500), null, 'precondition: refused while the peer is not in the space')

  peer.spaces.add('space-a')
  replicateOn(ours)
  t.ok(await firstBlock(mirror, 5000), 'the catalog it asked for is offered to it')
})

test('an ask made before admission is held to the same rule when the socket is admitted', async (t) => {
  await freshPeer(t)
  const catalog = await catalogOf(t, 'gate-catalog-early-ask', ['space-a'])
  const { ours, remote } = await connect(t)
  const mirror = await mirrorOf(remote, catalog.key)
  await settle()
  const peer = seat(t, ours, ['space-b'])

  t.ok(replicateOn(ours), 'the gated socket attaches')
  t.is(await firstBlock(mirror, 1500), null, 'the catalog asked for early is not offered to an outsider')
  peer.spaces.add('space-a')
  replicateOn(ours)
  t.ok(await firstBlock(mirror, 5000), 'and is once the peer is in the space')
})

test('a catalog we read is offered only where a member of its space is', async (t) => {
  await freshPeer(t)
  const { ours, remote } = await connect(t)
  const key = await heldByRemote(remote, 'gate-catalog-read')
  const peer = seat(t, ours, ['space-b'])
  replicateOn(ours)

  // Named before it is opened, as a catalog key is when it is resolved: the offer is decided the
  // moment the core turns downloading.
  claim(t, hcrypto.discoveryKey(key), ['space-a'])
  const reader = getStore().get({ key })
  t.teardown(() => reader.close())
  t.is(await firstBlock(reader, 1500), null, 'it is not offered on an outsider\'s socket')

  peer.spaces.add('space-a')
  replicateOn(ours)
  t.ok(await firstBlock(reader, 5000), 'and is once the peer is in the space')
})

test('a core two spaces name is served only to a peer in both', async (t) => {
  await freshPeer(t)
  const catalog = await catalogOf(t, 'gate-catalog-two-claims', ['space-a', 'space-b'])
  const { ours, remote } = await connect(t)
  const peer = seat(t, ours, ['space-a'])
  replicateOn(ours)
  const mirror = await mirrorOf(remote, catalog.key)
  t.is(await firstBlock(mirror, 1500), null, 'a member of one of them does not get it')

  peer.spaces.add('space-b')
  replicateOn(ours)
  t.ok(await firstBlock(mirror, 5000), 'a member of both does')
})

test('a catalog is not held or lent on a socket nobody was admitted on', async (t) => {
  await freshPeer(t)
  const catalog = await catalogOf(t, 'gate-catalog-held', ['space-a'])
  const { ours, remote } = await connect(t)
  const mirror = await mirrorOf(remote, catalog.key)
  await settle()
  const keyHex = b4a.toString(catalog.key, 'hex')

  t.absent(await holdPeerCore(ours, keyHex), 'holding it attaches nothing')
  await lendPeerCores(ours, [keyHex], scaled(500))
  t.is(await attachPeerCore(ours, keyHex), null, 'nor does reading it as a peer\'s own core')
  t.is(await firstBlock(mirror, 1500), null, 'and the remote reads nothing of it')
})

test('a peer taken out of a space gets no further catalog of it on the same socket', async (t) => {
  await freshPeer(t)
  const before = await catalogOf(t, 'gate-catalog-before-removal', ['space-a'])
  const after = await catalogOf(t, 'gate-catalog-after-removal', ['space-a'])
  const { ours, remote } = await connect(t)
  const peer = seat(t, ours, ['space-a', 'space-b'])
  replicateOn(ours)
  t.ok(await firstBlock(await mirrorOf(remote, before.key), 5000), 'precondition: a member reads a catalog of the space')

  detachPeerFromSpace(peer, 'space-a')
  t.is(await firstBlock(await mirrorOf(remote, after.key), 1500), null, 'a catalog asked for after the removal is refused')
})

const blockAt = (core, index, ms) => core.get(index, { timeout: scaled(ms) }).catch(() => null)

test('a peer taken out of a space stops receiving a catalog it was already reading', async (t) => {
  await freshPeer(t)
  const catalog = await catalogOf(t, 'gate-withdraw-served', ['space-a'])
  const kept = await catalogOf(t, 'gate-withdraw-kept', ['space-b'])
  const { ours, remote } = await connect(t)
  const peer = seat(t, ours, ['space-a', 'space-b'])
  replicateOn(ours)
  const mirror = await mirrorOf(remote, catalog.key)
  const keptMirror = await mirrorOf(remote, kept.key)
  const profile = await mirrorOf(remote, getProfileKey())
  t.ok(await firstBlock(mirror, 5000), 'precondition: the member reads the catalog')
  t.ok(await firstBlock(keptMirror, 5000), 'precondition: and one of the other space')
  t.ok(await firstBlock(profile, 5000), 'precondition: and our profile')

  detachPeerFromSpace(peer, 'space-a')
  withdrawOn(ours)
  await catalog.append('after')
  await kept.append('after')

  t.is(await blockAt(mirror, 1, 1500), null, 'a block appended after it does not reach the peer')
  t.is(mirror.length, 1, 'nor does the new length')
  t.ok(await blockAt(keptMirror, 1, 5000), 'a catalog of the space it is still in keeps flowing')
  t.ok(profile.peers.length > 0, 'as does a core of no space')
  t.absent(ours.destroying || ours.destroyed, 'and the socket stays open')

  peer.spaces.add('space-a')
  replicateOn(ours)
  t.ok(await blockAt(mirror, 1, 5000), 'back in the space, the peer reads the catalog again on the same socket')
})

test('a catalog we were reading from a peer stops when the peer is taken out of its space', async (t) => {
  await freshPeer(t)
  const { ours, remote } = await connect(t)
  const theirs = remote.store.get({ name: 'gate-withdraw-read' })
  await theirs.ready()
  await theirs.append('first')
  claim(t, theirs.discoveryKey, ['space-a'])
  const peer = seat(t, ours, ['space-a', 'space-b'])
  replicateOn(ours)
  const reader = getStore().get({ key: theirs.key })
  t.teardown(() => reader.close())
  t.ok(await firstBlock(reader, 5000), 'precondition: we read the peer\'s catalog')

  detachPeerFromSpace(peer, 'space-a')
  withdrawOn(ours)
  await theirs.append('second')
  t.is(await blockAt(reader, 1, 1500), null, 'what the peer appends afterwards is not fetched from it')
  t.is(reader.length, 1, 'nor its new length')
})

test('a core two spaces name is withdrawn when the peer leaves either of them', async (t) => {
  await freshPeer(t)
  const catalog = await catalogOf(t, 'gate-withdraw-two-claims', ['space-a', 'space-b'])
  const { ours, remote } = await connect(t)
  const peer = seat(t, ours, ['space-a', 'space-b'])
  replicateOn(ours)
  const mirror = await mirrorOf(remote, catalog.key)
  t.ok(await firstBlock(mirror, 5000), 'precondition: a member of both reads it')

  detachPeerFromSpace(peer, 'space-b')
  withdrawOn(ours)
  await catalog.append('after')
  t.is(await blockAt(mirror, 1, 1500), null, 'out of one of them, the peer gets nothing more of it')
})

test('withdrawing takes nothing off a socket whose peer lost no space', async (t) => {
  await freshPeer(t)
  const catalog = await catalogOf(t, 'gate-withdraw-nothing', ['space-a'])
  const { ours, remote } = await connect(t)
  seat(t, ours, ['space-a'])
  replicateOn(ours)
  const mirror = await mirrorOf(remote, catalog.key)
  t.ok(await firstBlock(mirror, 5000), 'precondition: the member reads the catalog')

  withdrawOn(ours)
  await catalog.append('after')
  t.ok(await blockAt(mirror, 1, 5000), 'the catalog keeps flowing')
})

// How many of these cores have an open channel on the socket: what the socket is being served.
function servedOn(socket, cores) {
  const open = new Set([...socket.userData].filter((channel) => channel.opened).map((channel) => channel.userData?.replicator))
  return cores.filter((core) => open.has(core.replicator)).length
}

test('fifty members in two spaces: each socket is served its spaces\' catalogs, and a removal withdraws one socket\'s', { timeout: scaled(120000) }, async (t) => {
  const MEMBERS = 50
  await freshPeer(t)
  const catalogs = { 'space-a': [], 'space-b': [] }
  for (let i = 0; i < MEMBERS; i++) {
    for (const spaceId of Object.keys(catalogs)) catalogs[spaceId].push(await catalogOf(t, `gate-scale-${spaceId}-${i}`, [spaceId]))
  }
  const { ours: first, remote } = await connect(t)
  const sockets = [first]
  while (sockets.length < MEMBERS) sockets.push(await link(t, remote))
  // The remote asks for every catalog on every socket, as a store that replicates everything does.
  for (const core of [...catalogs['space-a'], ...catalogs['space-b']]) await mirrorOf(remote, core.key)
  // Every member is in the first space, every second one also in the other.
  const inBoth = (i) => i % 2 === 0
  const peers = sockets.map((socket, i) => seat(t, socket, inBoth(i) ? ['space-a', 'space-b'] : ['space-a'], `member-${i}`))

  const served = (spaceId) => sockets.map((socket) => servedOn(socket, catalogs[spaceId]))
  const expected = (spaceId, without = -1) => sockets.map((_, i) => (spaceId === 'space-a' || (inBoth(i) && i !== without) ? MEMBERS : 0))
  const settled = (without) => until(() => ['space-a', 'space-b'].every((spaceId) => served(spaceId).join() === expected(spaceId, without).join()), 60000)

  const admitStart = Date.now()
  for (const socket of sockets) replicateOn(socket)
  const admitCalls = Date.now() - admitStart
  await settled()
  await settle()
  t.alike(served('space-a'), expected('space-a'), 'every socket is served every catalog of the space all are in')
  t.alike(served('space-b'), expected('space-b'), 'the other space\'s catalogs are served to its members\' sockets and to no other')
  t.comment(`admitting ${MEMBERS} sockets over ${MEMBERS * 2} catalogs: ${admitCalls} ms in the calls, ${Date.now() - admitStart} ms until every channel was open`)

  const removed = 2
  detachPeerFromSpace(peers[removed], 'space-b')
  const withdrawStart = Date.now()
  withdrawOn(sockets[removed])
  const withdrawCall = Date.now() - withdrawStart
  await settled(removed)
  await settle()
  t.alike(served('space-b'), expected('space-b', removed), 'the removed member\'s socket loses that space\'s catalogs, and only that socket')
  t.alike(served('space-a'), expected('space-a'), 'no socket loses a catalog of the space all are still in')
  t.absent(sockets.some((socket) => socket.destroying || socket.destroyed), 'and every socket stays open')
  t.comment(`withdrawing one space from one socket: ${withdrawCall} ms in the call`)
})
