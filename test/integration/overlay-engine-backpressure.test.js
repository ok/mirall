import test from 'brittle'
import c from 'compact-encoding'
import { OverlayProtocolV2 } from '../../src/shared/transfer/overlay/engine/protocol/protocol.js'
import { HyperOverlayV2 } from '../../src/shared/transfer/overlay/engine/overlay-v2.js'
import { createBandwidthLimiter } from '../../src/shared/transfer/bandwidth-limiter.js'
import * as m from '../../src/shared/transfer/overlay/engine/wire/messages.js'
import { SLOTS, isRetired } from '../../src/shared/transfer/overlay/engine/wire/slots.js'
import { peerRxBytes } from '../../src/shared/transfer/overlay/engine/protocol/transport-probe.js'
import { scaled } from '../helpers/bare-timing.js'
import { makeProtocol } from '../helpers/overlay-engine.js'
import { tmpStore, tmpDir, fs, path } from './overlay-engine-helpers.js'

// chunkData, mirall/handshake, and the Corestore replication that carries a peer's
// freshly shared folder all multiplex over ONE Noise stream. The seeder must stop
// piling chunkData onto a backpressured stream (protomux MAX_BACKLOG is Infinity),
// or a peer mid-download never sees a new share until the transfer pauses. These
// drive the chunkNeed handler directly with a peer whose stream reports backpressure.

const tick = () => new Promise((r) => setTimeout(r, 0))

function fakeTransfer(bytes) {
  return {
    // A fake descriptor is enough: readChunkAt resolves from the same buffer.
    openChunkSource: async () => 1,
    closeChunkSource: () => {},
    readChunkAt: async (_fd, off, len) => bytes.subarray(off, off + len),
    startReceive() { return { received: new Set() } },
    writeChunk() { return { ok: true } },
    finalize() { return { ok: true } },
    cancel() {}, pause() {},
  }
}

// send() always reports backpressure (returns false + marks the stream not-drained),
// so the seeder parks after every chunk; drain() clears it and fires 'drain'.
function backpressuredPeer() {
  const sent = []
  let drained = true
  const ls = { drain: [], close: [] }
  const stream = {
    on(ev, fn) { (ls[ev] ||= []).push(fn) },
    removeListener(ev, fn) { ls[ev] = (ls[ev] || []).filter((f) => f !== fn) },
    emit(ev, ...a) { for (const fn of [...(ls[ev] || [])]) fn(...a) },
  }
  const peer = {
    mux: { stream },
    channel: { closed: false, get drained() { return drained } },
    authorizedServe: new Map(),
    msgs: { chunkData: { send(m) { sent.push(m); drained = false; return false } } },
  }
  return {
    peer, sent,
    drain() { drained = true; stream.emit('drain') },
    closeChannel() { peer.channel.closed = true; stream.emit('close') },
  }
}

const map3 = () => [
  { hash: 'a', offset: 0, length: 4 },
  { hash: 'b', offset: 4, length: 4 },
  { hash: 'c', offset: 8, length: 4 },
]

// A protocol serving content hash 'abc' from a real file, with `chunkMap` as its stored map.
function servingProtocol(chunkMap, bytes, opts = {}, transfer = fakeTransfer(bytes)) {
  const file = path.join(tmpDir('bp-src'), 'abc.bin')
  fs.writeFileSync(file, bytes)
  return makeProtocol(transfer, {
    fileIndex: { getChunkMapByHash: async () => chunkMap },
    contentHashPaths: new Map([['abc', file]]),
    ...opts,
  })
}

// The grant a gated content request leaves behind, made through that request.
async function grant(proto, peer, from = null) {
  if (!peer.msgs.chunkHashes) peer.msgs.chunkHashes = { send() {} }
  await proto.serve.onContentRequest(peer, { contentHash: 'abc', from })
}

test('REGRESSION (FIX-1): seeder parks on backpressure and resumes on drain (no unbounded send)', async (t) => {
  const proto = servingProtocol(map3(), Buffer.alloc(12, 7))
  const { peer, sent, drain } = backpressuredPeer()
  await grant(proto, peer)

  const p = proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [0, 1, 2] })
  await tick()
  t.is(sent.length, 1, 'sent only the first chunk, then parked on backpressure (NOT all 3)')
  drain(); await tick()
  t.is(sent.length, 2, 'resumed and sent the second chunk after drain')
  drain(); await tick()
  t.is(sent.length, 3, 'sent the third chunk after the next drain')
  await p
  t.pass('serve loop completed')
})

// REGRESSION: a later chunkNeed was served while an earlier one was parked on backpressure. A
// downloader asks for a window of chunks once, then one chunk per arrival; those single-chunk loops
// kept the stream full, so the window's tail was served last and the receiver's in-order hash
// stalled on it until the whole file had arrived.
const map4 = () => [...map3(), { hash: 'd', offset: 12, length: 4 }]

test('REGRESSION: chunk requests from one peer are served in the order they were asked', async (t) => {
  const proto = servingProtocol(map4(), Buffer.alloc(16, 7))
  const { peer, sent, drain } = backpressuredPeer()
  await grant(proto, peer)

  const first = proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [0, 1, 2] })
  await tick()
  t.alike(sent.map((m) => m.index), [0], 'the window started, then parked on backpressure')
  const second = proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [3] })
  await tick()
  t.alike(sent.map((m) => m.index), [0], 'the later request waits behind the parked one')
  for (let i = 0; i < 3; i++) { drain(); await tick() }
  await Promise.all([first, second])
  t.alike(sent.map((m) => m.index), [0, 1, 2, 3], 'every chunk went out in request order')
})

test('a request that finds the stream backpressured waits for it to drain before its first chunk', async (t) => {
  const proto = servingProtocol(map3(), Buffer.alloc(12, 7))
  const { peer, sent, drain } = backpressuredPeer()
  await grant(proto, peer)
  await proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [0] })
  t.is(sent.length, 1, 'a single chunk on a drained stream goes at once and fills it')
  const next = proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [1] })
  await tick()
  t.is(sent.length, 1, 'the next request does not pile onto the full stream')
  drain(); await next
  t.is(sent.length, 2, 'it is sent once the stream drains')
})

test('FIX-1: a drained stream sends the whole batch in one pass (fast-path unchanged)', async (t) => {
  const proto = servingProtocol(map3(), Buffer.alloc(12, 7))
  const sent = []
  const peer = {
    mux: { stream: { on() {}, removeListener() {}, emit() {} } },
    channel: { closed: false, drained: true },
    authorizedServe: new Map(),
    msgs: { chunkData: { send(m) { sent.push(m); return true } } },
  }
  await grant(proto, peer)
  await proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [0, 1, 2] })
  t.is(sent.length, 3, 'all chunks flushed when the stream is not backpressured')
})

test('FIX-1: a channel that closes while parked stops the serve loop (no send after close)', async (t) => {
  const proto = servingProtocol(map3(), Buffer.alloc(12, 7))
  const { peer, sent, closeChannel } = backpressuredPeer()
  await grant(proto, peer)
  const p = proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [0, 1, 2] })
  await tick()
  t.is(sent.length, 1, 'first chunk sent, then parked')
  closeChannel(); await p
  t.is(sent.length, 1, 'no further chunks sent after the channel closed mid-transfer')
})

test('FIX-1: per-chunk serve telemetry still fires before the backpressure wait', async (t) => {
  const served = []
  const proto = servingProtocol(map3(), Buffer.alloc(12, 7), {
    onChunkServe: (info) => served.push(info.index),
  })
  const { peer, drain } = backpressuredPeer()
  await grant(proto, peer)
  const p = proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [0, 1, 2] })
  await tick(); drain(); await tick(); drain(); await tick()
  await p
  t.alike(served, [0, 1, 2], 'onChunkServe fired once per chunk despite the parking')
})

test('_onChunkNeed skips a chunk whose read returns null and serves the rest', async (t) => {
  const transfer = fakeTransfer(Buffer.alloc(12, 7))
  // The serve loop reads through readChunkAt on the session fd.
  transfer.readChunkAt = async (_fd, off) => (off === 4 ? null : Buffer.alloc(4, 7)) // index 1 unreadable
  const proto = servingProtocol(map3(), Buffer.alloc(12, 7), {}, transfer)
  const sent = []
  const peer = {
    mux: { stream: { on() {}, removeListener() {}, emit() {} } },
    channel: { closed: false, drained: true },
    authorizedServe: new Map(),
    msgs: { chunkData: { send(m) { sent.push(m.index); return true } } },
  }
  await grant(proto, peer)
  await proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [0, 1, 2] })
  t.alike(sent, [0, 2], 'the null chunk (index 1) is skipped; 0 and 2 still served')
})

// --- upload cap -------------------------------------------------------------
// The serve side of the bandwidth limiter, which no unit test can reach: `_onChunkNeed` is
// where take() is awaited, where an aborted wait must stop the send, and where one handle is
// shared by every concurrent serve loop for a peer.

const KB = 1024

function drainedPeer() {
  const sent = []
  const peer = {
    mux: { stream: { on() {}, removeListener() {}, emit() {} } },
    channel: { closed: false, drained: true },
    authorizedServe: new Map(),
    uploadStream: null,
    msgs: { chunkData: { send(m) { sent.push(m); return true } } },
  }
  return { peer, sent }
}

const bigMap = (n, len) => Array.from({ length: n }, (_, i) => ({ hash: 'h' + i, offset: i * len, length: len }))

test('upload cap: the serve loop is paced by the cap rather than flushing the batch', async (t) => {
  const LEN = 16 * KB
  const map = bigMap(8, LEN)
  const limiter = createBandwidthLimiter(() => 32 * KB)   // 2 chunks/second
  const proto = servingProtocol(map, Buffer.alloc(8 * LEN, 7), {
    uploadLimiter: limiter,
  })
  const { peer, sent } = drainedPeer()
  await grant(proto, peer)

  const p = proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [0, 1, 2, 3, 4, 5, 6, 7] })
  await new Promise((r) => setTimeout(r, 600))
  const early = sent.length
  t.ok(early > 0, `some chunks went out (${early})`)
  t.ok(early < 8, `but the batch was paced, not flushed (${early}/8 after 600ms at 32 KB/s)`)

  limiter.destroy()   // releases the parked wait so the loop can finish
  await p
  t.pass('the serve loop unwinds cleanly')
})

// REGRESSION (FIX-BW6): protomux does not serialise its async onmessage handlers, so two
// chunkNeed messages for ONE peer run concurrently against that peer's single upload handle.
// Overwriting the handle's pending request threw out of the limiter's pump and killed the
// worker; the handle now serialises them.
test('REGRESSION (FIX-BW6): concurrent serve loops on one peer do not corrupt the handle', async (t) => {
  const LEN = 4 * KB
  const map = bigMap(6, LEN)
  const limiter = createBandwidthLimiter(() => 64 * KB)
  const proto = servingProtocol(map, Buffer.alloc(6 * LEN, 7), {
    uploadLimiter: limiter,
  })
  const { peer, sent } = drainedPeer()
  await grant(proto, peer)

  // Corruption showed up as a throw out of the limiter's pump, which strands both loops —
  // so "every chunk arrived and both awaits resolved" is the assertion that catches it.
  await Promise.all([
    proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [0, 1, 2] }),
    proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [3, 4, 5] }),
  ])
  limiter.destroy()

  t.is(sent.length, 6, 'both serve loops delivered their whole batch')
  t.alike(sent.map((m) => m.index).sort((a, b) => a - b), [0, 1, 2, 3, 4, 5], 'no chunk lost or duplicated')
})

// A take() that resolves 0 means the wait was aborted; sending anyway would put unmetered
// bytes on a channel that is very likely gone.
test('upload cap: an aborted wait stops the serve loop instead of sending unpaid bytes', async (t) => {
  const LEN = 64 * KB
  const map = bigMap(4, LEN)
  const limiter = createBandwidthLimiter(() => 32 * KB)   // one chunk is 2s of budget
  const proto = servingProtocol(map, Buffer.alloc(4 * LEN, 7), {
    uploadLimiter: limiter,
  })
  const { peer, sent } = drainedPeer()
  await grant(proto, peer)

  const p = proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [0, 1, 2, 3] })
  await new Promise((r) => setTimeout(r, 100))
  const before = sent.length
  limiter.destroy()                                        // abort the parked wait
  await p
  await new Promise((r) => setTimeout(r, 50))
  t.is(sent.length, before, 'nothing was sent after the wait was aborted')
})

// --- keep-alive while parked on the upload cap (FIX-BW9) --------------------
// A serve loop waiting on take() puts NOTHING on the wire, so once the wait exceeds the
// downloader's no-progress watchdog (30s), a healthy capped holder is indistinguishable from
// a wedged one and the downloader aborts a transfer that was merely paced. Message 14 is the
// only thing that separates them.

test('REGRESSION (FIX-BW9): a serve loop parked on the upload cap sends keep-alives', async (t) => {
  const LEN = 64 * KB
  const map = bigMap(4, LEN)
  const limiter = createBandwidthLimiter(() => 32 * KB)   // one chunk costs 2s: a long park
  const proto = servingProtocol(map, Buffer.alloc(4 * LEN, 7), {
    uploadLimiter: limiter,
    keepAliveInterval: 50,
  })
  const { peer, sent } = drainedPeer()
  await grant(proto, peer)
  const alive = []
  peer.msgs.keepAlive = { send: (m) => alive.push(m) }

  const p = proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [0, 1, 2, 3] })
  await new Promise((r) => setTimeout(r, 400))
  t.ok(alive.length >= 3, `the holder announced itself while parked (${alive.length} keep-alive(s))`)
  t.is(alive[0].contentHash, 'abc', 'addressed to the content being served')
  t.ok(alive.every((m) => typeof m.index === 'number'), 'each names the chunk being paid for')
  t.ok(sent.length < 4, `and the batch really was still paced (${sent.length}/4 sent)`)

  limiter.destroy()
  await p
  const settled = alive.length
  await new Promise((r) => setTimeout(r, 200))
  t.is(alive.length, settled, 'the keep-alive timer is cleared once the loop unwinds')
})

// A cap that is never actually WAITED on must stay silent — the announcement exists for the
// wait, not for the cap. (An unlimited cap proves nothing here: `_onChunkNeed` short-circuits on
// `isUnlimited()` before the keep-alive code is reached, so that version of this test passed
// even with `_takeWithKeepAlive` deleted outright.)
test('FIX-BW9: chunks paid for without waiting send no keep-alives', async (t) => {
  const LEN = 4 * KB
  const map = bigMap(3, LEN)
  const limiter = createBandwidthLimiter(() => 8 * 1024 * KB)   // capped, but 8 MB/s: no wait
  // Far above any stall of the limiter's own pacing timer on a busy machine: a keep-alive here can
  // only come from an interval that outlived the batch.
  const interval = scaled(500)
  const proto = servingProtocol(map, Buffer.alloc(3 * LEN, 7), {
    uploadLimiter: limiter,
    keepAliveInterval: interval,
  })
  const { peer, sent } = drainedPeer()
  await grant(proto, peer)
  const alive = []
  peer.msgs.keepAlive = { send: (m) => alive.push(m) }

  await proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [0, 1, 2] })
  await new Promise((r) => setTimeout(r, interval + 100))   // past the first tick of a leftover interval
  limiter.destroy()

  t.is(sent.length, 3, 'the batch went out under the cap without ever parking')
  t.is(alive.length, 0, 'so nothing was announced, and no interval was left running')
})

test('FIX-BW9: a peer that predates message 14 is served exactly as before', async (t) => {
  const LEN = 16 * KB
  const map = bigMap(2, LEN)
  const limiter = createBandwidthLimiter(() => 64 * KB)
  const proto = servingProtocol(map, Buffer.alloc(2 * LEN, 7), {
    uploadLimiter: limiter,
    keepAliveInterval: 10,
  })
  const { peer, sent } = drainedPeer()   // no peer.msgs.keepAlive: an older overlay peer
  await grant(proto, peer)

  await proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [0, 1] })
  limiter.destroy()
  t.is(sent.length, 2, 'the serve loop still delivers the batch, with no slot-14 send attempted')
})

// protomux routes a frame by the POSITION its message was registered at, so ids 0-14 are the wire
// contract with every released peer: v1.8.0 through v1.11.2 register these fifteen, in this order.
// Removing or inserting a slot shifts every later id and mis-routes chunkNeed/chunkData between
// versions; a round-trip test cannot see that, so the order is pinned by name and by codec.
const WIRE_ORDER = [
  'syncState', 'fileOffer', 'fileRequest', 'chunkHashes', 'chunkNeed', 'chunkData', 'chunkCancel',
  'transferComplete', 'conflict', 'treeRequest', 'treeResponse', 'contentRequest', 'transferControl',
  'transferProgress', 'keepAlive',
]
const RETIRED = new Set(['syncState', 'fileOffer', 'fileRequest', 'chunkCancel', 'transferComplete', 'conflict', 'treeRequest', 'treeResponse'])

function registeredEncodings(proto) {
  const encodings = []
  const fakeMux = {
    stream: { on() {}, removeListener() {}, emit() {} },
    createChannel: () => ({ addMessage(opts = {}) { encodings.push(opts.encoding); return { send() {} } }, open() {} }),
  }
  proto.attach(fakeMux)
  return encodings
}

test('FIX-BW9: keep-alive is registered last, leaving every existing message id fixed', (t) => {
  const encodings = registeredEncodings(makeProtocol(fakeTransfer(Buffer.alloc(12, 7))))
  t.is(encodings.length, WIRE_ORDER.length, 'ids 0-14, no more, no fewer')
  t.is(encodings[14], m.keepAlive, 'keep-alive took slot 14')
})

test('each slot id carries the released message, or is retired in place', (t) => {
  const encodings = registeredEncodings(makeProtocol(fakeTransfer(Buffer.alloc(12, 7))))
  WIRE_ORDER.forEach((name, id) => {
    const want = RETIRED.has(name) ? c.raw : m[name]
    t.is(encodings[id], want, `id ${id} = ${name}${RETIRED.has(name) ? ' (retired: no codec, no handler)' : ''}`)
  })
})

test('the exported slot table is the wire order', (t) => {
  const { handlers } = makeProtocol(fakeTransfer(Buffer.alloc(12, 7)))
  t.alike(SLOTS.map((s) => s.name), WIRE_ORDER)
  t.alike(SLOTS.filter(isRetired).map((s) => s.name), [...RETIRED])
  for (const { name } of SLOTS.filter((s) => !isRetired(s))) t.is(typeof handlers[name], 'function', name + ' has a handler')
  t.alike(Object.keys(handlers).sort(), SLOTS.filter((s) => !isRetired(s)).map((s) => s.name).sort(), 'and no retired slot has one')
})

test('the engine refuses to exist without a serve authorizer', (t) => {
  t.exception.all(() => new OverlayProtocolV2({}, {}), /serveAuthorizer is required/)
  t.exception.all(() => new HyperOverlayV2(tmpStore('no-auth'), {}), /serveAuthorizer is required/)
})

// A keep-alive names a content hash, so it is an outbound content frame like any other and must
// stop the instant the grant does. Left ungated it tells a peer whose membership was just
// revoked that we hold and are actively serving that hash — the membership oracle the serve gate
// exists to deny — and holds its watchdog open instead of letting the fetch fail promptly.
test('REGRESSION (FIX-BW9): revoking a serve grant mid-park stops the keep-alives', async (t) => {
  const LEN = 64 * KB
  const map = bigMap(4, LEN)
  const limiter = createBandwidthLimiter(() => 32 * KB)      // 2s per chunk: a long park
  const proto = servingProtocol(map, Buffer.alloc(4 * LEN, 7), {
    uploadLimiter: limiter,
    keepAliveInterval: 30,
  })
  const { peer } = drainedPeer()
  const alive = []
  peer.msgs.keepAlive = { send: (m) => alive.push(m) }
  await grant(proto, peer, 'them')
  proto.channel.adoptForTests(peer.mux, peer)   // revokeServes walks the attached peers, not the passed one

  const p = proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [0, 1, 2, 3] })
  await new Promise((r) => setTimeout(r, 150))
  t.ok(alive.length > 0, `announcing while the grant stands (${alive.length})`)

  proto.revokeServes(() => true)             // member removed / space left, mid-park
  const atRevoke = alive.length
  await new Promise((r) => setTimeout(r, 200))
  t.is(alive.length, atRevoke, 'not one frame after the grant was revoked')

  limiter.destroy()
  await p
})

// --- the drain wait (FIX-BW10) ----------------------------------------------
// A flat deadline cannot tell a slow flush from a wedged one: one 4 MiB tier-3 chunk is 33.6s of
// wire time at 1 Mbit/s, so any budget short enough to catch a wedge abandons a healthy slow
// send — the same mistake the receiver's watchdog made, measuring an outcome (has it drained?)
// instead of liveness (is it moving?). The wait now re-arms while the peer's transport is still
// putting bytes out.

// A peer whose stream fills on the first chunk and never drains, whose TX counter is whatever
// `tx()` says.
function transmittingPeer(tx) {
  const sent = []
  let drained = true
  const ls = { drain: [], close: [] }
  const stream = {
    rawStream: { get bytesTransmitted() { return tx() } },
    on(ev, fn) { (ls[ev] ||= []).push(fn) },
    removeListener(ev, fn) { ls[ev] = (ls[ev] || []).filter((f) => f !== fn) },
    emit(ev, ...a) { for (const fn of [...(ls[ev] || [])]) fn(...a) },
  }
  const peer = {
    mux: { stream },
    channel: { closed: false, get drained() { return drained } },
    authorizedServe: new Map(),
    msgs: { chunkData: { send(m) { sent.push(m); drained = false; return false } } },
  }
  return { peer, sent, close() { peer.channel.closed = true; stream.emit('close') } }
}

test('REGRESSION (FIX-BW10): a serve loop keeps waiting while bytes are still leaving', async (t) => {
  let tx = 0
  const ticker = setInterval(() => { tx += 64 * KB }, 20)   // a slow flush, still moving
  const proto = servingProtocol(map3(), Buffer.alloc(12, 7), {
    drainNoProgress: 100,
  })
  const { peer, sent, close } = transmittingPeer(() => tx)
  await grant(proto, peer)
  let settled = false
  const p = proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [0, 1, 2] }).then(() => { settled = true })

  await new Promise((r) => setTimeout(r, 600))             // six no-progress windows
  t.is(settled, false, 'still parked — the flush is slow, not wedged')
  t.is(sent.length, 1, 'and it has not piled more onto the backpressured stream')

  clearInterval(ticker)
  close()
  await p
  t.pass('the loop unwinds once the channel goes')
})

test('REGRESSION (FIX-BW10): a serve loop abandons a stream that stops transmitting', async (t) => {
  const proto = servingProtocol(map3(), Buffer.alloc(12, 7), {
    drainNoProgress: 100,
  })
  const { peer, sent } = transmittingPeer(() => 4096)      // frozen: nothing is going out
  await grant(proto, peer)
  const startedAt = Date.now()

  await proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [0, 1, 2] })
  const took = Date.now() - startedAt

  t.is(sent.length, 1, 'one chunk went out, then it parked')
  t.ok(took >= 100, 'it waited a no-progress window')
  t.ok(took < scaled(2000), `then gave up rather than hanging (${took}ms)`)
})

test('FIX-BW10: with no TX counter the wait falls back to a flat flush budget', async (t) => {
  const proto = servingProtocol(map3(), Buffer.alloc(12, 7), {
    drainTimeout: 120,
    drainNoProgress: 10,   // would fire far sooner if it were used
  })
  const { peer, sent } = backpressuredPeer()               // a stream with no rawStream at all
  await grant(proto, peer)
  const startedAt = Date.now()

  await proto.serve.onChunkNeed(peer, { path: 'content:abc', indices: [0, 1, 2] })
  const took = Date.now() - startedAt

  t.is(sent.length, 1, 'parked after the first chunk')
  t.ok(took >= 120, `waited the flat budget, not the no-progress window (${took}ms)`)
})

// A frame-granular counter is blind for the whole time one large frame is in flight — measured:
// over the 2s a 4 MiB frame spent on a shaped wire, rawStream.bytesReceived advanced in all ten
// samples while rawBytesRead stayed at zero until the last packet landed. That is the case the
// downloader's watchdog has to see through, so the packet counter is preferred.
test('FIX-BW10: the transport probe prefers the packet counter, then the socket, then frames', (t) => {
  const withRaw = (rawStream) => ({ mux: { stream: { rawStream, rawBytesRead: 7 } } })

  t.is(peerRxBytes(withRaw({ bytesReceived: 42, bytesRead: 9 })), 42, 'udx packet counter wins')
  t.is(peerRxBytes(withRaw({ bytesRead: 9 })), 9, 'then a TCP socket counter')
  t.is(peerRxBytes(withRaw(null)), 7, 'then the per-frame counter')
  t.is(peerRxBytes({ mux: { stream: {} } }), null, 'nothing measurable reads as null, not 0')
  t.is(peerRxBytes(undefined), null, 'and a missing peer is not a throw')
})

// Both halves can be green in isolation while the fix is inert in production, because nothing
// else connects them: fetchContent is the only place a scheduler is built.
test('FIX-BW10: fetchContent wires the transport probe into the scheduler', async (t) => {
  const proto = makeProtocol(fakeTransfer(Buffer.alloc(12, 7)))
  const peer = {
    mux: { stream: { rawStream: { bytesReceived: 1234 } } },
    msgs: { contentRequest: { send() {} } },
    askedFor: new Set(),
  }
  const fetch = proto.fetchContent('abc', [peer], { destPath: '/disk/abc' })
  fetch.catch(() => {})
  const sched = proto.fetches.get('abc')?.sched

  t.ok(sched, 'the fetch created a scheduler')
  t.is(sched.liveness.rx(peer), 1234, "and it reads that peer's transport counter")

  sched.cancel()
  await t.exception(fetch, /cancelled/)
})
