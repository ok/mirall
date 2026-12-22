import test from 'brittle'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { execFileSync } from 'child_process'
import { spawnHeadless, connectClient, stopCleanly } from '../helpers/headless.js'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer, connectInSpace, waitForCatalogEntry } from '../helpers/peer.js'
import { tmpDir } from '../helpers/tmp.js'
import { parseRunRecord } from '../../src/shared/contract/run-record.js'
import { scaled } from '../helpers/timing.js'
import { waitFor } from '../helpers/poll.js'
import { createRequire } from 'module'
import { versionLabel } from '../../src/shared/contract/release-channel.js'
import { PIPE_OWNER_PROBE_SPEC } from '../../src/shared/contract/pipe-owner.js'

const require = createRequire(import.meta.url)
const { discoverBackend, openIdentity } = require('../../src/main/backend-discovery.js')
const { holdOwnedPipe, openAnchor } = require('../../src/main/pipe-owner.js')
const Sidecar = require('bare-sidecar')
const { requestOverSocket, greetOverSocket } = require('../../src/main/worker-request.js')
const pkg = require('../../package.json')

const WORKER_EXIT_PROTOCOL_MISMATCH = 71
const WORKER_EXIT_ALREADY_RUNNING = 73
const WORKER_EXIT_BOOT_FAILED = 75

function dataDir(t) {
  return path.join(tmpDir('mirall-headless', t), 'profile')
}

test('a command line the back end cannot read is refused with its usage', { timeout: scaled(20000) }, async (t) => {
  const run = spawnHeadless(['--storage', dataDir(t), '--bogus'])
  t.is(await run.exited, WORKER_EXIT_PROTOCOL_MISMATCH, 'refused like a host on another protocol')
  t.ok(run.stderr().includes('unknown_flag: bogus'), 'says which argument')
  t.ok(run.stderr().includes('usage: bare src/worker/main.js'), 'and how to call it')

  const lever = spawnHeadless(['--storage', dataDir(t), '--dht-bootstrap', '127.0.0.1:1'])
  t.is(await lever.exited, WORKER_EXIT_PROTOCOL_MISMATCH, 'a test lever without --dev is refused')
})

test('started without a pipe, the back end listens beside its own store and says where', { timeout: scaled(30000) }, async (t) => {
  const dir = dataDir(t)
  const run = spawnHeadless(['--storage', dir, '--dev'])
  t.teardown(() => { run.child.kill('SIGKILL') })
  const socket = await run.listening(scaled(20000))
  t.ok(fs.existsSync(path.join(dir, 'run', 'daemon.lock')), 'the profile lock of the data folder it was given')
  // Windows listens on a named pipe, which has no file to stat; the client below shows it is bound.
  if (process.platform === 'win32') {
    t.ok(socket.startsWith('\\\\.\\pipe\\'), 'and it names a pipe')
  } else {
    t.ok(fs.statSync(socket).isSocket(), 'and the socket it names is bound')
    t.is(fs.statSync(path.join(dir, 'app-storage')).mode & 0o777, 0o700, 'the store it created is the owner\'s alone')
  }
  const record = parseRunRecord(fs.readFileSync(path.join(dir, 'run', 'daemon.json'), 'utf8'))
  t.is(record?.socket, socket, 'its run record names that socket')
  t.is(record?.pid, run.child.pid, 'and its process')
  const viaRecord = connectClient(record.socket)
  await waitFor(() => viaRecord.of('hello-ack')[0], 5000)
  t.is(viaRecord.of('hello-ack')[0].appVersion, record.version, 'a client of that socket is told the version the record names')
  viaRecord.close()
  const second = spawnHeadless(['--storage', dir, '--dev'])
  t.is(await second.exited, WORKER_EXIT_ALREADY_RUNNING, 'a second start on the same profile says it is already running')
  const service = spawnHeadless(['--storage', dir, '--dev', '--service'])
  t.is(await service.exited, 0, 'started by the service it ends cleanly, so the service manager does not start it again')
})

const kekHex = () => crypto.randomBytes(32).toString('hex')
const keyForms = (hex) => {
  const raw = Buffer.from(hex, 'hex')
  return { hex, base64: raw.toString('base64'), bytes: raw.toString('latin1') }
}

// The process's own stdout and stderr, at the most verbose level, across every path a key takes:
// a frame that is not JSON, a key of the wrong length, a wrong key, and the right one.
test('a back end waits for its key, unlocks over the socket, and never prints a key', { timeout: scaled(90000) }, async (t) => {
  const dir = dataDir(t)
  const kek = kekHex()
  const wrong = kekHex()
  const first = spawnHeadless(['--storage', dir, '--dev', '--verbose'])
  t.teardown(() => { first.child.kill('SIGKILL') })
  const a = connectClient(await first.listening(scaled(20000)))
  t.alike((await a.call('identity:status')).data, { locked: true, code: 'IDENTITY_AWAITING_KEY', restore: null, twin: null }, 'waiting, and says why')
  t.is((await a.call('spaces:list')).code, 'NOT_FOUND', 'the data layer is not served before the key')
  t.is((await a.call('space:pending-requests', { spaceId: 'x' })).code, 'NOT_FOUND', 'nor a membership decision')
  a.writeRaw(kek + '\n')
  t.is((await a.call('identity:unlock', { kek: kek.slice(1) })).code, 'INVALID_ARGUMENT', 'a key of the wrong length')
  t.alike((await a.call('identity:unlock', { kek })).data, { ok: true }, 'the key boots it in place')
  t.alike((await a.call('identity:status')).data, { locked: false, code: null, restore: null, twin: null })
  t.ok(Array.isArray((await a.call('spaces:list')).data), 'and the data layer answers')
  t.is((await a.call('identity:unlock', { kek })).code, 'NOT_AUTHORIZED', 'a second unlock is refused')
  t.ok(a.of('event:worker-ready').length >= 2, 'told it was up while waiting, and again once booted')
  a.close()
  first.child.kill('SIGKILL')
  await first.exited

  const second = spawnHeadless(['--storage', dir, '--dev', '--verbose'])
  t.teardown(() => { second.child.kill('SIGKILL') })
  const b = connectClient(await second.listening(scaled(20000)))
  t.is((await b.call('identity:unlock', { kek: wrong })).code, 'IDENTITY_UNLOCK_FAILED', 'a wrong key is refused')
  t.alike((await b.call('identity:status')).data, { locked: true, code: 'IDENTITY_UNLOCK_FAILED', restore: null, twin: null }, 'and the worker is locked, saying why')
  t.alike((await b.call('identity:unlock', { kek })).data, { ok: true }, 'the right one, no restart')
  b.close()

  const logFile = path.join(dir, 'backend.log')
  const kept = fs.readFileSync(logFile, 'utf8')
  t.ok(kept.includes('identity:unlock'), 'the back end keeps its own log beside the store')
  t.absent(fs.existsSync(path.join(dir, 'app-storage', 'backend.log')), 'never inside the store directory')
  if (process.platform !== 'win32') t.is(fs.statSync(logFile).mode & 0o777, 0o600, 'and it is the owner\'s alone')
  const printed = first.stdout() + first.stderr() + second.stdout() + second.stderr() + kept
  t.ok(printed.includes('identity:unlock'), 'the requests were logged')
  for (const key of [kek, wrong]) {
    for (const [form, text] of Object.entries(keyForms(key))) t.absent(printed.includes(text.slice(0, 12)), `no ${form} form of a key`)
  }
})

// The file store stands in for the system store here, so no run of this suite reads or writes an item
// in the user's own: the worker treats both through one interface (src/shared/core/key-store.js).
test('a back end stores the key a client handed it, and the next start opens with no client', { timeout: scaled(120000) }, async (t) => {
  const dir = dataDir(t)
  const kek = kekHex()
  const keyFile = path.join(dir, 'app-storage', 'kek.key')
  const first = spawnHeadless(['--storage', dir, '--dev', '--key-store', 'file'])
  t.teardown(() => { first.child.kill('SIGKILL') })
  const firstSocket = await first.listening(scaled(20000))
  const a = connectClient(firstSocket)
  await waitFor(() => (first.stdout() + first.stderr()).includes('no stored key, waiting for the app'), 10000)
  t.alike((await a.call('identity:status')).data, { locked: true, code: 'IDENTITY_AWAITING_KEY', restore: null, twin: null }, 'with no stored key it waits, as before')
  t.absent(fs.existsSync(keyFile), 'and mints none')
  t.alike((await a.call('identity:unlock', { kek })).data, { ok: true })
  await waitFor(() => fs.existsSync(keyFile), 10000)
  t.is(fs.readFileSync(keyFile, 'utf8').trim(), kek, 'the key that opened the identity is stored')
  if (process.platform !== 'win32') t.is(fs.statSync(keyFile).mode & 0o777, 0o600, 'for the owner alone')
  a.close()
  await stopCleanly(first.child, firstSocket)

  const second = spawnHeadless(['--storage', dir, '--dev', '--key-store', 'file'])
  t.teardown(() => { second.child.kill('SIGKILL') })
  const secondSocket = await second.listening(scaled(20000))
  const b = connectClient(secondSocket)
  await waitFor(async () => (await b.call('identity:status')).data?.locked === false, 60000)
  t.ok(Array.isArray((await b.call('spaces:list')).data), 'the data layer answers, and no client sent a key')
  t.is((await b.call('identity:unlock', { kek })).code, 'NOT_AUTHORIZED', 'a client\'s key is then refused as not waited for')
  b.close()
  await stopCleanly(second.child, secondSocket)

  const third = spawnHeadless(['--storage', dir, '--dev'])
  t.teardown(() => { third.child.kill('SIGKILL') })
  const c = connectClient(await third.listening(scaled(20000)))
  await new Promise((resolve) => setTimeout(resolve, scaled(1500)))
  t.is((await c.call('identity:status')).data.code, 'IDENTITY_AWAITING_KEY', 'a checkout told of no store reads none')
  c.close()

  const printed = [first, second, third].map((run) => run.stdout() + run.stderr()).join('') + fs.readFileSync(path.join(dir, 'backend.log'), 'utf8')
  for (const [form, text] of Object.entries(keyForms(kek))) t.absent(printed.includes(text.slice(0, 12)), `no ${form} form of the key is logged`)
})

test('a back end told to forget its stored key keeps running, and the next start waits for a client again', { timeout: scaled(120000) }, async (t) => {
  const dir = dataDir(t)
  const kek = kekHex()
  const keyFile = path.join(dir, 'app-storage', 'kek.key')
  const first = spawnHeadless(['--storage', dir, '--dev', '--key-store', 'file'])
  t.teardown(() => { first.child.kill('SIGKILL') })
  const firstSocket = await first.listening(scaled(20000))
  const a = connectClient(firstSocket)
  t.alike((await a.call('identity:unlock', { kek })).data, { ok: true })
  await waitFor(() => fs.existsSync(keyFile), 10000)
  t.alike((await a.call('identity:forget-key')).data, { removed: true })
  t.absent(fs.existsSync(keyFile), 'the stored key is gone')
  t.ok(Array.isArray((await a.call('spaces:list')).data), 'and the back end still serves with the key it holds')
  a.close()
  await stopCleanly(first.child, firstSocket)

  const second = spawnHeadless(['--storage', dir, '--dev', '--key-store', 'file'])
  t.teardown(() => { second.child.kill('SIGKILL') })
  const b = connectClient(await second.listening(scaled(20000)))
  await waitFor(() => (second.stdout() + second.stderr()).includes('no stored key, waiting for the app'), 10000)
  t.is((await b.call('identity:status')).data.code, 'IDENTITY_AWAITING_KEY', 'a start with no client finds no key')
  b.close()

  const none = spawnHeadless(['--storage', dataDir(t), '--dev'])
  t.teardown(() => { none.child.kill('SIGKILL') })
  const c = connectClient(await none.listening(scaled(20000)))
  t.alike((await c.call('identity:forget-key')).data, { removed: false }, 'a back end that keeps no key has none to remove')
  c.close()
})

// REGRESSION (FIX-FORGET-KEY-1: turning the login service off removed the only key that opened the
// identity, when the app had minted another because its own could not be read)
test('REGRESSION (FIX-FORGET-KEY-1): a back end opened by its stored key leaves an identity the app can open', { timeout: scaled(120000) }, async (t) => {
  const dir = dataDir(t)
  const stored = kekHex()
  const app = kekHex()
  const keyFile = path.join(dir, 'app-storage', 'kek.key')
  const start = async (args) => {
    const run = spawnHeadless(['--storage', dir, '--dev', ...args])
    t.teardown(() => { run.child.kill('SIGKILL') })
    const socket = await run.listening(scaled(20000))
    return { run, socket, client: connectClient(socket) }
  }
  const first = await start(['--key-store', 'file'])
  t.alike((await first.client.call('identity:unlock', { kek: stored })).data, { ok: true })
  const { personKey } = (await first.client.call('profile:set', { displayName: 'Ana' })).data
  await waitFor(() => fs.existsSync(keyFile), 10000)
  first.client.close()
  await stopCleanly(first.run.child, first.socket)

  const service = await start(['--key-store', 'file'])
  await waitFor(async () => (await service.client.call('identity:status')).data?.locked === false, 60000)
  t.alike((await service.client.call('identity:forget-key')).data, { removed: false }, 'kept while no client has shown a key')
  t.alike((await service.client.call('identity:forget-key', { kek: app })).data, { removed: true })
  t.absent(fs.existsSync(keyFile))
  service.client.close()
  await stopCleanly(service.run.child, service.socket)

  const own = await start([])
  t.alike((await own.client.call('identity:unlock', { kek: app })).data, { ok: true }, 'the app\'s own back end opens with the app\'s key')
  t.is((await own.client.call('profile:get')).data.personKey, personKey, 'on the same identity')
  own.client.close()
  const printed = [first, service, own].map(({ run }) => run.stdout() + run.stderr()).join('') + fs.readFileSync(path.join(dir, 'backend.log'), 'utf8')
  for (const key of [stored, app]) {
    for (const [form, text] of Object.entries(keyForms(key))) t.absent(printed.includes(text.slice(0, 12)), `no ${form} form of a key is logged`)
  }
})

test('a stored key that no longer fits locks the back end; the client\'s key opens it and replaces the stored one', { timeout: scaled(120000) }, async (t) => {
  const dir = dataDir(t)
  const kek = kekHex()
  const stale = kekHex()
  const keyFile = path.join(dir, 'app-storage', 'kek.key')
  const first = spawnHeadless(['--storage', dir, '--dev', '--key-store', 'file'])
  t.teardown(() => { first.child.kill('SIGKILL') })
  const firstSocket = await first.listening(scaled(20000))
  const a = connectClient(firstSocket)
  t.alike((await a.call('identity:unlock', { kek })).data, { ok: true })
  await waitFor(() => fs.existsSync(keyFile), 10000)
  a.close()
  await stopCleanly(first.child, firstSocket)
  fs.writeFileSync(keyFile, stale + '\n')

  const second = spawnHeadless(['--storage', dir, '--dev', '--key-store', 'file'])
  t.teardown(() => { second.child.kill('SIGKILL') })
  const secondSocket = await second.listening(scaled(20000))
  const b = connectClient(secondSocket)
  await waitFor(async () => (await b.call('identity:status')).data?.code === 'IDENTITY_UNLOCK_FAILED', 30000)
  t.pass('locked on the stored key, saying why')
  t.alike((await b.call('identity:unlock', { kek })).data, { ok: true }, 'the client\'s key opens it in place')
  await waitFor(() => fs.readFileSync(keyFile, 'utf8').trim() === kek, 10000)
  t.pass('and is the stored key from then on')
  b.close()
})

// A store that cannot be opened is not a lock: nothing a key or a recovery could change. The back
// end answers the unlock with the failure and exits, so a service manager sees it and the profile
// lock is free for the next start.
test('REGRESSION (FIX-UNLOCK-8: a boot that fails after the key ends the back end)', { timeout: scaled(60000) }, async (t) => {
  const dir = dataDir(t)
  const run = spawnHeadless(['--storage', dir, '--dev'])
  t.teardown(() => { run.child.kill('SIGKILL') })
  const client = connectClient(await run.listening(scaled(20000)))
  const store = path.join(dir, 'app-storage')
  fs.rmSync(store, { recursive: true, force: true })
  fs.writeFileSync(store, 'not a folder')
  const reply = await client.call('identity:unlock', { kek: kekHex() })
  t.ok(reply.code, 'the unlock is refused')
  t.absent(['IDENTITY_UNLOCK_FAILED', 'IDENTITY_PROVIDER_MISMATCH'].includes(reply.code), 'and not as a lock: ' + reply.code)
  const exit = await Promise.race([run.exited, new Promise((resolve) => setTimeout(() => resolve('still running'), scaled(15000)))])
  t.is(exit, WORKER_EXIT_BOOT_FAILED, 'the back end exits, saying its boot failed')
  client.close()
})

// A service manager's stop and a terminal's Ctrl+C: the same teardown a shutdown request runs, a
// clean exit, the profile lock released and the socket file gone.
test('SIGTERM and SIGINT stop a back end cleanly, waiting or unlocked', { skip: process.platform === 'win32', timeout: scaled(90000) }, async (t) => {
  const dir = dataDir(t)
  const kek = kekHex()
  const stops = [['SIGTERM', null], ['SIGINT', kek], ['SIGTERM', kek]]
  for (const [signal, key] of stops) {
    const run = spawnHeadless(['--storage', dir, '--dev'])
    t.teardown(() => { run.child.kill('SIGKILL') })
    const socket = await run.listening(scaled(20000))
    if (key) {
      const client = connectClient(socket)
      t.alike((await client.call('identity:unlock', { kek: key })).data, { ok: true })
      client.close()
    }
    run.child.kill(signal)
    t.is(await run.exited, 0, `${signal} ${key ? 'after the unlock' : 'while waiting'} exits 0`)
    t.absent(fs.existsSync(socket), 'and leaves no socket file')
    t.absent(fs.existsSync(path.join(dir, 'run', 'daemon.json')), 'and no run record')
  }
  const kept = fs.readFileSync(path.join(dir, 'backend.log'), 'utf8')
  t.is(kept.split('identity open, serving').length - 1, 2,
    'REGRESSION (FIX-2: an unlock left no line in a service\'s log): each unlock is logged at the default level')
  const again = spawnHeadless(['--storage', dir, '--dev'])
  t.teardown(() => { again.child.kill('SIGKILL') })
  t.ok(await again.listening(scaled(20000)), 'the lock was released: the next start takes it')
  again.child.kill('SIGTERM')
  t.is(await again.exited, 0)
})

// Two back ends with no window between them, each unlocked by the harness over its socket: they
// share a space and a file's listing, and one keeps running after its last client has gone.
test('headless back ends share a space, and one outlives its last client', { timeout: scaled(180000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const A = await launchPeer(t, { bootstrap, displayName: 'Alice', transport: 'headless' })
  const B = await launchPeer(t, { bootstrap, displayName: 'Bob', transport: 'headless' })
  t.alike(await A.request('identity:status'), { locked: false, code: null, restore: null, twin: null }, 'unlocked by the harness')
  const spaceId = await connectInSpace(t, A, B)

  const src = path.join(tmpDir('mirall-headless-src', t), 'note.txt')
  fs.writeFileSync(src, 'a small file')
  await A.request('files:add', { spaceId, filePath: src, fileName: 'note.txt', fileSize: fs.statSync(src).size })
  const entry = await waitForCatalogEntry(B, spaceId, '/note.txt')
  t.is(entry.status, 'remote', 'Bob lists the file Alice shared')

  const child = A.sidecar._process
  const socket = A.socketPath()
  A.disconnect()
  await new Promise((resolve) => setTimeout(resolve, scaled(1500)))
  t.is(child.exitCode, null, 'the back end is still running with no client attached')

  const again = connectClient(socket)
  const spaces = (await again.call('spaces:list')).data
  t.ok(spaces.some((s) => s.spaceId === spaceId), 'a new client reads the space it left behind')
  again.close()

  t.is(await stopCleanly(child, socket), 0, 'and it stops cleanly when told to')
  t.absent(fs.existsSync(path.join(path.dirname(A.storage), 'run', 'daemon.json')), 'taking its run record with it')
})

// The owner probe as the app starts it: the shipped runtime, the probe's own entry.
const holdPipe = (pipeName) => holdOwnedPipe(pipeName, { run: (name) => new Sidecar(path.resolve('.' + PIPE_OWNER_PROBE_SPEC), [name], { stdio: 'ignore' }), answerMs: scaled(10000) })

// What this process creates on Windows is owned by its token's default owner, and so are the pipes
// of the back end it starts. For a process started elevated that is usually the Administrators
// group, but not everywhere: an elevated session whose default owner is the user still makes pipes
// that are this user's. So the token is asked, not whether the session is elevated.
const ADMINISTRATORS_SID = 'S-1-5-32-544'
function administratorsOwnOurPipes() {
  if (process.platform !== 'win32') return false
  const owner = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', '[Security.Principal.WindowsIdentity]::GetCurrent().Owner.Value'], { encoding: 'utf8' })
  return owner.trim() === ADMINISTRATORS_SID
}
const ADMIN_OWNED = administratorsOwnOurPipes()

// What the desktop app does on a profile a back end already serves, driven from main's own modules
// against a real one: the record leads to the socket, its owner is read (on Windows by the real
// probe), and the hello-ack states the data folder, the version and the channel the app compares
// with its own.
test('the app finds a running back end by its record, and tells another build apart', { skip: ADMIN_OWNED, timeout: scaled(60000) }, async (t) => {
  const dir = dataDir(t)
  const run = spawnHeadless(['--storage', dir, '--dev'])
  t.teardown(() => { run.child.kill('SIGKILL') })
  const socket = await run.listening(scaled(20000))
  const storage = path.join(dir, 'app-storage')
  const version = versionLabel({ dev: true, appVersion: pkg.version })

  const found = await discoverBackend(storage, { version, channel: 'dev', holdPipe })
  t.is(found.verdict, 'attach', 'found by its record, owner, folder, version and channel checked')
  t.is(found.socket, socket)
  t.is(typeof found.release, process.platform === 'win32' ? 'function' : 'undefined', 'a pipe comes with main’s own connection to it, a socket file with none')
  t.is(typeof found.confirm, typeof found.release, 'and with the confirmation that connection gives')
  await found.confirm?.()
  found.release?.()
  t.is((await discoverBackend(storage, { version, channel: 'prod', holdPipe })).verdict, 'other-version', 'an installed app at the same version text does not use it')
  t.alike(await discoverBackend(storage, { version: version + '-other', holdPipe }), { verdict: 'other-version', version }, 'another build is told apart by the text alone')
  t.is(await stopCleanly(run.child, socket), 0)
})

// The connection main keeps to a pipe it uses (src/main/pipe-owner.js), against a real back end: it
// stays silent while the owner is read, then asks under a fresh id, and is answered each time.
// Without the owner probe, so it runs wherever a back end does, an elevated Windows session included.
test('a real back end answers main’s kept connection, silent at first, for as long as it runs', { timeout: scaled(60000) }, async (t) => {
  const dir = dataDir(t)
  const run = spawnHeadless(['--storage', dir, '--dev'])
  t.teardown(() => { run.child.kill('SIGKILL') })
  const socket = await run.listening(scaled(20000))
  const anchor = await openAnchor(socket)
  t.ok(anchor, 'connected')
  await new Promise((resolve) => setTimeout(resolve, 1500))
  await anchor.confirm()
  t.pass('answered after a silence longer than an owner read takes')
  await anchor.confirm()
  t.pass('and again on the same connection')
  t.alike((await requestOverSocket(socket, 'identity:status', {}, { confirm: anchor.confirm })).locked, true, 'a second connection is used once the first confirmed it')
  t.is(await stopCleanly(run.child, socket), 0, 'a back end with main’s connection open still stops when told')
  await t.exception(anchor.confirm(), 'and a stopped back end confirms nothing')
})

// A pipe is this user's only when this user is its recorded owner. A pipe the Administrators group
// owns names no one: the app does not use it, elevated or not.
test('a back end whose pipe the Administrators group owns is never used: it is not this user’s', { skip: !ADMIN_OWNED, timeout: scaled(60000) }, async (t) => {
  const dir = dataDir(t)
  const run = spawnHeadless(['--storage', dir, '--dev'])
  t.teardown(() => { run.child.kill('SIGKILL') })
  const socket = await run.listening(scaled(20000))
  const version = versionLabel({ dev: true, appVersion: pkg.version })

  t.is((await greetOverSocket(socket)).appVersion, version, 'it runs, and answers at this build\'s version')
  t.alike(await discoverBackend(path.join(dir, 'app-storage'), { version, channel: 'dev', holdPipe }), { verdict: 'none' }, 'and its record leads main nowhere')
  t.is(await stopCleanly(run.child, socket), 0)
})

// A host that did not spawn the back end, with main's own client: the key opens the waiting
// identity, the data layer answers, and the back end outlives every one of those clients.
test('a client the back end did not spawn opens it and leaves it running', { timeout: scaled(90000) }, async (t) => {
  const dir = dataDir(t)
  const run = spawnHeadless(['--storage', dir, '--dev'])
  t.teardown(() => { run.child.kill('SIGKILL') })
  const socket = await run.listening(scaled(20000))

  t.is((await greetOverSocket(socket)).dataDir, fs.realpathSync.native(dir), 'the ack names the data folder it serves, resolved')
  t.is(await openIdentity(socket, { kek: kekHex(), relaySeed: null }), true, 'the waiting identity opens with the key')
  t.alike(await requestOverSocket(socket, 'identity:status'), { locked: false, code: null, restore: null, twin: null })
  t.is(await openIdentity(socket, { kek: kekHex(), relaySeed: null }), true, 'an open identity is sent nothing: another key would have been refused')
  t.ok(Array.isArray(await requestOverSocket(socket, 'spaces:list')), 'and the data layer answers')
  const roots = await requestOverSocket(socket, 'folders:reveal-roots')
  t.ok(Array.isArray(roots.roots) && roots.host === 'daemon', 'the reveal roots a host that did not spawn it asks for')

  await new Promise((resolve) => setTimeout(resolve, scaled(1500)))
  t.is(run.child.exitCode, null, 'the back end is still running with every one of those clients gone')
  const again = connectClient(socket)
  t.alike((await again.call('identity:status')).data, { locked: false, code: null, restore: null, twin: null }, 'and still answers')
  again.close()
  t.is(await stopCleanly(run.child, socket), 0, 'and it stops cleanly when told to')
  t.absent(fs.existsSync(path.join(dir, 'run', 'daemon.json')), 'taking its run record with it')
})
