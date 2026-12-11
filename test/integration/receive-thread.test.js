// A receive checked on its hash thread against the same receive on the worker thread: the same
// chunks accepted and refused with the same errors, the same partial file, journal and outcome.
import test from 'brittle'
import { tmpStore, tmpDir, fs, path } from './overlay-engine-helpers.js'
import { FileIndex } from '../../src/shared/transfer/overlay/engine/store/file-index.js'
import { TransferManager } from '../../src/shared/transfer/overlay/engine/transfer/transfer-manager.js'
import { hostReadBlock } from '../../src/shared/transfer/overlay/engine/transfer/prepare.js'
import { journalPathFor } from '../../src/shared/transfer/overlay/engine/transfer/journal.js'
import { createReceiveThread, ARENA_BYTES_DEFAULT } from '../../src/shared/transfer/overlay/engine/transfer/receive-thread.js'
import { hashChunk, createStreamingHasher } from '../../src/shared/transfer/overlay/engine/chunker.js'

const BLOCK = hostReadBlock()
const STOPPING_ENTRY = new URL('../fixtures/receive-thread/stops-after-three.js', import.meta.url).href

function randomBytes(size) {
  const data = Buffer.alloc(size)
  let x = (size * 2654435761) | 1
  for (let i = 0; i + 4 <= size; i += 4) {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5
    data.writeInt32LE(x, i)
  }
  return data
}

async function prepared(t, size) {
  const index = new FileIndex(tmpStore('receive-thread'))
  await index.ready()
  const source = path.join(tmpDir('receive-thread-src'), 'source.bin')
  const data = randomBytes(size)
  fs.writeFileSync(source, data)
  const maker = new TransferManager(index, { hashThreads: false })
  const file = await maker.prepareFile(source)
  return { data, meta: { size, chunks: file.chunks, contentHash: file.contentHash } }
}

function manager(t, opts) {
  const unavailable = []
  const dir = tmpDir('receive-thread')
  const transfer = new TransferManager(null, {
    journalDir: path.join(dir, 'journals'),
    hashThreads: false,
    onReceiveThreadUnavailable: (u) => unavailable.push(u),
    ...opts,
  })
  t.teardown(() => transfer.close())
  return { transfer, target: path.join(dir, 'received.bin'), journalDir: path.join(dir, 'journals'), unavailable }
}

const bytesOf = (data, chunk) => data.subarray(chunk.offset, chunk.offset + chunk.length)

// A seeded shuffle, so both sides of a comparison see chunks in the same out-of-order sequence.
function shuffled(n, seed) {
  const order = Array.from({ length: n }, (_, i) => i)
  let x = seed
  for (let i = n - 1; i > 0; i--) {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    const j = x % (i + 1)
    ;[order[i], order[j]] = [order[j], order[i]]
  }
  return order
}

// The journal names the partial's path, which differs between the two managers; what a resume
// reads from it is compared instead.
function journalFacts(transfer, journalDir, target, meta) {
  const file = journalPathFor(journalDir, target)
  if (!fs.existsSync(file)) return null
  const j = transfer._resumeState(file, target + transfer._partialSuffix, meta, () => false)
  return { received: [...j.received].sort((a, b) => a - b), hashFrontier: j.hashFrontier, hasher: j.hasher?.snapshot().state.toString('hex') }
}

// Drives one receive through a script of deliveries and reports everything observable about it.
async function receive(t, opts, { data, meta }, script) {
  const { transfer, target, journalDir, unavailable } = manager(t, opts)
  const state = await transfer.startReceive(target, meta)
  const results = await script({
    transfer,
    target,
    deliver: (i, bytes = meta.chunks[i] ? bytesOf(data, meta.chunks[i]) : Buffer.alloc(8)) => transfer.writeChunk(target, i, bytes),
  })
  const usedThread = unavailable.length === 0 && state.thread !== null
  return { transfer, target, journalDir, state, results, unavailable, usedThread }
}

async function outcome(run, meta, end) {
  const { transfer, target, journalDir } = run
  const partial = target + transfer._partialSuffix
  const facts = {}
  if (end === 'pause') {
    await transfer.pause(target)
    facts.partial = hashChunk(fs.readFileSync(partial))
    facts.journal = journalFacts(transfer, journalDir, target, meta)
  } else {
    facts.finalize = await transfer.finalize(target)
    facts.file = fs.existsSync(target) ? hashChunk(fs.readFileSync(target)) : null
    facts.partialLeft = fs.existsSync(partial)
  }
  return facts
}

const THREADED = { receiveThread: true }
const UNTHREADED = { receiveThread: false }

test('a threaded receive equals the worker-thread receive: in order, out of order, with bad chunks', async (t) => {
  const file = await prepared(t, 3 * BLOCK + 4097)
  const { meta, data } = file
  t.ok(meta.chunks.length > 8, 'enough chunks to mix')
  const order = shuffled(meta.chunks.length, 7)
  const wrong = Buffer.from(bytesOf(data, meta.chunks[order[2]]))
  wrong[0] ^= 0xff
  const short = bytesOf(data, meta.chunks[order[3]]).subarray(1)

  const script = async ({ deliver }) => {
    const results = []
    results.push(await deliver(order[2], wrong))
    results.push(await deliver(order[3], short))
    results.push(await deliver(-1))
    results.push(await deliver(meta.chunks.length))
    // Several at once, as a burst of frames arrives: none waits for another's answer.
    results.push(...await Promise.all(order.slice(0, 6).map((i) => deliver(i))))
    for (const i of order.slice(6)) results.push(await deliver(i))
    results.push(await deliver(order[0]))
    return results
  }
  const plain = await receive(t, UNTHREADED, file, script)
  const threaded = await receive(t, THREADED, file, script)
  t.ok(threaded.usedThread, 'the threaded receive went through the thread')
  t.is(plain.state.thread, null)
  t.alike(threaded.results, plain.results, 'every delivery has the same result, with the same error text')
  t.ok(plain.results[0].error.startsWith('hash mismatch') && !plain.results[0].code, 'a bad chunk is refused without a code')
  t.ok(plain.results[1].error.startsWith('hash mismatch') || plain.results[1].error.startsWith('length mismatch'))
  t.alike(await outcome(threaded, meta, 'finalize'), await outcome(plain, meta, 'finalize'), 'the same finished file')
  t.is(fs.readFileSync(threaded.target).equals(data), true, 'and it is the file that was sent')
  t.is(threaded.state.stats.hashMs, 0, 'no chunk was hashed on the worker thread')
})

test('paused part-way, a threaded receive leaves the same partial and the same journal', async (t) => {
  const file = await prepared(t, 2 * BLOCK + 123)
  const { meta } = file
  const order = shuffled(meta.chunks.length, 3).slice(0, Math.floor(meta.chunks.length * 0.6))
  // The first chunks in file order too, so the content hash has a prefix to cover.
  const some = [...new Set([0, 1, 2, ...order])]
  const script = async ({ deliver }) => Promise.all(some.map((i) => deliver(i)))
  const plain = await receive(t, UNTHREADED, file, script)
  const threaded = await receive(t, THREADED, file, script)
  t.ok(threaded.usedThread)
  const a = await outcome(threaded, meta, 'pause')
  const b = await outcome(plain, meta, 'pause')
  t.ok(b.journal && b.journal.hashFrontier >= 3, 'the journal covers the contiguous prefix')
  t.alike(a, b, 'partial bytes, received set, hash frontier and hash state are the same')

  // The paused threaded receive resumes from its journal and finishes on either path.
  const resumed = await threaded.transfer.startReceive(threaded.target, meta)
  t.is(resumed.received.size, some.length, 'resumed without re-reading')
  for (let i = 0; i < meta.chunks.length; i++) {
    if (!resumed.received.has(i)) t.ok((await threaded.transfer.writeChunk(threaded.target, i, bytesOf(file.data, meta.chunks[i]))).ok)
  }
  t.alike(await threaded.transfer.finalize(threaded.target), { ok: true })
})

test('a wrong content hash ends the same way on both paths', async (t) => {
  const file = await prepared(t, BLOCK + 1)
  const meta = { ...file.meta, contentHash: 'f'.repeat(64) }
  const script = async ({ deliver }) => { for (let i = 0; i < meta.chunks.length; i++) await deliver(i) }
  const plain = await receive(t, UNTHREADED, { ...file, meta }, script)
  const threaded = await receive(t, THREADED, { ...file, meta }, script)
  const a = await outcome(threaded, meta, 'finalize')
  t.alike(a, await outcome(plain, meta, 'finalize'))
  t.is(a.finalize.code, 'EHASHMISMATCH')
  t.is(a.partialLeft, false, 'the corrupt partial is gone')
})

test('a file smaller than one read block stays on the worker thread', async (t) => {
  const file = await prepared(t, BLOCK - 1)
  const run = await receive(t, THREADED, file, async ({ deliver }) => {
    const results = []
    for (let i = 0; i < file.meta.chunks.length; i++) results.push(deliver(i))
    return results
  })
  t.is(run.state.thread, null)
  t.ok(run.results.every((r) => r.ok === true), 'every result is there at once, not a promise')
  t.alike(await run.transfer.finalize(run.target), { ok: true })
})

test('a chunk checked while the receive was cancelled or handed elsewhere is not written', async (t) => {
  const file = await prepared(t, 2 * BLOCK)
  const { meta, data } = file
  const { transfer, target } = manager(t, THREADED)
  const state = await transfer.startReceive(target, meta)
  const late = transfer.writeChunk(target, 0, bytesOf(data, meta.chunks[0]), { stillAwaited: () => false })
  const closed = transfer.writeChunk(target, 1, bytesOf(data, meta.chunks[1]))
  t.ok(typeof late.then === 'function' && typeof closed.then === 'function', 'both went to the thread')
  t.alike(await late, { ok: false, dropped: true }, 'nobody waits for it any more')
  t.is(state.received.size, 0, 'and it was not counted')
  const pending = transfer.writeChunk(target, 2, bytesOf(data, meta.chunks[2]))
  transfer.cancel(target)
  t.alike(await pending, { ok: false, error: 'transfer closed' }, 'cancel did not wait for it; its answer is discarded')
  t.absent(fs.existsSync(target + transfer._partialSuffix), 'the partial is gone')
  t.is(transfer._receiveThread.heldBytes, 0, 'and nothing is left in the arena')
  await closed
})

test('a receive thread that stops mid-file: the receive finishes on the worker thread, refetching nothing', async (t) => {
  const file = await prepared(t, 3 * BLOCK)
  const { meta } = file
  const script = async ({ deliver }) => {
    const results = await Promise.all(meta.chunks.map((_, i) => deliver(i)))
    return results
  }
  const run = await receive(t, { ...THREADED, receiveThreadEntry: STOPPING_ENTRY }, file, script)
  t.ok(run.results.every((r) => r.ok === true), 'every chunk was accepted on its first delivery')
  t.ok(run.unavailable.length >= 1, 'the stop was reported')
  t.ok(run.state.stats.hashMs >= 0)
  t.alike(await run.transfer.finalize(run.target), { ok: true }, 'the content hash still matches')
  t.is(fs.readFileSync(run.target).equals(file.data), true)
  t.ok(run.unavailable.some((u) => u.retry === false), 'after its restarts are used up it is not started again')
})

test('a full arena never holds a receive up: the chunk is checked on the worker thread', async (t) => {
  const thread = createReceiveThread({ arenaBytes: 128 * 1024 })
  t.teardown(() => thread.close())
  const a = thread.hold(Buffer.alloc(100 * 1024, 1))
  t.ok(a, 'the first chunk has room')
  t.is(thread.hold(Buffer.alloc(100 * 1024, 2)), null, 'the second does not, and gets no region')
  t.is(await thread.hash(a), hashChunk(Buffer.alloc(100 * 1024, 1)))
  const start = createStreamingHasher({ size: 100 * 1024 })
  const fed = await thread.feed(a, start.snapshot())
  start.update(Buffer.alloc(100 * 1024, 1))
  t.alike(fed.state, start.snapshot().state, 'the content hash advanced on the thread equals the one advanced here')
  thread.release(a)
  t.is(thread.heldBytes, 0)
  t.ok(thread.hold(Buffer.alloc(100 * 1024, 3)), 'room again once released')
  t.is(thread.hold(Buffer.alloc(ARENA_BYTES_DEFAULT + 1)), null, 'a chunk larger than the arena is never held')
})
