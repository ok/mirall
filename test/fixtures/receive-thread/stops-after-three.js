// A stand-in for the engine's hash-thread entry in the receive role: it answers three requests
// correctly and then ends, the way a thread that died during a receive looks from the worker thread.
import Channel from 'bare-channel'
import { hashChunk, createStreamingHasher } from '../../../src/shared/transfer/overlay/engine/chunker.js'

const { handle, arena } = Bare.Thread.self.data
const port = Channel.from(handle).connect()
const bytes = Buffer.from(arena)
let answered = 0
for await (const msg of port) {
  if (answered++ === 3) break
  const view = bytes.subarray(msg.at, msg.at + msg.len)
  if (msg.state === undefined) {
    await port.write({ id: msg.id, hash: hashChunk(view) })
  } else {
    const hasher = createStreamingHasher({ restore: { state: Buffer.from(msg.state), bytes: msg.bytes } })
    hasher.update(view)
    await port.write({ id: msg.id, ...hasher.snapshot() })
  }
}
await port.close()
