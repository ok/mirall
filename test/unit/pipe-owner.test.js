import test from 'brittle'
import net from 'net'
import path from 'path'
import crypto from 'crypto'
import { EventEmitter } from 'events'
import { createRequire } from 'module'
import { tmpDir } from '../helpers/tmp.js'
import { scaled } from '../helpers/timing.js'
import { PIPE_OWNER_ANSWER, PIPE_OWNER_PROBE_SPEC } from '../../src/shared/contract/pipe-owner.js'
import { FRAME } from '../../src/shared/contract/ipc-frames.js'

const require = createRequire(import.meta.url)
const { holdOwnedPipe, pipeOwnedBySelf, openAnchor } = require('../../src/main/pipe-owner.js')
const { requestOverSocket } = require('../../src/main/worker-request.js')
const Sidecar = require('bare-sidecar')

const WINDOWS = process.platform === 'win32'
const PIPE = '\\\\.\\pipe\\mirall-0123456789abcdef0123456789abcdef'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// The probe's spawn pipe as main sees it: a stream whose destroy() ends the process.
function fakeProbe() {
  const probe = new EventEmitter()
  probe.destroyed = 0
  probe.destroy = () => { probe.destroyed++ }
  probe.say = (text) => probe.emit('data', Buffer.from(text))
  return probe
}
// A probe that answers at once, as the real one does for this user's pipe.
const answering = (text) => () => {
  const probe = fakeProbe()
  setImmediate(() => probe.say(text + '\n'))
  return probe
}

function address(t) {
  if (WINDOWS) return '\\\\.\\pipe\\mirall-test-' + crypto.randomBytes(16).toString('hex')
  return path.join(tmpDir('po', t), 'daemon.sock')
}

// A back end as far as this check goes: it answers every question under the id it was asked with,
// and keeps what it was sent. `stop()` closes the listener and every connection, as an exit does.
async function backEnd(t, socketPath, { answers = true } = {}) {
  const ends = new Set()
  const frames = []
  const server = net.createServer((sock) => {
    ends.add(sock)
    sock.on('error', () => {})
    sock.on('close', () => ends.delete(sock))
    let buffered = ''
    sock.on('data', (chunk) => {
      buffered += chunk
      const lines = buffered.split('\n')
      buffered = lines.pop()
      for (const line of lines) {
        const frame = JSON.parse(line)
        frames.push(frame)
        if (answers && frame.id) sock.write(JSON.stringify({ type: FRAME.RESPONSE, id: frame.id, data: { locked: true } }) + '\n')
      }
    })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve) })
  const stop = () => new Promise((resolve) => { for (const sock of ends) sock.destroy(); server.close(resolve) })
  t.teardown(stop)
  return { frames, ends, stop, asked: (type) => frames.filter((f) => f.type === type) }
}

test('the probe is asked once: `owned` is this user’s pipe, and the probe does not outlive its answer', async (t) => {
  const probe = fakeProbe()
  const asked = []
  const answer = pipeOwnedBySelf(PIPE, { run: (name) => { asked.push(name); return probe } })
  probe.say('own')
  probe.say('ed\n')
  t.is(await answer, true)
  t.alike(asked, [PIPE], 'the probe is started for the pipe asked about')
  t.is(probe.destroyed, 1, 'and ended once it answered')
})

// An owner check refuses what it cannot verify: only the one answer is a yes.
test('anything but `owned` is not this user’s pipe', async (t) => {
  const outcomes = {
    'it says refused': (probe) => probe.say(PIPE_OWNER_ANSWER.REFUSED + '\n'),
    'it says something else': (probe) => probe.say('owned by someone\n'),
    'it says owned after another line': (probe) => probe.say('\nowned\n'),
    'it exits': (probe) => probe.emit('exit', 1),
    'its pipe closes': (probe) => probe.emit('close'),
    'its pipe fails': (probe) => probe.emit('error', new Error('EPIPE')),
  }
  for (const [name, act] of Object.entries(outcomes)) {
    const probe = fakeProbe()
    const answer = pipeOwnedBySelf(PIPE, { run: () => probe })
    act(probe)
    t.is(await answer, false, name)
    t.is(probe.destroyed, 1, name + ': the probe is ended')
  }
  t.is(await pipeOwnedBySelf(PIPE, { run: () => { throw new Error('ENOENT') } }), false, 'no probe')
  const silent = fakeProbe()
  t.is(await pipeOwnedBySelf(PIPE, { run: () => silent, answerMs: 20 }), false, 'no answer in time')
  t.is(silent.destroyed, 1, 'a silent probe is ended')
})

test('main’s own connection confirms while the back end answers, and no longer once it has stopped', async (t) => {
  const socketPath = address(t)
  const served = await backEnd(t, socketPath)
  const anchor = await openAnchor(socketPath)
  t.ok(anchor, 'connected')
  await anchor.confirm()
  await anchor.confirm()
  const ids = served.asked('identity:status').map((f) => f.id)
  t.is(ids.length, 2, 'each confirmation is a question of its own')
  t.ok(ids[0] !== ids[1] && ids.every((id) => /^anchor-[0-9a-f]{32}$/.test(id)), 'under an id nobody could know beforehand')
  t.is(served.frames[0].type, FRAME.HELLO, 'after the introduction every client makes')

  await served.stop()
  await t.exception(anchor.confirm(), 'a back end that stopped confirms nothing')
  t.is(await openAnchor(socketPath, { connectMs: 500 }), null, 'and nothing accepts a new connection')
})

test('a connection that is not answered confirms nothing: a reply sent before the question does not count', async (t) => {
  const socketPath = address(t)
  // It greets and answers a question nobody asked, then stays silent.
  const ends = new Set()
  const server = net.createServer((sock) => {
    ends.add(sock)
    sock.on('error', () => {})
    sock.write(JSON.stringify({ type: FRAME.HELLO_ACK, ok: true }) + '\n' + JSON.stringify({ type: FRAME.RESPONSE, id: 'main-1', data: { locked: true } }) + '\n')
  })
  await new Promise((resolve) => server.listen(socketPath, resolve))
  t.teardown(() => new Promise((resolve) => { for (const sock of ends) sock.destroy(); server.close(resolve) }))
  const anchor = await openAnchor(socketPath, { confirmMs: 200 })
  await t.exception(anchor.confirm(), 'no reply under the id that was asked')
  anchor.close()
  t.is(await holdOwnedPipe(socketPath, { run: answering(PIPE_OWNER_ANSWER.OWNED), confirmMs: 200 }), null, 'so a pipe the probe calls this user’s is still not used')
})

test('a pipe is held only when the probe says it is this user’s and main’s connection is answered after that', async (t) => {
  const socketPath = address(t)
  const served = await backEnd(t, socketPath)
  const hold = await holdOwnedPipe(socketPath, { run: answering(PIPE_OWNER_ANSWER.OWNED) })
  t.ok(hold, 'held')
  t.is(served.ends.size, 1, 'main keeps one connection to it')
  await hold.confirm()
  hold.release()
  await t.exception(hold.confirm(), 'a released hold confirms nothing')

  t.is(await holdOwnedPipe(socketPath, { run: answering(PIPE_OWNER_ANSWER.REFUSED) }), null, 'another owner')
  await sleep(50)
  t.is(served.ends.size, 0, 'main’s connection to a pipe it will not use is closed')
})

// The attack the confirmation is for. The name main was given is served by one pipe when main
// connects and by another when the owner is read: the first went away in between. The owner read is
// true of the second, so only the question on main's own connection shows that main is not on it.
test('REGRESSION (FIX-41: a pipe that went away while its owner was read, its name taken by another, was used)', async (t) => {
  const socketPath = address(t)
  const first = await backEnd(t, socketPath)
  let second = null
  // The probe is asked after main connected: by then the first pipe is gone and a second has the name.
  const run = () => {
    const probe = fakeProbe()
    first.stop().then(async () => {
      second = await backEnd(t, socketPath)
      probe.say(PIPE_OWNER_ANSWER.OWNED + '\n')
    })
    return probe
  }
  t.is(await holdOwnedPipe(socketPath, { run, answerMs: scaled(5000) }), null, 'the pipe main connected to no longer answers: it is not held')
  t.alike(second.frames, [], 'and the pipe that took the name is told nothing')
})

test('a request waits for the confirmation, and one that is not confirmed is never sent', async (t) => {
  const socketPath = address(t)
  const served = await backEnd(t, socketPath)
  const checkDir = () => {}
  let confirmedAt = null
  const confirm = async () => { await sleep(50); confirmedAt = served.frames.length }
  await requestOverSocket(socketPath, 'identity:unlock', { kek: 'k' }, { checkDir, confirm })
  t.is(confirmedAt, 0, 'nothing was written before the confirmation')
  t.is(served.asked('identity:unlock').length, 1, 'then the request went out')

  const before = served.frames.length
  await t.exception(requestOverSocket(socketPath, 'identity:unlock', { kek: 'k' }, { checkDir, confirm: async () => { throw new Error('gone') } }), 'a connection that is not confirmed fails')
  await sleep(50)
  t.is(served.frames.length, before, 'and the key never left: not even the introduction')
})

// The probe itself, on the runtime the app ships, against a real socket. Not on Windows, where a
// pipe's owner depends on how the test process was started: test/flow/headless-backend.test.js
// covers both outcomes there against a real back end.
test('the real probe says a socket of this user is this user’s, and one nobody serves is not', { skip: WINDOWS, timeout: scaled(20000) }, async (t) => {
  const socketPath = address(t)
  const served = await backEnd(t, socketPath)
  const run = (name) => new Sidecar(path.resolve('.' + PIPE_OWNER_PROBE_SPEC), [name], { stdio: 'ignore' })
  t.is(await pipeOwnedBySelf(socketPath, { run, answerMs: scaled(10000) }), true)
  await sleep(100)
  t.is(served.ends.size, 0, 'the connection the owner was read on is closed again')
  t.is(await pipeOwnedBySelf(path.join(path.dirname(socketPath), 'gone.sock'), { run, answerMs: scaled(10000) }), false, 'a socket nobody serves')
})
