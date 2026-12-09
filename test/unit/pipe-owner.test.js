import test from 'brittle'
import fs from 'fs'
import net from 'net'
import path from 'path'
import { EventEmitter } from 'events'
import { createRequire } from 'module'
import { tmpDir } from '../helpers/tmp.js'
import { scaled } from '../helpers/timing.js'
import { PIPE_OWNER_ANSWER, PIPE_OWNER_PROBE_SPEC } from '../../src/shared/contract/pipe-owner.js'

const require = createRequire(import.meta.url)
const { holdOwnedPipe } = require('../../src/main/pipe-owner.js')
const Sidecar = require('bare-sidecar')

const PIPE = '\\\\.\\pipe\\mirall-0123456789abcdef0123456789abcdef'

// The probe's spawn pipe as main sees it: a stream whose destroy() ends the process.
function fakeProbe() {
  const probe = new EventEmitter()
  probe.destroyed = 0
  probe.destroy = () => { probe.destroyed++ }
  probe.say = (text) => probe.emit('data', Buffer.from(text))
  return probe
}

test('a probe that answers `owned` gives a hold, and the probe lives until the hold is released', async (t) => {
  const probe = fakeProbe()
  const asked = []
  const holding = holdOwnedPipe(PIPE, { run: (name) => { asked.push(name); return probe } })
  probe.say('own')
  probe.say('ed\n')
  const hold = await holding
  t.alike(asked, [PIPE], 'the probe is started for the pipe asked about')
  t.is(probe.destroyed, 0, 'the probe holds the pipe while the hold is open')
  hold.release()
  t.is(probe.destroyed, 1, 'and is ended by the release')
})

// An owner check refuses what it cannot verify: only the one answer is a yes.
test('anything but `owned` is not this user’s pipe, and the probe is ended', async (t) => {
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
    const holding = holdOwnedPipe(PIPE, { run: () => probe })
    act(probe)
    t.is(await holding, null, name)
    t.is(probe.destroyed, 1, name + ': the probe does not outlive its answer')
  }
})

test('a probe that cannot be started, or says nothing in time, is not this user’s pipe', async (t) => {
  t.is(await holdOwnedPipe(PIPE, { run: () => { throw new Error('ENOENT') } }), null, 'no probe')
  const silent = fakeProbe()
  t.is(await holdOwnedPipe(PIPE, { run: () => silent, answerMs: 20 }), null, 'no answer')
  t.is(silent.destroyed, 1, 'a silent probe is ended')
  silent.say('owned\n')
  t.is(silent.destroyed, 1, 'and an answer after the bound changes nothing')
})

// The probe itself, on the runtime the app ships, against a real socket. Not on Windows, where a
// pipe's owner depends on how the test process was started: test/flow/headless-backend.test.js
// covers both outcomes there against a real back end.
test('the real probe verifies a socket of this user, holds its connection, and lets go on release', { skip: process.platform === 'win32', timeout: scaled(20000) }, async (t) => {
  const dir = tmpDir('po', t)
  const socket = path.join(dir, 'daemon.sock')
  const peers = new Set()
  const server = net.createServer((sock) => { peers.add(sock); sock.on('close', () => peers.delete(sock)); sock.on('error', () => {}) })
  await new Promise((resolve) => server.listen(socket, resolve))
  t.teardown(() => new Promise((resolve) => { for (const sock of peers) sock.destroy(); server.close(resolve) }))
  const run = (name) => new Sidecar(path.resolve('.' + PIPE_OWNER_PROBE_SPEC), [name], { stdio: 'ignore' })

  const hold = await holdOwnedPipe(socket, { run, answerMs: scaled(10000) })
  t.ok(hold, 'a socket this user serves is this user’s')
  t.is(peers.size, 1, 'and the connection the owner was read from is still open')
  hold.release()
  await new Promise((resolve) => { const again = () => (peers.size === 0 ? resolve() : setTimeout(again, 20)); again() })
  t.pass('the release closes it')

  t.is(await holdOwnedPipe(path.join(dir, 'gone.sock'), { run, answerMs: scaled(10000) }), null, 'a socket nobody serves is refused')
  t.ok(fs.existsSync(dir))
})
