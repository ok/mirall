// Who owns a local socket, as the operating system reports it to a client of that socket, and
// whether that is the user this process runs as. On Windows the client end of a named pipe reports
// the owner the kernel recorded when the pipe was created: the user of the server process, or the
// Administrators group for an elevated one, which is nobody's own and never matches. Elsewhere it
// reports the uid of the process on the other end.
import Pipe from 'bare-pipe'
import os from 'bare-os'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'

/**
 * One comparable text for the identity a credentials reading carries, or null when it carries none.
 * @param {{ uid: number | null, sid: string | null } | null} creds
 * @returns {string | null}
 */
export function ownerId(creds) {
  if (!creds) return null
  if (creds.sid !== null) return 'sid:' + creds.sid
  return creds.uid === null ? null : 'uid:' + creds.uid
}

function readCredentials(pipe) {
  try { return pipe.remoteCredentials() } catch { return null }
}

// The identity of this process's own user. Windows names it nowhere a Bare process can read, so the
// process connects to a pipe of its own and reads, on the server end, the user of the client: itself.
/** @returns {Promise<string | null>} */
export function readSelfId() {
  if (os.platform() !== 'win32') return Promise.resolve(ownerId({ sid: null, uid: os.userInfo().uid }))
  return new Promise((resolve) => {
    const name = '\\\\.\\pipe\\mirall-self-' + b4a.toString(crypto.randomBytes(16), 'hex')
    let client = null
    const server = Pipe.createServer()
    const finish = (id) => {
      client?.destroy()
      server.close()
      resolve(id)
    }
    server.on('error', () => finish(null))
    server.on('connection', (pipe) => {
      const id = ownerId(readCredentials(pipe))
      pipe.on('error', () => {})
      pipe.destroy()
      finish(id)
    })
    server.listen({ path: name, ownerOnly: true }, () => {
      client = Pipe.createConnection(name)
      client.on('error', () => finish(null))
    })
  })
}

/**
 * Connects to `socketPath` and keeps the connection when its owner is `selfId`: the open connection,
 * or null for another owner, an owner that cannot be read, or a socket nobody serves. While the
 * connection stays open the name stays the pipe it was read from, so the caller ends the hold by
 * destroying it.
 * @param {string} socketPath
 * @param {string | null} selfId
 * @returns {Promise<Pipe | null>}
 */
export function connectIfOwned(socketPath, selfId) {
  return new Promise((resolve) => {
    if (selfId === null) { resolve(null); return }
    const pipe = Pipe.createConnection(socketPath)
    const refuse = () => { pipe.destroy(); resolve(null) }
    pipe.on('error', refuse)
    pipe.once('connect', () => {
      if (ownerId(readCredentials(pipe)) !== selfId) { refuse(); return }
      pipe.removeListener('error', refuse)
      pipe.on('error', () => {})
      resolve(pipe)
    })
  })
}
