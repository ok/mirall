// Measures a receive checked on its hash thread against the same receive on the worker thread:
// how long the worker thread is held inside the receive per gigabyte, and that both end with the
// same file. This is the per-platform check a platform passes before it joins
// RECEIVE_THREAD_PLATFORMS (overlay-instance.js). No network: chunks are read from a fixture and
// delivered as fast as the receive takes them, sixteen in flight, like one holder's window.
//
//   bare scripts/bench-receive-thread.mjs [sizeMB=1024] [reps=3]
//
// On the Bare a release ships, start it as bench-prepare-threads.mjs describes. The fixture stays
// at <tmpdir>/mirall-bench-receive-<sizeMB>.bin between runs.
//
// workerMs is the time the worker thread spent inside writeChunk: the hashing, the compare and the
// write when unthreaded; the copy into shared memory and, on the answer, the compare and the write
// when threaded. hashMs is chunk hashing on the worker thread; readbacks are content-hash steps
// that fell back to reading the file on the worker thread.
import fs from 'bare-fs'
import os from 'bare-os'
import path from 'bare-path'
import Corestore from 'corestore'
import { FileIndex } from '../src/shared/transfer/overlay/engine/store/file-index.js'
import { TransferManager } from '../src/shared/transfer/overlay/engine/transfer/transfer-manager.js'

const sizeMB = Number(Bare.argv[2] || 1024)
const reps = Number(Bare.argv[3] || 3)
const sizeBytes = sizeMB * 1024 * 1024
const IN_FLIGHT = 16
const filePath = path.join(os.tmpdir(), `mirall-bench-receive-${sizeMB}.bin`)
const workDir = path.join(os.tmpdir(), `mirall-bench-receive-${Date.now()}`)

function ensureFixture() {
  try { if (fs.statSync(filePath).size === sizeBytes) return } catch {}
  const fill = Buffer.allocUnsafe(1024 * 1024)
  let x = 0x9e3779b9
  const fd = fs.openSync(filePath, 'w')
  for (let written = 0; written < sizeBytes; written += fill.length) {
    for (let i = 0; i < fill.length; i += 4) {
      x ^= x << 13; x ^= x >>> 17; x ^= x << 5; x >>>= 0
      fill.writeUInt32LE(x, i)
    }
    fs.writeSync(fd, fill, 0, Math.min(fill.length, sizeBytes - written), written)
  }
  fs.closeSync(fd)
}

async function chunkMap() {
  const store = new Corestore(path.join(workDir, 'store'))
  const index = new FileIndex(store)
  await index.ready()
  const maker = new TransferManager(index, {})
  const file = await maker.prepareFile(filePath)
  await maker.close()
  await index.close()
  await store.close()
  return { size: sizeBytes, chunks: file.chunks, contentHash: file.contentHash }
}

async function receive(meta, source, receiveThread, rep) {
  const transfer = new TransferManager(null, { hashThreads: false, receiveThread, journalDir: path.join(workDir, 'journals') })
  const target = path.join(workDir, `out-${receiveThread}-${rep}.bin`)
  const state = await transfer.startReceive(target, meta)
  const inFlight = new Set()
  let workerMs = 0
  const started = Date.now()
  for (let i = 0; i < meta.chunks.length; i++) {
    const c = meta.chunks[i]
    const data = Buffer.allocUnsafe(c.length)
    fs.readSync(source, data, 0, c.length, c.offset)
    const before = Date.now()
    const result = transfer.writeChunk(target, i, data)
    workerMs += Date.now() - before
    if (typeof result.then === 'function') {
      inFlight.add(result)
      result.then(() => inFlight.delete(result))
      if (inFlight.size >= IN_FLIGHT) await Promise.race(inFlight)
    } else if ((i & 31) === 0) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
  await Promise.all(inFlight)
  const done = await transfer.finalize(target)
  const wallMs = Date.now() - started
  await transfer.close()
  fs.unlinkSync(target)
  const perGiB = (ms) => Math.round(ms / (sizeBytes / 2 ** 30))
  return { receiveThread, ok: done.ok, wallMs, workerMsPerGiB: perGiB(workerMs), hashMsPerGiB: perGiB(state.stats.hashMs), readbacks: state.stats.readbacks, chunks: meta.chunks.length }
}

ensureFixture()
fs.mkdirSync(workDir, { recursive: true })
const meta = await chunkMap()
const source = fs.openSync(filePath, 'r')
console.log(`${os.platform()}-${os.arch()}, ${sizeMB} MB, ${meta.chunks.length} chunks`)
for (let rep = 0; rep < reps; rep++) {
  for (const receiveThread of [false, true]) console.log(JSON.stringify(await receive(meta, source, receiveThread, rep)))
}
fs.closeSync(source)
fs.rmSync(workDir, { recursive: true, force: true })
Bare.exit(0)
