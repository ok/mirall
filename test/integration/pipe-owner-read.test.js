import test from 'brittle'
import Pipe from 'bare-pipe'
import os from 'bare-os'
import path from 'bare-path'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { ownerId, readSelfId, ownedBy } from '../../src/worker/pipe-owner-read.js'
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
test('a socket is this user’s only when its owner is exactly this user', async (t) => {
  const socketPath = address(t)
  const served = await listen(socketPath)
  t.teardown(() => close(served))
  const self = await readSelfId()
  const owner = await ownerOf(socketPath)

  if (owner === ADMINISTRATORS) {
    t.absent(await ownedBy(socketPath, self), 'a pipe the Administrators group owns is refused, by an elevated process too')
  } else {
    t.is(owner, self, 'the socket is this user’s')
    t.ok(await ownedBy(socketPath, self), 'and is said to be')
  }

  t.absent(await ownedBy(socketPath, 'sid:S-1-5-21-0-0-0-1001'), 'another user’s identity does not match')
  t.absent(await ownedBy(socketPath, null), 'nor does an identity that could not be read')
  t.absent(await ownedBy(address(t), self), 'and a socket nobody serves is refused')
  await waitFor(() => served.peers.size === 0, 2000, { label: 'the connections the owner was read on are closed' })
  t.pass('no connection is kept')
})
