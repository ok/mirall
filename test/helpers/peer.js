import Sidecar from 'bare-sidecar'
import crypto from 'crypto'
import fs from 'fs'
import net from 'net'
import path from 'path'
import { scaled, summarize, tail, TIMING } from './timing.js'
import { tmpDir } from './tmp.js'
import { createEventLog } from './event-log.js'
import { IPC_PROTOCOL_VERSION, IPC_PROTOCOL_MIN_SUPPORTED } from '../../src/shared/contract/ipc-frames.js'
import { spawnHeadless, stopCleanly } from './headless.js'

// A full client = the REAL worker (src/worker/main.js) run as a bare subprocess
// via bare-sidecar, driven over its NDJSON IPC (the same protocol Electron main
// uses). The test orchestrator runs under Node (brittle-node); only the worker
// runs under Bare. This is the most faithful two-client harness. Events the worker
// emits before launchPeer resolves are kept for the caller's first matching waitFor.

const WORKER_ENTRY = path.resolve('src/worker/main.js')

// Every peer boots with an identity: a space is only created when the worker holds a master
// secret, and production always does. Keyed by storage dir rather than minted per launch —
// relaunching against the same storage (the offline-window pattern) must present the KEK that
// wrapped that dir's identity.enc, or the worker locks with 'identity unlock failed'.
const kekByStorage = new Map()
function kekFor(storage) {
  let kek = kekByStorage.get(storage)
  if (!kek) { kek = crypto.randomBytes(32).toString('hex'); kekByStorage.set(storage, kek) }
  return kek
}

const tmp = (label) => tmpDir(`mirall-peer-${label}`)

// The worker's own file watchers are off unless a test asks for them (`flags: { testFileWatchersOff:
// false }`): most flow tests deliver the file events themselves (event:*-fs-event), and a real
// watcher on the same folder would deliver each of their writes a second time.
const WATCHERS_OFF = { testFileWatchersOff: true }

// Which wire a peer's requests and events travel. 'pipe' is the spawn pipe the worker was started
// on; 'socket' is a connection to the worker's own socket, the way a window reaches it, with the
// spawn pipe left to the host's frames. 'headless' starts the worker with no spawn pipe at all, from
// a command line (headless.js). On every wire the key travels as the desktop app sends it: never on
// the bootstrap, but in identity:unlock over the peer's own connection, which is a host client.
const TRANSPORTS = ['pipe', 'socket', 'headless']
const DEFAULT_TRANSPORT = TRANSPORTS.includes(process.env.MIRALL_TEST_IPC_TRANSPORT) ? process.env.MIRALL_TEST_IPC_TRANSPORT : 'pipe'

// The command line that stands in for the bootstrap frame: the data folder the store sits in, the
// local DHT, and every other lever this peer's bootstrap would carry. The key and the relay seed are
// not among them; they travel in identity:unlock.
function headlessArgs({ storage, downloads, bootstrap, flags }) {
  if (path.basename(storage) !== 'app-storage') {
    throw new Error('the headless transport opens <data folder>/app-storage, as the desktop app does: ' + storage)
  }
  const { identityKEK: _kek, relaySeed: _seed, ...levers } = flags
  const args = ['--storage', path.dirname(storage), '--dev', '--runtime-config',
    JSON.stringify({ appVersion: '0.0.0-test', verbose: false, downloadFolder: downloads, ...levers })]
  if (bootstrap) args.push('--dht-bootstrap', bootstrap.map((node) => (typeof node === 'string' ? node : `${node.host}:${node.port}`)).join(','))
  return args
}

function helloLine(name) {
  return JSON.stringify({
    type: 'hello',
    protocolVersion: IPC_PROTOCOL_VERSION,
    protocolMin: IPC_PROTOCOL_MIN_SUPPORTED,
    protocolMax: IPC_PROTOCOL_VERSION,
    client: { kind: 'test', name, version: '0.0.0-test' },
  }) + '\n'
}

function frameLines(onFrame) {
  let buf = ''
  return (chunk) => {
    buf += chunk.toString()
    let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      if (!line.trim()) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      onFrame(msg)
    }
  }
}

// A worker started on `storage` and given its handshake, and nothing else — not even its key: for a
// test about what a worker does when it cannot have the profile. Resolves with the code it exits with.
export function spawnBareWorker(t, { storage, downloads = tmp('dl'), flags = {} }) {
  const sidecar = new Sidecar(WORKER_ENTRY, { stdio: 'pipe' })
  installExitBackstop()
  const child = sidecar._process
  if (child) liveChildren.add(child)
  sidecar.stdout.on('data', () => {})
  sidecar.stderr.on('data', () => {})
  sidecar.on('error', () => {})
  const exited = new Promise((resolve) => sidecar.once('exit', (code) => { liveChildren.delete(child); resolve(code) }))
  t.teardown(() => { try { sidecar.destroy() } catch {} })
  sidecar.write(helloLine('flow-harness'))
  sidecar.write(JSON.stringify({
    type: 'bootstrap', storage, appVersion: '0.0.0-test', dev: true, verbose: false, downloadFolder: downloads,
    ...WATCHERS_OFF, ...flags,
  }) + '\n')
  return { sidecar, exited }
}

function listingEntries(listing) {
  if (!listing || !Array.isArray(listing.entries)) throw new Error('files:list did not answer a listing envelope: ' + summarize(listing))
  return listing.entries
}

// Poll until OS process `pid` is gone (signal 0 = existence probe; ESRCH ⇒ dead).
// Used to assert a worker subprocess actually exits — a worker that survives is
// the same orphan-at-100%-CPU bug we guard against in production.
export async function waitForWorkerExit(pid, ms = 5000, every = 50) {
  const start = Date.now()
  for (;;) {
    try { process.kill(pid, 0) } catch { return true }
    if (Date.now() - start > ms) return false
    await new Promise((r) => setTimeout(r, every))
  }
}

// Backstop mirroring production's exit reaper: the flow suite runs in one process, and a fatal
// death or a SIGINT exits it before teardowns run — orphaned workers then starve later runs.
const liveChildren = new Set()

// Every launched peer until its teardown, so a failure on one can show what the others logged: the
// reason a wait on Alice never ends is as often on Bob's side.
const livePeers = new Set()
function stderrTails(peers) {
  return [...peers].map((p) => `--- ${p.displayName} worker stderr (tail) ---\n${tail(p.readStderr())}`).join('\n')
}

// How long a lost connection waits for the worker's exit before it is reported without one.
const EXIT_CODE_WAIT_MS = 1000
let exitBackstopInstalled = false
function installExitBackstop() {
  if (exitBackstopInstalled) return
  exitBackstopInstalled = true
  process.on('exit', () => {
    for (const child of liveChildren) { try { child.kill('SIGKILL') } catch {} }
  })
}

// `bootSettleMs` holds the boot window open past profile:set, so a test can make an edge the
// worker consumes right after boot land inside the window on any machine. `unlock: false` returns
// the peer while its worker still waits for its key, for a test that hands one over itself.
// `keyOnBootstrap` puts the key and relay seed on the spawn frame instead and sends no unlock, which
// only the test that the worker ignores them there does.
export async function launchPeer(t, {
  bootstrap, displayName = 'Peer', debug = false, storage, downloads, flags = {}, bootSettleMs = 0, setProfile = true,
  transport = DEFAULT_TRANSPORT, unlock = true, keyOnBootstrap = false,
} = {}) {
  // When storage/downloads are passed in, the caller owns their lifetime (used
  // to relaunch a peer with the same identity + drive after an offline window).
  const ownsDirs = !storage
  // Mirror production layout: the corestore lives at <userData>/app-storage, so
  // identity.enc (which the worker writes to dirname(storagePath)) lands in the
  // peer's OWN dir. A bare tmp('store') would put it in the shared os.tmpdir(),
  // where peers with different KEKs collide on one identity.enc and fail to boot
  // in identity mode.
  storage = storage || path.join(tmp('peer'), 'app-storage')
  downloads = downloads || tmp('dl')
  // Every worker is unlocked with a KEK, as main's are; one never handed it waits.
  flags = { identityKEK: kekFor(storage), ...WATCHERS_OFF, ...flags }
  const headless = transport === 'headless'
  if (headless && keyOnBootstrap) throw new Error('a headless worker has no bootstrap frame to carry its key')
  const { identityKEK: _kek, relaySeed: _seed, ...keyless } = flags
  const run = headless ? spawnHeadless(headlessArgs({ storage, downloads, bootstrap, flags })) : null
  const sidecar = headless ? null : new Sidecar(WORKER_ENTRY, { stdio: 'pipe' })
  installExitBackstop()
  const child = headless ? run.child : sidecar._process
  if (child) {
    liveChildren.add(child)
    child.on('exit', () => liveChildren.delete(child))
  }
  const stdio = headless ? child : sidecar

  // Capture stderr (where the logger's warn/error land) so tests can assert on log
  // noise; the listener also drains the pipe so its buffer never blocks the worker.
  const stderrChunks = []
  stdio.stderr.on('data', (d) => {
    stderrChunks.push(d.toString())
    if (debug) process.stderr.write(d)
  })
  // Stdout carries what dependencies print with console.log (hypercore reports a fork there).
  const stdoutChunks = []
  stdio.stdout.on('data', (d) => {
    stdoutChunks.push(d.toString())
    if (debug) process.stdout.write(d)
  })

  const pending = new Map()
  const events = createEventLog()
  let id = 0
  let alive = true
  let wire = transport === 'pipe' ? sidecar : null

  // A connection the test did not end itself is reported with what the worker left behind: how its
  // process ended and the tail of its stderr. The connection closes a moment before the process is
  // reaped, so the report waits briefly for the exit.
  const OWN_ENDINGS = ['killed', 'teardown']
  const exitState = () => {
    if (!child) return 'no worker process'
    if (child.exitCode !== null) return 'worker exited with code ' + child.exitCode
    if (child.signalCode !== null) return 'worker ended by ' + child.signalCode
    return 'worker still running'
  }
  function die(reason) {
    if (!alive) return
    alive = false
    const waiting = [...pending.values()]
    pending.clear()
    if (waiting.length === 0) return
    const fail = () => {
      const err = new Error(OWN_ENDINGS.includes(reason)
        ? 'peer not available: ' + reason
        : `peer not available: ${reason} (${displayName}: ${exitState()})\n--- ${displayName} worker stderr (tail) ---\n${tail(stderrChunks.join(''))}`)
      for (const { reject } of waiting) reject(err)
    }
    const exited = !child || child.exitCode !== null || child.signalCode !== null
    if (OWN_ENDINGS.includes(reason) || exited) return fail()
    const timer = setTimeout(fail, EXIT_CODE_WAIT_MS)
    child.once('exit', () => { clearTimeout(timer); fail() })
  }
  if (headless) {
    child.on('exit', () => die('exit'))
  } else {
    sidecar.on('end', () => die('end'))
    sidecar.on('close', () => die('close'))
    sidecar.on('error', () => die('error'))
  }

  let lastSeq = 0
  let lastEpoch = null
  function onFrame(msg) {
    // Where this peer has read to. A client that cannot reload — a CLI, an MCP bridge — has no
    // other way back after a dropped connection, so the harness tracks the cursor one would.
    if (typeof msg.seq === 'number') lastSeq = msg.seq
    if (msg.type === 'event:worker-ready' && typeof msg.epoch === 'string') lastEpoch = msg.epoch
    if (msg.type === 'response' && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(Object.assign(new Error(msg.error), { code: msg.code }))
      else resolve(msg.data)
    } else if (typeof msg.type === 'string' && msg.type.startsWith('event:')) {
      events.deliver(msg)
    }
  }

  // Armed deadlines of waitFor. A test that proves an event never comes leaves its wait open, and a
  // timer left running holds the whole process until it fires, long after the last test ended.
  const waits = new Set()

  let socketPath = null
  function openSocket(announced) {
    socketPath = announced
    if (transport === 'pipe' || wire) return
    const socket = net.connect(announced)
    socket.on('data', frameLines((msg) => {
      if (msg.type === 'keepalive') { socket.write('{"type":"keepalive-ack"}\n'); return }
      onFrame(msg)
    }))
    socket.on('error', () => {})
    socket.on('close', () => die('socket closed'))
    socket.write(helloLine('flow-harness'))
    wire = socket
  }

  sidecar?.on('data', frameLines((msg) => {
    if (msg.type === 'main-request' && msg.command === 'socket:listening') openSocket(msg.args.path)
    else if (transport === 'pipe') onFrame(msg)
  }))

  const peer = {
    displayName,
    // The coordinates a resuming client sends back: the stream it was reading, and how far.
    cursor: () => ({ epoch: lastEpoch, since: lastSeq }),
    storage,
    downloads,
    // A headless peer has no sidecar; its process stands in where a test reads the pid or kills it.
    sidecar: sidecar ?? { _process: child, destroy: () => child.kill('SIGKILL') },
    transport,
    // Where the worker said it listens, once it has.
    socketPath: () => socketPath,
    request(type, args = {}) {
      if (!alive) return Promise.reject(new Error('peer not available (killed)'))
      if (!wire) return Promise.reject(new Error('peer not available (no socket yet)'))
      return new Promise((resolve, reject) => {
        const mid = 'r' + (id++)
        pending.set(mid, { resolve, reject })
        wire.write(JSON.stringify({ id: mid, type, ...args }) + '\n')
      })
    },
    on(type, cb) { return events.on(type, cb) },
    // Resolves with the first `type` event matching `pred` that the worker emitted either during
    // boot (before launchPeer resolved) or after this call. A relaunched worker can complete a
    // whole round trip inside its own boot — a pending joiner knocks from the swarm start and can
    // be denied or granted before worker-ready — and the caller cannot be listening yet. Boot
    // events are handed out once each. Events emitted between launchPeer returning and this call
    // are not seen: attach the wait before triggering the action.
    waitFor(type, pred = () => true, ms = 20000) {
      const deadline = scaled(ms)
      const fromBoot = events.takeFromBacklog(type, pred)
      if (fromBoot) return Promise.resolve(fromBoot)
      return new Promise((resolve, reject) => {
        let seen = 0
        let off = () => {}
        const to = setTimeout(() => {
          waits.delete(to)
          off()
          reject(new Error(
            `timeout waiting for ${type} after ${deadline}ms (${displayName}: saw ${seen} ${type} event(s) after the wait was attached, none matched)\n` +
            `  ${events.summary()}\n` +
            stderrTails([peer, ...[...livePeers].filter((p) => p !== peer)])
          ))
        }, deadline)
        waits.add(to)
        off = events.on(type, (m) => {
          seen++
          if (!pred(m)) return
          clearTimeout(to); waits.delete(to); off(); resolve(m)
        })
      })
    },
    // Everything the worker has written to stderr so far (logger warn/error).
    readStderr() { return stderrChunks.join('') },
    readStdout() { return stdoutChunks.join('') },
    // Closes this peer's own connection and leaves the worker running; the peer object is done with.
    // Only a worker reached over its socket has a connection of its own to close.
    disconnect() {
      if (transport === 'pipe') throw new Error('a pipe peer has no connection of its own to close')
      wire?.destroy()
    },
    // Hard-disconnect: kills the worker subprocess (simulates going offline).
    kill() { die('killed'); try { peer.sidecar.destroy() } catch {} },
    // Poll a request until `pred(result)` holds (for eventually-consistent state).
    async until(type, args, pred, { ms = 20000, every = 150 } = {}) {
      const deadline = scaled(ms)
      const start = Date.now()
      let last = null
      let lastErr = null
      for (;;) {
        last = await peer.request(type, args).then((r) => r, (e) => { lastErr = e; return null })
        if (last != null && pred(last)) {
          if (TIMING && Date.now() - start > 1000) {
            console.error(`[timing] until(${type}) on ${displayName} resolved in ${Date.now() - start}ms`)
          }
          return last
        }
        if (Date.now() - start > deadline) {
          throw new Error(
            `until() timed out on ${type} after ${deadline}ms (${displayName}).\n` +
            `  last value: ${summarize(last)}\n` +
            (lastErr ? `  last request error: ${lastErr.message}\n` : '') +
            `--- ${displayName} worker stderr (tail) ---\n${tail(stderrChunks.join(''))}`
          )
        }
        await new Promise((r) => setTimeout(r, every))
      }
    },
    // files:list answers a listing envelope; flow tests read its rows through these two, which
    // throw on any other shape, so a predicate never runs against the envelope by mistake.
    async files(spaceId) {
      return listingEntries(await peer.request('files:list', { spaceId }))
    },
    // Polls files:list until `pred(rows)` holds, and returns those rows.
    async untilFiles(spaceId, pred, opts) {
      const listing = await peer.until('files:list', { spaceId }, (res) => pred(listingEntries(res)), opts)
      return listing.entries
    },
  }

  // Boot: attach listeners (above) are live, introduce ourselves, send the bootstrap line, await
  // ready. The worker refuses every frame from a client that has not said what it is and on which
  // wire, so the harness is a third writer of the hello.
  if (headless) {
    openSocket(await run.listening(scaled(30000)))
  } else {
    sidecar.write(helloLine('flow-harness'))
    sidecar.write(JSON.stringify({
      type: 'bootstrap',
      storage,
      appVersion: '0.0.0-test',
      dev: true,
      verbose: false,
      downloadFolder: downloads,
      dhtBootstrap: bootstrap,
      // Runtime-config overrides for this peer (the bootstrap frame IS the runtime config).
      ...(keyOnBootstrap ? flags : keyless),
    }) + '\n')
  }
  await peer.waitFor('event:worker-ready')
  if (!keyOnBootstrap && unlock) await handOverKey(peer, { events, flags })
  // Fresh store has no profile → give the peer an identity. A locked worker serves no profile, so a
  // test booting into one skips this.
  if (setProfile) await peer.request('profile:set', { displayName, avatar: null })
  events.takeFromBacklog('event:worker-ready', () => true)
  if (bootSettleMs) await new Promise((r) => setTimeout(r, scaled(bootSettleMs)))
  events.seal()

  t.teardown(async () => {
    livePeers.delete(peer)
    for (const to of waits) clearTimeout(to)
    const pid = child?.pid
    // A headless back end is stopped the way its operator stops it on this system, and given the
    // same time to go as any other before the backstop below.
    if (headless) {
      die('teardown')
      await Promise.race([stopCleanly(child, socketPath).catch(() => {}), new Promise((resolve) => setTimeout(resolve, 4000))])
    } else {
      if (alive) { try { await peer.request('shutdown') } catch {} }
      die('teardown')
      try { sidecar.destroy() } catch {} // SIGTERM via bare-sidecar _destroy
    }
    // Guarantee the worker is reaped: a wedged worker (busy-looped event loop)
    // ignores both the graceful shutdown IPC and the SIGTERM bare dispatches on
    // that loop, and would orphan itself at 100% CPU — exactly the production
    // bug. Wait briefly, then force an uncatchable SIGKILL so the suite can never
    // accumulate orphans, and flag it loudly (brittle forbids assertions in
    // teardown; the dedicated worker-shutdown test is the hard regression guard).
    if (pid) {
      const exited = await waitForWorkerExit(pid, 4000)
      if (!exited) {
        try { process.kill(pid, 'SIGKILL') } catch {}
        console.error(`[peer] WORKER LEAK: pid ${pid} survived graceful shutdown + SIGTERM — SIGKILLed (see worker-shutdown.test.js)`)
      }
    }
    if (ownsDirs) {
      try { fs.rmSync(storage, { recursive: true, force: true }) } catch {}
      try { fs.rmSync(downloads, { recursive: true, force: true }) } catch {}
    }
  })

  livePeers.add(peer)
  return peer
}

// A worker greets a client while it still waits for its key; the greeting that counts is the one it
// sends once the key has booted it.
async function handOverKey(peer, { events, flags }) {
  events.takeFromBacklog('event:worker-ready', () => true)
  const ready = peer.waitFor('event:worker-ready', () => true, 60000)
  await peer.request('identity:unlock', { kek: flags.identityKEK, ...(flags.relaySeed ? { relaySeed: flags.relaySeed } : {}) })
  await ready
}

// Wait until each peer has PERSISTED the other as an approved member. Not `event:member-joined`:
// a joiner's first handshake is refused by the read gate (it isn't approved yet), so on the owner
// side the event only fires on the joiner's post-grant re-handshake — and nothing orders that
// against the grant itself. The persisted roster is the state every caller actually needs, and it
// is what the approval flow has always waited on.
export async function awaitMutualMembership(A, B, spaceId) {
  const aKey = (await A.request('profile:get')).personKey
  const bKey = (await B.request('profile:get')).personKey
  const persisted = (key) => (list) => {
    const s = list.find((x) => x.spaceId === spaceId)
    return !!(s && s.members.some((m) => m.publicKey === key && m.status !== 'pending' && !m.unverified))
  }
  await A.until('spaces:list', {}, persisted(bKey), { ms: 60000, every: 1000 })
  await B.until('spaces:list', {}, persisted(aKey), { ms: 60000, every: 1000 })
}

// A creates a space, invites B through an auto-approve link, B joins; resolves once both peers
// hold the other as a member. Returns the spaceId.
export async function connectInSpace(t, A, B, name = 'Test Space') {
  const space = await A.request('space:create', { name })
  // A plain link leaves B pending until a member approves. An auto-approve link is the
  // production equivalent of an open join; connectInSpaceWithApproval covers the manual path.
  const inviteCode = await A.request('space:invite', {
    spaceId: space.spaceId, autoAdmit: true, expiresInMs: 2 * 60 * 60 * 1000,
  })
  const bGranted = B.waitFor('event:membership-granted', (m) => m.spaceId === space.spaceId, 120000)
  await B.request('space:join', { inviteCode })
  await bGranted
  await awaitMutualMembership(A, B, space.spaceId)
  return space.spaceId
}

// Manual-approval variant: A creates a space, B joins through a plain link → pending, A receives
// the join request and approves it, then both converge as members.
export async function connectInSpaceWithApproval(t, A, B, name = 'Secure Space') {
  const space = await A.request('space:create', { name })
  const inviteCode = await A.request('space:invite', { spaceId: space.spaceId })
  const aGotRequest = A.waitFor('event:member-join-request', (m) => m.spaceId === space.spaceId, 120000)
  const bGranted = B.waitFor('event:membership-granted', (m) => m.spaceId === space.spaceId, 120000)
  await B.request('space:join', { inviteCode })
  const req = await aGotRequest
  await A.request('space:approve-member', { spaceId: space.spaceId, publicKey: req.publicKey })
  await bGranted
  await awaitMutualMembership(A, B, space.spaceId)
  return space.spaceId
}

// Wait until a peer's space catalog (files:list) contains `filePath`, returning
// the matched entry. Distinct from fixtures.js `waitForFile`, which polls the
// filesystem for a materialized mirror file — this polls the in-app catalog.
// A listing poke can fire before a peer's freshly published entry is
// actually readable from the replicated drive, and files:list no longer blocks
// on replication (it bounds each peer-drive read under a budget), so polling —
// not a single list after one event — is the reliable wait.
export async function waitForCatalogEntry(peer, spaceId, filePath, { ms = 60000, every = 250 } = {}) {
  const rows = await peer.untilFiles(spaceId, (list) => list.some((f) => f.path === filePath), { ms, every })
  return rows.find((f) => f.path === filePath)
}

// Add a further peer to an existing space (for 3+-peer flows). `owner` is the peer
// that mints the invite. In a 3+-peer topic the joiner can connect to a non-owner
// co-member first, and `member-joined` fires before membership is persisted — so
// we explicitly wait until the joiner has *persisted the owner* as a member, which
// is what it actually needs before it can replicate the owner's drive.
export async function addPeerToSpace(owner, joiner, spaceId) {
  const ownerKey = (await owner.request('profile:get')).personKey
  const joinerKey = (await joiner.request('profile:get')).personKey
  // Auto-approve, like connectInSpace: a plain link leaves the joiner pending until a member acts.
  const inviteCode = await owner.request('space:invite', {
    spaceId, autoAdmit: true, expiresInMs: 2 * 60 * 60 * 1000,
  })
  const granted = joiner.waitFor('event:membership-granted', (m) => m.spaceId === spaceId, 120000)
  await joiner.request('space:join', { inviteCode })
  await granted
  const persisted = (key) => (list) => {
    const s = list.find((x) => x.spaceId === spaceId)
    return !!(s && s.members.some((m) => m.publicKey === key && m.status !== 'pending' && !m.unverified))
  }
  await owner.until('spaces:list', {}, persisted(joinerKey), { ms: 60000, every: 1000 })
  await joiner.until('spaces:list', {}, persisted(ownerKey), { ms: 60000, every: 1000 })
}

// v2 (membership-approval) variant of addPeerToSpace: add a 3rd+ peer to an EXISTING
// approval space — the joiner lands pending, the owner approves it, both converge as
// members. Needed for multi-peer loose tests (loose discovery rides the approval SCK
// handout, so a pending joiner can't list the encrypted catalog). Returns the joiner's key.
export async function addApprovedPeer(owner, joiner, spaceId) {
  const ownerKey = (await owner.request('profile:get')).personKey
  const joinerKey = (await joiner.request('profile:get')).personKey
  const inviteCode = await owner.request('space:invite', { spaceId })
  const ownerGotRequest = owner.waitFor('event:member-join-request', (m) => m.spaceId === spaceId, 120000)
  const granted = joiner.waitFor('event:membership-granted', (m) => m.spaceId === spaceId, 120000)
  await joiner.request('space:join', { inviteCode })
  const req = await ownerGotRequest
  await owner.request('space:approve-member', { spaceId, publicKey: req.publicKey })
  await granted
  await joiner.until('spaces:list', {}, (list) => {
    const s = list.find((x) => x.spaceId === spaceId)
    return !!(s && s.members.some((m) => m.publicKey === ownerKey && m.status !== 'pending' && !m.unverified))
  }, { ms: 30000, every: 1000 })
  return joinerKey
}
