import test from 'brittle'
import fs from 'fs'
import { fileURLToPath } from 'url'
import { OPERATIONS_FILE, renderOperations } from '../../scripts/contract/export-operations.mjs'
import { createIPC } from '../../src/shared/core/ipc.js'
import { checkHello } from '../../src/shared/contract/hello.js'
import { REQUESTS } from '../../src/shared/contract/requests.js'
import { FRAME, IPC_PROTOCOL_VERSION } from '../../src/shared/contract/ipc-frames.js'

const FRAMES = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../../cli/contract/frames.json', import.meta.url)), 'utf-8'))
const tick = () => new Promise((resolve) => setImmediate(resolve))
const keys = (frame) => Object.keys(frame).sort()

function router() {
  let onData = () => {}
  const written = []
  const pipe = {
    on: (event, fn) => { if (event === 'data') onData = fn },
    write: (line) => { written.push(JSON.parse(line)); return true },
  }
  const ipc = createIPC(pipe, { requests: { 'backup:check-folder': REQUESTS['backup:check-folder'] } })
  ipc.handle('backup:check-folder', async () => FRAMES.response.data)
  ipc.start()
  return { written, feed: (frame) => onData(Buffer.from(JSON.stringify(frame) + '\n')) }
}

test('the committed operations file is what the contract exports', (t) => {
  t.is(fs.readFileSync(OPERATIONS_FILE, 'utf-8'), renderOperations(), 'stale: run node scripts/contract/export-operations.mjs')
})

test('the recorded hello is accepted and answered in the recorded shape', (t) => {
  t.is(FRAMES.hello.protocolVersion, IPC_PROTOCOL_VERSION, 'the recorded frames speak the current protocol')
  t.alike(checkHello(FRAMES.hello), { ok: true, kind: 'cli', name: 'mirall', version: FRAMES.hello.client.version, cursor: null })

  const { written, feed } = router()
  feed(FRAMES.hello)
  const [ack] = written
  t.alike(keys(ack), keys(FRAMES.helloAck))
  for (const field of ['type', 'ok', 'protocolVersion', 'protocolMin', 'protocolMax', 'trust', 'actor', 'resume']) {
    t.alike(ack[field], FRAMES.helloAck[field], field)
  }
})

// A client of any version sends these fields and reads these back, so it can always say that the
// back end is of another version. Neither frame changes with the protocol version.
test('the hello and its refusal keep their shape across protocol versions', (t) => {
  t.alike(keys(FRAMES.hello), ['client', 'protocolMax', 'protocolMin', 'protocolVersion', 'type'])
  t.alike(keys(FRAMES.hello.client), ['kind', 'name', 'version'])

  const { written, feed } = router()
  feed(FRAMES.helloFromAnotherVersion)
  t.alike(written, [{ ...FRAMES.helloRefused, ours: IPC_PROTOCOL_VERSION }])
  t.alike(keys(FRAMES.helloRefused), ['ok', 'ours', 'reason', 'theirs', 'type'])
})

test('a request, its answer, its failure and the frames around them match the recorded ones', async (t) => {
  const { written, feed } = router()
  feed(FRAMES.hello)
  feed(FRAMES.request)
  await tick()
  t.alike(written[1], FRAMES.response)

  feed({ id: FRAMES.request.id, type: FRAMES.request.type })
  await tick()
  t.alike(written[2], FRAMES.failure)

  t.is(FRAMES.cancel.type, FRAME.CANCEL)
  t.is(FRAMES.keepalive.type, FRAME.KEEPALIVE)
  t.is(FRAMES.keepaliveAck.type, FRAME.KEEPALIVE_ACK)
  feed(FRAMES.keepaliveAck)
  feed(FRAMES.cancel)
  await tick()
  t.is(written.length, 3, 'neither is answered')
})
