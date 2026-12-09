// Entry of the short-lived process main starts to learn whether a pipe is this user's: main runs on
// Node and cannot read a pipe's owner, this runtime can. It answers one line on its spawn pipe,
// `owned` or `refused`. After `owned` it stays, holding the connection the owner was read from, until
// main ends it or goes away itself; any other outcome exits at once.
import { readSelfId, connectIfOwned } from './pipe-owner-read.js'
import { PIPE_OWNER_ANSWER } from '../shared/contract/pipe-owner.js'

const ipc = Bare.IPC
const socketPath = Bare.argv[2]

async function main() {
  if (!ipc || !socketPath) return Bare.exit(1)
  ipc.on('error', () => Bare.exit(0))
  ipc.on('end', () => Bare.exit(0))
  ipc.on('close', () => Bare.exit(0))
  ipc.resume()
  const held = await connectIfOwned(socketPath, await readSelfId())
  if (held) ipc.write(PIPE_OWNER_ANSWER.OWNED + '\n')
  else ipc.write(PIPE_OWNER_ANSWER.REFUSED + '\n', () => Bare.exit(0))
}

main().catch(() => Bare.exit(1))
