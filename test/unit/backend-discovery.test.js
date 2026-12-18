import test from 'brittle'
import fs from 'fs'
import net from 'net'
import path from 'path'
import { createRequire } from 'module'
import { tmpDir } from '../helpers/tmp.js'

const require = createRequire(import.meta.url)
const { readRunRecord, probeRunRecord, discoverBackend, stopServing, openIdentity } = require('../../src/main/backend-discovery.js')
const { greetOverSocket } = require('../../src/main/worker-request.js')

const PIPE = '\\\\.\\pipe\\mirall-0123456789abcdef0123456789abcdef'
// The data folder a Windows record sits in, as both sides would resolve it.
const WIN_DIR = 'C:\\Users\\me\\AppData\\Roaming\\Mirall'
const ack = (appVersion, dataDir = WIN_DIR) => async () => ({ type: 'hello-ack', ok: true, appVersion, dataDir })
const onWindows = { platform: 'win32', dataDirOf: () => WIN_DIR }
const windowsRecord = (socket = PIPE) => ({ file: 'C:\\Users\\me\\AppData\\Roaming\\Mirall\\run\\daemon.json', record: { socket, pid: 4242, version: '1.14.0' } })

// What reads a pipe's owner is injected: it answers with a hold on the pipe it verified, or null.
// `held()` is a reader that verifies every pipe and counts the holds it gave and got back; each
// hold carries the confirmation main asks of every later connection to the pipe.
function held() {
  const state = { given: 0, released: 0 }
  const confirm = async () => {}
  return { state, confirm, holdPipe: async () => { state.given++; return { confirm, release: () => { state.released++ } } } }
}

test('on Windows a pipe is used only when its owner is verified as this user', async (t) => {
  const greeted = []
  const greet = async (socket) => { greeted.push(socket); return { appVersion: '1.14.0', dataDir: WIN_DIR } }
  const { holdPipe } = held()
  t.is((await probeRunRecord(windowsRecord(), { ...onWindows, version: '1.14.0', holdPipe, greet })).verdict, 'attach')
  t.alike(await probeRunRecord(windowsRecord(), { ...onWindows, version: '1.14.0', holdPipe: async () => null, greet }), { verdict: 'none' }, 'an owner that is not this user')
  t.alike(await probeRunRecord(windowsRecord(), { ...onWindows, version: '1.14.0', holdPipe: async () => true, greet }), { verdict: 'none' }, 'an answer that holds nothing')
  t.alike(await probeRunRecord(windowsRecord(), { ...onWindows, version: '1.14.0', holdPipe: async () => ({ release: () => {} }), greet }), { verdict: 'none' }, 'a hold that can confirm nothing')
  t.alike(await probeRunRecord(windowsRecord(), { ...onWindows, version: '1.14.0', holdPipe: async () => { throw new Error('no access') }, greet }), { verdict: 'none' }, 'an owner that cannot be read')
  t.alike(await probeRunRecord(windowsRecord('C:\\temp\\daemon.sock'), { ...onWindows, version: '1.14.0', holdPipe, greet }), { verdict: 'none' }, 'a name that is not a pipe')
  t.alike(await probeRunRecord(windowsRecord(), { ...onWindows, version: '1.14.0', greet }), { verdict: 'none' }, 'and no reader at all')
  t.alike(greeted, [PIPE], 'nothing is said to a pipe that failed the check')
})

// The pipe's name can pass to another user's pipe once its server is gone, so every connection main
// makes to it is confirmed first: the greeting here, and whatever the caller sends after it.
test('a verified pipe is greeted under its confirmation, and both go to the caller with the verdict', async (t) => {
  const { state, confirm, holdPipe } = held()
  let greetedWith = null
  const greet = async (socket, options) => { greetedWith = options.confirm; return { appVersion: '1.14.0', dataDir: WIN_DIR } }
  const verdict = await probeRunRecord(windowsRecord(), { ...onWindows, version: '1.14.0', holdPipe, greet })
  t.is(greetedWith, confirm, 'the greeting is confirmed before it is sent')
  t.is(verdict.verdict, 'attach')
  t.is(verdict.confirm, confirm, 'the caller confirms its own connections the same way')
  t.is(state.released, 0, 'and main’s connection is still open when the verdict comes back')
  verdict.release()
  t.is(state.released, 1, 'the caller ends it')
})

test('a hold on a pipe main will not use is ended at once', async (t) => {
  const outcomes = {
    'another version': { greet: ack('1.13.0'), verdict: 'other-version' },
    'another profile': { greet: ack('1.14.0', 'C:\\Users\\other\\AppData\\Roaming\\Mirall'), verdict: 'none' },
    'no answer in time': { greet: async () => { throw Object.assign(new Error('late'), { unanswered: true }) }, verdict: 'busy' },
    'a closed connection': { greet: async () => { throw new Error('closed') }, verdict: 'none' },
  }
  for (const [name, { greet, verdict }] of Object.entries(outcomes)) {
    const { state, holdPipe } = held()
    const got = await probeRunRecord(windowsRecord(), { ...onWindows, version: '1.14.0', holdPipe, greet })
    t.is(got.verdict, verdict, name)
    t.absent('release' in got, name + ': nothing is handed on')
    t.alike(state, { given: 1, released: 1 }, name + ': the hold is ended')
  }
})

test('the version must be the same text, beta number included', async (t) => {
  const opts = { ...onWindows, holdPipe: held().holdPipe }
  t.is((await probeRunRecord(windowsRecord(), { ...opts, version: '1.14.0-beta.3', greet: ack('1.14.0-beta.3') })).verdict, 'attach')
  t.alike(await probeRunRecord(windowsRecord(), { ...opts, version: '1.14.0-beta.3', greet: ack('1.14.0-beta.2') }), { verdict: 'other-version', version: '1.14.0-beta.2' })
  t.alike(await probeRunRecord(windowsRecord(), { ...opts, version: '1.14.0', greet: async () => ({ type: 'hello-ack', ok: true, dataDir: WIN_DIR }) }), { verdict: 'other-version', version: null }, 'an ack that states none')
  t.alike(await probeRunRecord(windowsRecord(), { ...opts, version: '1.14.0', greet: async () => { throw new Error('closed') } }), { verdict: 'none' }, 'no ack at all is no back end')
})

test('REGRESSION (FIX-ATTACH-4: an installed app used a development back end at the same version text)', async (t) => {
  const opts = { ...onWindows, holdPipe: held().holdPipe, version: '1.14.0' }
  const greet = (channel) => async () => ({ type: 'hello-ack', ok: true, appVersion: '1.14.0', channel, dataDir: WIN_DIR })
  t.alike(await probeRunRecord(windowsRecord(), { ...opts, channel: 'prod', greet: greet('dev') }), { verdict: 'other-version', version: '1.14.0' })
  t.alike(await probeRunRecord(windowsRecord(), { ...opts, channel: 'prod', greet: ack('1.14.0') }), { verdict: 'other-version', version: '1.14.0' }, 'an ack that states no channel')
  t.is((await probeRunRecord(windowsRecord(), { ...opts, channel: 'dev', greet: greet('dev') })).verdict, 'attach', 'a source run still uses one')
})

// A profile's run folder on this machine, with a real socket in it.
async function profile(t) {
  const dataDir = tmpDir('bd', t)
  const runDir = path.join(dataDir, 'run')
  fs.mkdirSync(runDir, { mode: 0o700 })
  const socket = path.join(runDir, 'daemon.sock')
  const peers = new Set()
  const server = net.createServer((sock) => { peers.add(sock); sock.on('error', () => {}) })
  await new Promise((resolve) => server.listen(socket, resolve))
  t.teardown(() => new Promise((resolve) => { for (const sock of peers) sock.destroy(); server.close(resolve) }))
  const write = (record) => fs.writeFileSync(path.join(runDir, 'daemon.json'), JSON.stringify({ v: 1, pid: 4242, version: '1.14.0', socket, ...record }))
  return { storage: path.join(dataDir, 'app-storage'), dataDir, runDir, socket, write }
}

test('on POSIX the record’s folder and the socket must be this user’s, and the path a socket', { skip: process.platform === 'win32' }, async (t) => {
  const p = await profile(t)
  const opts = { version: '1.14.0', greet: ack('1.14.0', fs.realpathSync.native(p.dataDir)) }
  t.is(readRunRecord(p.storage), null, 'no record, nothing read')
  p.write({})
  t.alike(await discoverBackend(p.storage, opts), { verdict: 'attach', socket: p.socket })

  p.write({ socket: 'run/daemon.sock' })
  t.is((await discoverBackend(p.storage, opts)).verdict, 'none', 'a relative path')
  const plain = path.join(p.runDir, 'plain')
  fs.writeFileSync(plain, '')
  p.write({ socket: plain })
  t.is((await discoverBackend(p.storage, opts)).verdict, 'none', 'a file that is not a socket')

  p.write({})
  fs.chmodSync(p.runDir, 0o750)
  t.is((await discoverBackend(p.storage, opts)).verdict, 'none', 'a run folder its group can read')
  fs.chmodSync(p.runDir, 0o700)

  fs.writeFileSync(path.join(p.runDir, 'daemon.json'), '{not json')
  t.is(readRunRecord(p.storage), null, 'a record that does not parse is none')
})

test('the identity is opened only when it is not open: a key wait or a lock gets the key, an open one nothing', async (t) => {
  const key = { kek: 'ab'.repeat(32), relaySeed: 'ef'.repeat(32) }
  for (const [status, expected, opened] of [
    [{ locked: true, code: 'IDENTITY_AWAITING_KEY' }, ['identity:status', 'identity:unlock'], true],
    [{ locked: true, code: 'IDENTITY_UNLOCK_FAILED' }, ['identity:status', 'identity:unlock'], false],
    [{ locked: false, code: null }, ['identity:status'], true],
  ]) {
    const asked = []
    const request = async (_socket, type, args) => {
      asked.push(type)
      if (type === 'identity:status') return status
      t.alike(args, key, 'the key and the relay seed, nothing else')
      if (status.code === 'IDENTITY_UNLOCK_FAILED') throw Object.assign(new Error('identity unlock failed'), { code: 'IDENTITY_UNLOCK_FAILED' })
      return { ok: true }
    }
    t.is(await openIdentity('/run/daemon.sock', key, { request }), opened, String(status.code))
    t.alike(asked, expected)
  }
})

test('REGRESSION (FIX-ATTACH-2: a copied data folder carried a record naming another profile’s back end): only a back end serving this data folder is used', { skip: process.platform === 'win32' }, async (t) => {
  const theirs = await profile(t)
  const ours = await profile(t)
  ours.write({ socket: theirs.socket })
  const greet = ack('1.14.0', fs.realpathSync.native(theirs.dataDir))
  t.alike(await discoverBackend(ours.storage, { version: '1.14.0', greet }), { verdict: 'none' }, 'their back end, found through our record, is no back end of ours')
  t.alike(await discoverBackend(ours.storage, { version: '1.14.0', greet: ack('1.14.0', null) }), { verdict: 'none' }, 'nor is one that names no folder')
  theirs.write({})
  t.is((await discoverBackend(theirs.storage, { version: '1.14.0', greet })).verdict, 'attach', 'while its own profile uses it')
})

test('REGRESSION (FIX-ATTACH-5: a booting holder that could not answer in 3 s was taken for stale): a socket that accepted and has not answered is busy; one that refuses is stale at once', { skip: process.platform === 'win32' }, async (t) => {
  const p = await profile(t)
  p.write({})
  const silent = (socket, options) => greetOverSocket(socket, { ...options, checkDir: () => {} })
  const started = Date.now()
  t.alike(await discoverBackend(p.storage, { version: '1.14.0', greet: silent, busyAnswerMs: 50 }), { verdict: 'busy' }, 'the test server accepts and never answers')
  t.ok(Date.now() - started >= 50, 'and was waited for to the bound')

  const gone = path.join(p.runDir, 'gone.sock')
  const server = net.createServer()
  await new Promise((resolve) => server.listen(gone, resolve))
  await new Promise((resolve) => server.close(resolve))
  fs.closeSync(fs.openSync(gone, 'w'))
  p.write({ socket: gone })
  const before = Date.now()
  t.is((await discoverBackend(p.storage, { version: '1.14.0', greet: silent, busyAnswerMs: 60000 })).verdict, 'none', 'nobody listens')
  t.ok(Date.now() - before < 2000, 'known without waiting for the busy bound')
})

test('REGRESSION (FIX-ATTACH-7: an unlock racing another client’s was taken for a failed attach): a refused unlock on an identity that opened meanwhile is success', async (t) => {
  const key = { kek: 'ab'.repeat(32), relaySeed: null }
  const statuses = [{ locked: true, code: 'IDENTITY_AWAITING_KEY' }, { locked: false, code: null }]
  const request = async (_socket, type) => {
    if (type === 'identity:status') return statuses.shift()
    throw Object.assign(new Error('this worker is not waiting for a key'), { code: 'NOT_AUTHORIZED' })
  }
  t.is(await openIdentity('/run/daemon.sock', key, { request }), true)

  const stillLocked = async (_socket, type) => {
    if (type === 'identity:status') return { locked: true, code: 'IDENTITY_AWAITING_KEY' }
    throw Object.assign(new Error('this worker is not waiting for a key'), { code: 'NOT_AUTHORIZED' })
  }
  await t.exception(openIdentity('/run/daemon.sock', key, { request: stillLocked }), 'a refusal with the identity still closed stays a failure')

  const asked = []
  const quitting = async (_socket, type) => { asked.push(type); return { locked: true, code: 'IDENTITY_AWAITING_KEY' } }
  await t.exception(openIdentity('/run/daemon.sock', key, { request: quitting, stop: () => true }))
  t.alike(asked, ['identity:status'], 'no key goes out once the app is quitting')
})

test('a back end is asked to shut down only when it is this user’s and serves this folder, and the stop is its going away', { skip: process.platform === 'win32' }, async (t) => {
  const p = await profile(t)
  const here = fs.realpathSync.native(p.dataDir)
  const asked = []
  const request = async (socket, type) => { asked.push(type); return { ok: true } }
  const refused = Object.assign(new Error('refused'), {})
  const unanswered = Object.assign(new Error('still closing'), { unanswered: true })
  // Greeted once before the request, then once per look: here it is still closing at the first look.
  const greeting = (dataDir, later) => { let n = 0; return async () => { if (n++ === 0) return { dataDir }; throw later[Math.min(n - 2, later.length - 1)] } }

  t.is(await stopServing(p.storage, { request, greet: greeting(here, [refused]) }), false, 'no record, nobody to ask')
  p.write({})
  t.is(await stopServing(p.storage, { request, greet: greeting(here, [unanswered, refused]) }), true)
  t.alike(asked, ['shutdown'])

  t.is(await stopServing(p.storage, { request, greet: greeting('/another/profile', [refused]) }), false, 'a back end serving another folder')
  fs.chmodSync(p.runDir, 0o750)
  t.is(await stopServing(p.storage, { request, greet: greeting(here, [refused]) }), false, 'a run folder its group can read')
  fs.chmodSync(p.runDir, 0o700)
  t.alike(asked, ['shutdown'], 'neither was asked anything')

  t.is(await stopServing(p.storage, { request: async () => { throw new Error('not authorized') }, greet: greeting(here, [refused]) }), false, 'a refusal')
  t.is(await stopServing(p.storage, { request, greet: greeting(here, [unanswered]), withinMs: 300 }), false, 'one still there past the bound')
})
