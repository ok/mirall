import test from 'brittle'
import Pipe from 'bare-pipe'
import os from 'bare-os'
import path from 'bare-path'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { ownerId, readSelfId, connectIfOwned } from '../../src/worker/pipe-owner-read.js'
import { tmpDir } from '../helpers/bare-tmp.js'
import { waitFor } from '../helpers/bare-poll.js'

const WINDOWS = os.platform() === 'win32'
// The owner the kernel records for a pipe an elevated process creates: a group, nobody's own.
const ADMINISTRATORS = 'sid:S-1-5-32-544'

function address(t) {
  if (WINDOWS) return '\\\\.\\pipe\\mirall-test-' + b4a.toString(crypto.randomBytes(16), 'hex')
  return path.join(tmpDir('por', t), 'daemon.sock')
}

function listen(socketPath) {
  return new Promise((resolve) => {
    const peers = new Set()
    // An accepted pipe is half-open: a client that hangs up is gone only once this end closes too.
    const server = Pipe.createServer((pipe) => {
      peers.add(pipe)
      pipe.on('error', () => {})
      pipe.on('end', () => pipe.destroy())
      pipe.on('close', () => peers.delete(pipe))
      pipe.resume()
    })
    server.once('error', (err) => resolve({ server: null, code: err.code }))
    server.listen({ path: socketPath, ownerOnly: true }, () => resolve({ server, peers, code: null }))
  })
}

function close({ server, peers }) {
  for (const pipe of peers) pipe.destroy()
  return new Promise((resolve) => server.close(resolve))
}

// The owner a client of `socketPath` is told, read the plain way.
function ownerOf(socketPath) {
  return new Promise((resolve, reject) => {
    const pipe = Pipe.createConnection(socketPath)
    pipe.once('error', reject)
    pipe.once('connect', () => { const id = ownerId(pipe.remoteCredentials()); pipe.destroy(); resolve(id) })
  })
}

test('one text per identity, and none where the system reports none', (t) => {
  t.is(ownerId({ pid: 1, uid: null, gid: null, sid: 'S-1-5-21-1-2-3-1001' }), 'sid:S-1-5-21-1-2-3-1001')
  t.is(ownerId({ pid: 1, uid: 501, gid: 20, sid: null }), 'uid:501')
  t.is(ownerId({ pid: null, uid: null, gid: null, sid: null }), null, 'a remote peer, or an owner that could not be read')
  t.is(ownerId(null), null)
})

test('this process can name its own user', async (t) => {
  const self = await readSelfId()
  if (WINDOWS) {
    t.ok(/^sid:S-1-5-/.test(self), 'a user SID')
    t.not(self, ADMINISTRATORS, 'the user, also for an elevated process whose pipes the group owns')
  } else {
    t.is(self, 'uid:' + os.userInfo().uid)
  }
  t.is(await readSelfId(), self, 'and the same each time')
})

// A pipe this process creates is its user's, unless the process is elevated: then Windows records
// the Administrators group as the owner, which is never this user. Both are the real reading.
test('a socket is held only when its owner is exactly this user', async (t) => {
  const socketPath = address(t)
  const served = await listen(socketPath)
  t.teardown(() => close(served))
  const self = await readSelfId()
  const owner = await ownerOf(socketPath)

  const held = await connectIfOwned(socketPath, self)
  if (owner === ADMINISTRATORS) {
    t.is(held, null, 'a pipe the Administrators group owns is refused, by an elevated process too')
  } else {
    t.is(owner, self, 'the socket is this user’s')
    t.ok(held, 'and is held')
    await waitFor(() => served.peers.size === 1, 2000, { label: 'the held connection' })
    held.destroy()
  }

  t.is(await connectIfOwned(socketPath, 'sid:S-1-5-21-0-0-0-1001'), null, 'another user’s identity does not match')
  t.is(await connectIfOwned(socketPath, null), null, 'nor does an identity that could not be read')
  t.is(await connectIfOwned(address(t), self), null, 'and a socket nobody serves is refused')
  await waitFor(() => served.peers.size === 0, 2000, { label: 'refused connections are closed' })
  t.pass('a refused connection is not kept')
})

// What the hold is for. A pipe's name lasts as long as any handle on it, so while the verified
// connection is open nobody can make the name a new pipe, whoever they are: the name stays the pipe
// whose owner was read.
test('a held connection keeps the name the verified pipe after its server is gone', { skip: !WINDOWS }, async (t) => {
  const socketPath = address(t)
  const served = await listen(socketPath)
  const held = await connectIfOwned(socketPath, await ownerOf(socketPath))
  t.ok(held, 'held as its owner')
  await close(served)

  const during = await listen(socketPath)
  t.is(during.server, null, 'the name cannot be bound as a new pipe while the connection is open')
  if (during.server) await close(during)

  held.destroy()
  let after = null
  await waitFor(async () => { after = await listen(socketPath); return !!after.server }, 2000, { label: 'the name is free once released' })
  t.ok(after.server, 'and can be once it is released')
  await close(after)
})
