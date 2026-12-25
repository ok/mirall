import test from 'brittle'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'

const { outputFiles: [bundle] } = buildSync({
  entryPoints: [fileURLToPath(new URL('../../src/renderer/ipc/ipc.ts', import.meta.url))],
  bundle: true, format: 'cjs', write: false, logLevel: 'silent',
})

// The real channel over a fake bridge: `chunk` is a read off the pipe, `exit` the worker's death.
// A window that is unloading does not respawn, so a test that ends the worker arms no timer.
async function openChannel() {
  const on = {}
  const sent = []
  const errors = []
  const bridge = {
    pkg: () => ({ version: '1.0.0' }),
    startWorker: async () => true,
    writeWorkerIPC: async (spec, bytes) => { sent.push(JSON.parse(Buffer.from(bytes).toString())) },
    onWorkerIPC: (spec, fn) => { on.chunk = fn },
    onWorkerStdout: () => {},
    onWorkerStderr: () => {},
    onWorkerExit: (spec, fn) => { on.exit = fn },
  }
  const window = { bridge, addEventListener: (name, fn) => { on[name] = fn } }
  const quiet = { log() {}, warn() {}, error: (...args) => errors.push(args.join(' ')) }
  const mod = { exports: {} }
  new Function('module', 'exports', 'window', 'console', bundle.text)(mod, mod.exports, window, quiet)
  const settle = () => new Promise((resolve) => setImmediate(resolve))

  const pending = mod.exports.request('audit:export', {}, 0)
  await settle()
  const ping = sent.find((frame) => frame.type === 'ping')
  on.chunk(Buffer.from(JSON.stringify({ id: ping.id, data: {} }) + '\n'))
  await settle()
  const { id } = sent.find((frame) => frame.type === 'audit:export')
  return { ...mod.exports, on, errors, pending, id }
}

const line = (frame) => JSON.stringify(frame) + '\n'

function inChunks(bytes, size) {
  const chunks = []
  for (let at = 0; at < bytes.length; at += size) chunks.push(bytes.subarray(at, at + size))
  return chunks
}

// Characters handed to a string search while `fn` runs. A search that stops early is charged in
// full, which only ever overstates a reader that searches each character once.
function charactersSearched(fn) {
  const names = ['split', 'indexOf', 'lastIndexOf', 'includes', 'search']
  const real = names.map((name) => String.prototype[name])
  let count = 0
  names.forEach((name, i) => {
    String.prototype[name] = function (...args) { count += this.length; return real[i].apply(this, args) }
  })
  try { fn() } finally { names.forEach((name, i) => { String.prototype[name] = real[i] }) }
  return count
}

// REGRESSION (FIX-IPCSCAN-1: every chunk was appended to the unfinished frame and the whole of it
// split again, so an answer of n chunks was searched n/2 times over. Exporting a long activity log
// held the window for seconds to minutes.)
test('REGRESSION (FIX-IPCSCAN-1): a large answer is searched once, not once per chunk', async (t) => {
  const { on, pending, id } = await openChannel()
  const entries = Array.from({ length: 4000 }, (_, seq) => ({ seq, name: 'x'.repeat(200) }))
  const bytes = Buffer.from(line({ id, data: { entries } }))
  const chunks = inChunks(bytes, 8192)

  const searched = charactersSearched(() => { for (const chunk of chunks) on.chunk(chunk) })

  t.is((await pending).entries.length, entries.length, 'the answer arrived whole')
  t.ok(chunks.length > 100, `${chunks.length} chunks`)
  t.ok(searched <= bytes.length * 2, `${searched} characters searched for a ${bytes.length} byte frame`)
})

test('an answer survives any chunking, multi-byte characters included', async (t) => {
  for (const size of [1, 2, 3, 5, 7]) {
    const { on, pending, id } = await openChannel()
    const data = { entries: [{ name: 'Müller 项目 📁' }] }
    for (const chunk of inChunks(Buffer.from(line({ id, data })), size)) on.chunk(chunk)
    t.alike(await pending, data, `chunks of ${size}`)
  }
})

test('a throwing listener loses neither the other listeners nor the answer behind it', async (t) => {
  const { on, pending, id, subscribe, errors } = await openChannel()
  let heard = 0
  subscribe('event:reconcile', () => { throw new Error('boom') })
  subscribe('event:reconcile', () => { heard += 1 })
  on.chunk(Buffer.from(line({ type: 'event:reconcile' }) + '\n' + line({ id, data: { ok: 1 } })))
  t.is(heard, 1)
  t.alike(await pending, { ok: 1 })
  t.is(errors.length, 1, 'only the listener failure is reported: a blank line is not a parse error')
})

test('a worker that dies mid-frame leaves nothing for the next one', async (t) => {
  const { on, pending, subscribe, errors } = await openChannel()
  pending.catch(() => {})
  const seen = []
  subscribe('event:reconcile', (msg) => seen.push(msg.name))
  const half = Buffer.from('{"type":"event:reconcile","name":"ü')
  on.chunk(half.subarray(0, -1)) // ends inside the two bytes of ü
  on.pagehide()
  on.exit(1)
  on.chunk(Buffer.from(line({ type: 'event:reconcile', name: 'next' })))
  t.alike(seen, ['next'])
  t.alike(errors, [], 'the new worker\'s first line parsed')
  await t.exception(pending, /Worker exited/)
})

test('an exit raised while a chunk is delivered keeps its whole lines and drops its half-line', async (t) => {
  const { on, pending, subscribe, errors } = await openChannel()
  pending.catch(() => {})
  const seen = []
  subscribe('event:reconcile', (msg) => {
    seen.push(msg.name)
    if (msg.name === 'first') { on.pagehide(); on.exit(1) }
  })
  const event = (name) => line({ type: 'event:reconcile', name })
  on.chunk(Buffer.from(event('first') + event('second') + '{"type":"event:rec'))
  on.chunk(Buffer.from(event('next')))
  t.alike(seen, ['first', 'second', 'next'])
  t.alike(errors, [])
})
