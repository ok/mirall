// The Bare worker host: spawning one, framing what goes down its spawn pipe, and reaping it.
//
// The spawn pipe is main's own: the hello, the bootstrap and shutdown go down it, and the worker's
// commands to main come back on it. No secret rides it. Windows do not use it — each reaches the
// worker over its own socket connection (window-connections.js), opened once the worker has said
// where it listens and main has handed it its identity key over a connection of its own
// (worker-request.js).
//
// Exactly one function writes to a worker pipe. A lost bootstrap is not survivable, so the spawn
// path treats a failed bootstrap write as a failed spawn rather than caching a worker nothing can
// talk to. A key that cannot be handed over is the same failure.
//
// A back end of this user's that already serves the profile at this build's version is used instead
// of a spawn (backend-discovery.js). Main did not start it, so it never writes it a frame, never
// signals it, and reads none of its output: it is handed the key if it waits for one, its windows
// connect to it, and on quit main only lets go of it. The one back end main replaces is its own
// login service's at another version, by restarting the service (backend-service.js).

const { app, ipcMain } = require('electron')
const { StringDecoder } = require('string_decoder')
const { logRing } = require('./log-ring.js')
const { isDebug } = require('./debug-gate.js')
const { isQuitting } = require('./quit-state.js')
const { sendToAll } = require('./logging.js')
const { createMainRequestRouter, revealRootsOf } = require('./main-requests.js')
const { createFailureGate } = require('./worker-bus-failure.js')
const { createWorkerRestart } = require('./lifecycle.js')
const { entrypointFor, pipeOwnerProbeEntrypoint } = require('./worker-entrypoints.js')
const { holdOwnedPipe } = require('./pipe-owner.js')
const { createWorkerFrameReader } = require('./ipc-frame.js')
const { createWindowConnections } = require('./window-connections.js')
const { requestOverSocket, helloFrame } = require('./worker-request.js')
const { readRunRecord, probeRunRecord, stopServing, openIdentity, handKey } = require('./backend-discovery.js')
const { envJson } = require('./env-json.js')
const { envOverride } = require('./env-overrides.js')
const { isVerbose } = require('./debug-gate.js')
const relaySecret = require('./relay-secret.js')
const { MAIN_REQUEST_FRAME } = require('../shared/contract/main-requests.js')
const { WORKER_SPECS } = require('../shared/contract/workers.js')
const { FRAME } = require('../shared/contract/ipc-frames.js')
const { CODES } = require('../shared/contract/errors.js')
const { WORKER_EXIT_ALREADY_RUNNING } = require('../shared/contract/exit-codes.js')
const { versionLabel, deriveChannel } = require('../shared/contract/release-channel.js')

const pkg = require('../../package.json')
const version = pkg.version
const upgrade = pkg.upgrade

const envNumber = (raw) => (raw ? Number(raw) : undefined)

// Per specifier: a worker this process spawned, or a back end it attached to ({ attached: true }).
const workers = new Map()
// A window connection to an attached back end that closes is the one sign main gets that it may have
// ended, so the back end is forgotten and the window's next start looks for one afresh.
const windowConnections = createWindowConnections({ onClosed: (worker) => { if (worker.attached) forgetAttached(worker, { lost: true }) } })

// A worker that has not said where it listens by now never will: it is wedged, and the window's
// respawn path deals with a spawn that did not come up.
const LISTENING_TIMEOUT_MS = 30000

// Where each live worker listens, settled by its socket:listening command and rejected by its exit.
const listening = new WeakMap()

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  promise.catch(() => {})
  return { promise, resolve, reject }
}

// Where each live worker has been started: settled once its socket is announced and it has taken
// its key, or rejected when either fails. A window connects only after this settles.
const started = new WeakMap()
// The code each spawned worker exited with, once it has.
const exitCodes = new WeakMap()
// The start in flight per specifier, which every window starting meanwhile joins.
const resolving = new Map()
// Specifiers whose attached back end went away under a window; the next start consumes the mark.
const returning = new Set()

// After a spawn exits as already running, the holder is looked for again at these intervals: it took
// the lock between main's look and the spawn, and it writes its run record just after it binds.
const HOLDER_LOOKS_MS = Object.freeze([250, 500, 1000])
// After an attached back end went away, the looks for its return before a spawn takes the lock: 8 s
// in all, on top of the window's own respawn delay, covering an owner who stops it (a close runs for
// up to 4 s before the lock is free) and starts it again by hand.
const RETURN_LOOKS_MS = Object.freeze([0, 500, 1000, 1500, 2000, 3000])
// After the login service was restarted, the looks for its new back end: 20 s in all, which covers
// an AppImage mounting itself and the Task Scheduler starting the task.
const SERVICE_LOOKS_MS = Object.freeze([500, 500, 1000, 1000, 2000, 2000, 3000, 5000, 5000])

function socketPathOf(worker) {
  const announced = listening.get(worker)
  if (!announced) return Promise.reject(new Error('worker is gone'))
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('worker did not open its socket')), LISTENING_TIMEOUT_MS)
    timer.unref?.()
  })
  return Promise.race([announced.promise, timeout]).finally(() => clearTimeout(timer))
}

// Bound by the entry. identityKEK is a getter, not a value: it is resolved inside whenReady, after
// this module is required but before the first spawn, and a spawn reads it then.
let getPear = null
let isDev = false
let identityKEK = () => null
let identityWeak = () => false
let holderLooksMs = HOLDER_LOOKS_MS
let returnLooksMs = RETURN_LOOKS_MS
let serviceLooksMs = SERVICE_LOOKS_MS
// How long turning the service off waits for a back end that is still starting, to ask it for the
// stored key's removal.
let keyAskStartMs = 5000
// Restarts this build's login service; false when there is none to restart.
let restartService = async () => false
// Whether this build's login service is installed: a back end the app attached to is then the
// service's, and the app's to restart.
let serviceInstalled = () => false
// Lets the system start the login service again and starts it; false when there is none.
let resumeService = async () => false
// Restarts the app into the update it already put in place, when that is the version named; false when
// it is not.
let relaunchInto = (_version) => false
// Unset: the discovery module's own bound for a holder that accepted and has not answered.
let busyAnswerMs = 0

function initWorkerHost(d) {
  getPear = d.getPear
  isDev = d.isDev
  identityKEK = d.identityKEK
  identityWeak = d.identityWeak ?? (() => false)
  holderLooksMs = d.holderLooksMs ?? HOLDER_LOOKS_MS
  returnLooksMs = d.returnLooksMs ?? RETURN_LOOKS_MS
  serviceLooksMs = d.serviceLooksMs ?? SERVICE_LOOKS_MS
  keyAskStartMs = d.keyAskStartMs ?? keyAskStartMs
  restartService = d.restartService ?? restartService
  serviceInstalled = d.serviceInstalled ?? serviceInstalled
  resumeService = d.resumeService ?? resumeService
  relaunchInto = d.relaunchInto ?? relaunchInto
  busyAnswerMs = d.busyAnswerMs ?? 0
}

// A reveal is authorized against the roots of the back end in use. A spawned worker pushes them on
// every change; an attached one never pushes, so it is asked each time, and one that cannot answer
// in time authorizes nothing beyond the home directory.
const REVEAL_ROOTS_ANSWER_MS = 5000

function revealRoots() {
  for (const worker of workers.values()) {
    if (!worker.attached) continue
    return requestOverSocket(worker.socketPath, 'folders:reveal-roots', {}, { answerTimeoutMs: REVEAL_ROOTS_ANSWER_MS, ...confirmed(worker) })
      .then(revealRootsOf, () => [])
  }
  return workerRevealRoots
}

// Whether the worker a window talks to runs on this machine. Every worker in `workers` was spawned
// by this process and announced a socket under its own userData, or is a back end found through
// this profile's run record whose socket passed the owner check, so each is local. Vouched per
// window, for the worker that window claimed: a daemon a window reaches otherwise is not in the map
// and is not vouched for.
function workerIsLocal(senderId) {
  const worker = windowConnections.workerOf(senderId)
  if (!worker) return false
  for (const spawned of workers.values()) if (spawned === worker) return true
  return false
}

// Download roots and mount paths, pushed by the worker (it owns the space and mount records). Main
// needs them to authorize "reveal in folder" for paths outside the home directory.
let workerRevealRoots = []

// === Worker frame writer + the worker→main request router ===

// The one path that puts a frame on the worker pipe — bootstrap and shutdown alike. Returns whether
// it went out: a lost bootstrap is not survivable (see getWorker). Sync failures only — an unserialisable frame, a stream that rejects the write;
// the async EPIPE of a write racing the worker's death arrives on worker.on('error') in getWorker.
// Failures take the worker-bus policy (worker-bus-failure.js); outside debug they are reported once
// per worker: every frame after a pipe goes bad fails the same way, and the repeats would evict
// the crash that explains them from the log ring; a respawned worker reports again.
const reportBusFailure = createFailureGate({ isDebug, isQuitting })
const writeFailureReported = new WeakSet()

function sendToWorker(worker, frame) {
  try {
    worker.write(Buffer.from(JSON.stringify(frame) + '\n'))
    return true
  } catch (err) {
    reportBusFailure(err,
      (text) => ['worker frame write failed:', frame.type, '-', text],
      (text) => {
        if (writeFailureReported.has(worker)) return
        writeFailureReported.add(worker)
        console.warn('worker frame write failed:', frame.type, '-', text, '- further failures for this worker are not logged')
      })
    return false
  }
}

// Declared before getWorker: the worker's data handler closes over this binding, and a spawn
// dispatched synchronously would otherwise read it in its temporal dead zone.
const mainRequests = createMainRequestRouter({
  setRevealRoots: (roots) => { workerRevealRoots = roots },
  onSocketListening: (worker, socketPath) => listening.get(worker)?.resolve(socketPath),
  isDebug,
  isQuitting,
})

// Asks every live worker to exit. Called once, from the quit sequence.
//
// 1. The shutdown frame lets the worker close the swarm and Bare.exit on its own.
// 2. Escalation covers a worker that cannot. The bare-sidecar Duplex has no kill(): destroy()
//    sends SIGTERM via the sidecar; a worker whose loop is starved cannot process the shutdown
//    frame OR a SIGTERM bare dispatches on that loop, so follow up with SIGKILL on the child.
//    Timers are unref'd so they never delay a clean exit; process.on('exit') is the backstop
//    when main exits before these fire.
// One worker, and resolves once it has actually gone. The escalation is unchanged and is what makes
// the promise certain to settle: the shutdown frame lets the worker close the swarm and exit
// itself, SIGTERM at 3s and SIGKILL at 5s cover one that cannot.
function stopWorker(worker) {
  return new Promise((resolve) => {
    worker.once('exit', resolve)
    sendToWorker(worker, { type: 'shutdown' })
    const child = worker._process
    setTimeout(() => { try { worker.destroy() } catch {} ; try { child?.kill('SIGTERM') } catch {} }, 3000).unref?.()
    setTimeout(() => { try { child?.kill('SIGKILL') } catch {} }, 5000).unref?.()
  })
}

// An attached back end is let go of, never asked to stop: it keeps running after the app quits.
function stopWorkers() {
  for (const [specifier, worker] of workers) {
    if (!worker.attached) { void stopWorker(worker); continue }
    workers.delete(specifier)
    windowConnections.disconnect(worker)
    worker.release?.()
  }
}

// The key the identity opens with and the relay seed it unseals, read when the request is made so a
// recovered key file or a relay change made before a restart is the one handed over.
function currentKey(storage) {
  const kek = identityKEK()
  return { kek, relaySeed: relaySecret.readRelaySeedHex(storage, kek) }
}

// A spawned worker's start: its socket is announced, then it is handed its key, and only then is the
// start settled, so a window never connects to a worker that still waits. A lock is a start; any
// other failure is a failed spawn, and the worker is stopped like any other (shutdown, then SIGTERM,
// then SIGKILL) and waited for before the start rejects: a worker still holding the profile lock
// would make its successor exit as already running. Its exit removes it from `workers`, so until
// then the quit backstop still covers it.
function startWorker(worker, specifier, key) {
  const run = socketPathOf(worker).then(async (socketPath) => {
    await handKey(socketPath, key)
    return socketPath
  }).catch(async (err) => {
    console.warn('worker start failed:', err.code || err.message)
    if (!exitCodes.has(worker)) await stopWorker(worker)
    throw err
  })
  run.catch(() => {})
  return run
}

function getWorker(specifier) {
  if (workers.has(specifier)) return workers.get(specifier)
  const p = getPear()
  const worker = p.run(entrypointFor(specifier), [])
  // A write racing the worker's death (the before-quit shutdown frame, a
  // relayed renderer frame) fails with an EPIPE that
  // arrives asynchronously as a stream 'error' event — the try/catch around
  // each worker.write() never sees it, and with no listener the emit throws
  // as an uncaught exception (Electron's error dialog). Consume it here;
  // cleanup runs off worker.once('exit') below either way.
  worker.on('error', (err) => {
    if (isDebug()) console.error('worker stream error (shutdown race):', err.message)
  })
  listening.set(worker, deferred())

  // Every environment hook main reads. All are unset in a normal run.
  //
  //   Test and development levers — ignored by a packaged build (see env-overrides.js)
  //     PEAR_DEV_SERVER_URL               load the renderer from a dev server
  //     MIRALL_VERBOSE                    verbose logging from launch
  //     MIRALL_DHT_BOOTSTRAP              a hermetic testnet instead of the public DHT
  //     MIRALL_DOWNLOAD_FOLDER            start from a known download folder
  //     MIRALL_WINDOW_BOUNDS              start from a known window size and position
  //     MIRALL_FE_BACKGROUND              open the window without taking focus
  //     MIRALL_FEATURE_FLAGS              feature flags without a build
  //     MIRALL_FORCE_A11Y                 the AX tree the frontend suite drives
  //     MIRALL_NO_DEVTOOLS                no devtools window
  //     MIRALL_LIST_FILES_CAP             most rows the whole-share read returns, lowered to
  //                                       pass it with a handful of files
  //     MIRALL_MAX_FILES_PER_SHARE        largest folder a user may share, lowered to reach
  //                                       the refusal with a handful of files
  //     MIRALL_DERIVE_DEBOUNCE_MS         how long the membership fold trails a write, raised to
  //                                       hold a request on screen after a co-member settles it
  //     MIRALL_FREE_UP_MIN_BYTES          reclaimable bytes that bring up Storage's "Free up",
  //                                       lowered to reach it on a fresh profile
  //     MIRALL_TEST_TIPS                  1 = offer every tip in turn, to show each one
  //     MIRALL_MANAGED_TEST_SIGNING_KEY   an extra organization signing key (hex) for a local fixture
  //     MIRALL_MANAGED_ALLOW_HTTP_LOOPBACK  1 = accept the local stack's http://127.0.0.1 API
  //     MIRALL_MANAGED_PREVIEW_TIMEOUT_MS, MIRALL_MANAGED_DRIVE_GRACE_MS, MIRALL_MANAGED_HTTPS_POLL_MS,
  //     MIRALL_MANAGED_REPORT_DELAY_MS, MIRALL_MANAGED_FORWARD_DELAY_MS
  //                                       shortened waits for the organization configuration
  //
  //   Behaviour levers, settable on a real install without a release
  //     MIRALL_FOREIGN_FULL_WALK_EVERY    1 = check every mirror in full, undoing the skip
  //     MIRALL_LIST_FULL_READ_EVERY       1 = re-read every catalog on every listing
  //
  // The worker's starting state from the host: it is sent once, before any request, and the worker
  // never asks main for these again. Host facts (storage, version, upgrade key, the OS downloads
  // folder) and the MIRALL_* test overrides, each of which is undefined unless its variable is set
  // so JSON drops it and the worker's own default stands. No secret, no preference and no feature
  // flag rides here: the identity key goes over a socket connection once the worker listens, and
  // the worker reads its settings.json and feature-flags.json itself. bootstrap-allowlist.test.js
  // pins the key set. shared/core/runtime-config.js is what reads the
  // result, and is the authority on what each field means once it lands.
  // The introduction, sent before the bootstrap and on the same pipe: it carries the wire version
  // the worker checks before it reads any other field, and it is what makes the handshake something
  // a client that is not this process can also complete. The bootstrap that follows stays
  // Electron's alone.
  //
  // No cursor: main parses no worker frames beyond its own control frames, so it has read nothing
  // to resume from. Each window resumes on its own connection's greeting.
  const hello = helloFrame()

  const bootstrap = {
    type: FRAME.BOOTSTRAP,
    storage: p.storage,
    appVersion: version,
    upgradeKey: upgrade || null,
    dev: isDev,
    verbose: isVerbose(),
    defaultDownloadFolder: app.getPath('downloads'),
    // A session override for the frontend harness; the stored folder is the worker's own.
    downloadFolder: envOverride('MIRALL_DOWNLOAD_FOLDER') || undefined,
    // Merged by the worker over feature-flags.json, so a dev run or the frontend suite can turn a
    // flag without a build.
    featureFlags: envJson('MIRALL_FEATURE_FLAGS', envOverride('MIRALL_FEATURE_FLAGS')) || undefined,
    dhtBootstrap: envJson('MIRALL_DHT_BOOTSTRAP', envOverride('MIRALL_DHT_BOOTSTRAP')),
    // Test/debug override for the share:list-files row cap (undefined → omitted by JSON →
    // the runtime-config default). Lets the frontend suite put a folder above it with a
    // handful of files; a bad value is caught by getListFilesCap's fail-safe.
    listFilesCap: envNumber(envOverride('MIRALL_LIST_FILES_CAP')),
    // Stops every peer catalog drain after this many entries and reports it unfinished, so the
    // frontend suite can hold a reachable member's file list incomplete. Read raw by the drain,
    // where only a positive count truncates.
    testTruncatePeerDrainAfter: envNumber(envOverride('MIRALL_TEST_TRUNCATE_PEER_DRAIN_AFTER')),
    // Every tip in turn, for the frontend suite to show each one (tips-service.js).
    testTips: envOverride('MIRALL_TEST_TIPS') === '1' || undefined,
    // The mirror-walk skip's rollback lever: 1 restores the pre-skip cadence without a release.
    foreignFullWalkEvery: envNumber(process.env.MIRALL_FOREIGN_FULL_WALK_EVERY),
    // The files:list memo's rollback lever, the same way: 1 re-reads every catalog on every listing.
    listFullReadEvery: envNumber(process.env.MIRALL_LIST_FULL_READ_EVERY),
    // Same idea for the add-folder admission gate, so the frontend suite can trip it with a
    // handful of files; a bad value is caught by getMaxFilesPerShare's fail-safe.
    maxFilesPerShare: envNumber(envOverride('MIRALL_MAX_FILES_PER_SHARE')),
    deriveDebounceMs: envNumber(envOverride('MIRALL_DERIVE_DEBOUNCE_MS')),
    freeUpMinBytes: envNumber(envOverride('MIRALL_FREE_UP_MIN_BYTES')),
    managedTestSigningKey: envOverride('MIRALL_MANAGED_TEST_SIGNING_KEY') || undefined,
    managedAllowHttpLoopback: envOverride('MIRALL_MANAGED_ALLOW_HTTP_LOOPBACK') === '1' || undefined,
    managedPreviewTimeoutMs: envNumber(envOverride('MIRALL_MANAGED_PREVIEW_TIMEOUT_MS')),
    managedDriveGraceMs: envNumber(envOverride('MIRALL_MANAGED_DRIVE_GRACE_MS')),
    managedHttpsPollMs: envNumber(envOverride('MIRALL_MANAGED_HTTPS_POLL_MS')),
    managedReportDelayMs: envNumber(envOverride('MIRALL_MANAGED_REPORT_DELAY_MS')),
    managedForwardDelayMs: envNumber(envOverride('MIRALL_MANAGED_FORWARD_DELAY_MS')),
    // No OS keychain holds the identity key here, so the backup is offered on day one.
    identityWeak: identityWeak(),
  }
  const key = currentKey(p.storage)
  // Neither frame's loss can be absorbed: without the hello the worker refuses everything that
  // follows, and without the bootstrap it has no storage path, and it never asks again. Caching such a worker would leave `pear:startWorker` reporting
  // success while every later renderer request hangs against a process that can never answer, so it
  // is torn down and the failure is raised — the next startWorker then spawns a fresh one.
  if (!sendToWorker(worker, hello) || !sendToWorker(worker, bootstrap)) {
    try { worker.destroy() } catch {}
    throw new Error('worker handshake write failed')
  }
  started.set(worker, startWorker(worker, specifier, key))

  const frames = createWorkerFrameReader()
  worker.on('data', (data) => {
    // Only worker→main control frames ('main-request') are parsed here; the reader has already
    // dropped anything too large to be one, before decoding it (see ipc-frame.js).
    for (const line of frames.push(data)) {
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg && msg.type === MAIN_REQUEST_FRAME) {
        mainRequests.dispatch(msg.command, msg.args || {}, worker)
      }
    }
  })
  // Streaming decoders: a log line split mid-character must not reach the log ring mangled.
  const stdoutDecoder = new StringDecoder('utf8')
  const stderrDecoder = new StringDecoder('utf8')
  // The renderer gets the raw bytes either way — it has its own streaming decoder, and gating the
  // forward on a decode that came back empty would drop the chunk carrying a split character.
  worker.stdout.on('data', (data) => {
    sendToAll('pear:worker:stdout:' + specifier, data)
    // Empty whenever a chunk ends mid-character: the decoder holds those bytes for the next one.
    // Writing the prefix anyway printed a bare '[worker stdout] ' that the next line continued.
    const text = stdoutDecoder.write(data)
    if (!text) return
    if (isDebug()) process.stdout.write('[worker stdout] ' + text)
    logRing.push('worker', 'log', text)
  })
  worker.stderr.on('data', (data) => {
    sendToAll('pear:worker:stderr:' + specifier, data)
    const text = stderrDecoder.write(data)
    if (!text) return
    process.stderr.write('[worker stderr] ' + text)
    logRing.push('worker', 'error', text)
  })

  worker.once('exit', (code) => {
    // A partial character at process death would otherwise be dropped along with the line it
    // belongs to — and a worker's LAST line is the one worth having.
    const stdoutTail = stdoutDecoder.end()
    if (stdoutTail) logRing.push('worker', 'log', stdoutTail)
    const stderrTail = stderrDecoder.end()
    if (stderrTail) logRing.push('worker', 'error', stderrTail)
    exitCodes.set(worker, code)
    listening.get(worker)?.reject(new Error('worker exited before it opened its socket'))
    listening.delete(worker)
    // The roots came from this worker and describe the spaces it had open. Keeping them past its
    // death leaves shell:showInFolder authorising paths nothing is serving any more.
    workerRevealRoots = []
    windowConnections.workerExited(worker, code)
    if (workers.get(specifier) === worker) workers.delete(specifier)
  })

  workers.set(specifier, worker)
  return worker
}

// Backstop against orphaned worker subprocesses. When the main process exits for
// any reason (clean quit, OTA relaunch, an uncaught crash), synchronously
// hard-kill any worker child still alive. A healthy worker has already exited via
// the graceful shutdown request and removed itself from `workers`; this only
// reaps a wedged one whose busy-looped event loop could not self-exit. Only a
// synchronous SIGKILL runs reliably in an 'exit' handler — async work is ignored.
process.on('exit', () => {
  for (const worker of workers.values()) {
    if (worker.attached) continue
    try { worker._process?.kill('SIGKILL') } catch {}
  }
})

// Replacing a running worker without quitting. Its own sequence rather than a call pair at the IPC
// boundary, because the order is load-bearing and there was nowhere that said so.
const restartSpawned = createWorkerRestart({
  stopWorker: (spec) => (workers.has(spec) ? stopWorker(workers.get(spec)) : Promise.resolve()),
  spawnWorker: (spec) => { getWorker(spec) },
  isQuitting,
})

// The profile changes hands between this app's own back end and its login service's, in an order
// that is load-bearing: one back end holds a profile, so the old one has ended before the new one
// starts, and a window that starts meanwhile waits (resolveBackend) instead of spawning into the gap.
const switching = new Map()

function switchBackend(specifier, run) {
  const running = switching.get(specifier)
  if (running) return running
  const done = run().finally(() => switching.delete(specifier))
  switching.set(specifier, done)
  return done
}

// The app's own back end stops, `start` starts the login service, and the service's back end is
// attached, which hands it the key it then stores for a start with no app. When it does not come
// up, `undo` takes the service away again and the app's own back end returns.
/** @param {string} specifier @param {{ start: () => unknown, undo: () => unknown }} service */
function handToService(specifier, { start, undo }) {
  return switchBackend(specifier, async () => {
    const own = workers.get(specifier)
    if (own?.attached) return { ok: false, code: CODES.WORKER_STARTED_ELSEWHERE }
    if (own) await stopWorker(own)
    if (isQuitting()) return { ok: false, code: CODES.WORKER_UNAVAILABLE }
    try {
      await start()
      const holder = await awaitHolder(specifier, serviceLooksMs, { replace: false })
      if (!holder) throw new Error('its back end did not start')
      await started.get(holder)
      return { ok: true }
    } catch (err) {
      // The service runs and is on; the app is on its way to the version it runs.
      if (err.relaunching) return { ok: false, code: CODES.WORKER_UNAVAILABLE }
      console.error('[service] not turned on:', err.code || err.message)
      const attached = workers.get(specifier)
      if (attached?.attached) forgetAttached(attached)
      try { await undo() } catch (failed) { console.error('[service] not removed:', failed?.message ?? failed) }
      if (!isQuitting()) getWorker(specifier)
      return { ok: false, code: CODES.SERVICE_NOT_STARTED }
    }
  })
}

// The service's back end removes the key it kept and stops, `remove` takes the service away, and
// the app's own back end starts. A back end this app spawned while the service was installed is
// not the service's: it removes the key the service left and is left running, and only the service
// goes.
// Whichever back end serves the profile removes the stored key: the store is the back end's, never
// main's. A key that could not be removed is logged, and the service goes all the same; so does one
// whose back end is still starting past the bound, which the switch does not wait out.
async function forgetStoredKey(backend) {
  let timer = null
  const late = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('it has not started')), keyAskStartMs) })
  try {
    const socketPath = backend.attached ? backend.socketPath : await Promise.race([started.get(backend), late])
    const { removed } = await askAttached(backend)(socketPath, 'identity:forget-key', { kek: identityKEK() })
    if (!removed) console.warn('[service] the back end did not remove the stored key')
  } catch (err) {
    console.warn('[service] the back end was not asked to remove the stored key:', err.code || err.message)
  } finally {
    clearTimeout(timer)
  }
}

/** @param {string} specifier @param {{ remove: () => unknown }} service */
function takeFromService(specifier, { remove }) {
  return switchBackend(specifier, async () => {
    const backend = workers.get(specifier)
    if (backend) await forgetStoredKey(backend)
    if (backend?.attached) {
      forgetAttached(backend)
      await stopServedBackend()
      windowConnections.workerExited(backend, 0)
    }
    await remove()
    if (!isQuitting()) getWorker(specifier)
    return { ok: true }
  })
}

// The login service's back end is restarted by restarting the service, which is what would start it
// again anyway (on Windows within the minute). The windows hear the old one end and connect to the
// one found here. With none found the app serves the profile itself, so a restart never leaves the
// profile unserved; false, as for a spawned one, when the app is quitting.
function restartServed(specifier, backend) {
  return switchBackend(specifier, async () => {
    forgetAttached(backend)
    const restarted = await restartService()
    windowConnections.workerExited(backend, 0)
    try {
      stopIfQuitting()
      if (!await awaitHolder(specifier, serviceLooksMs, { replace: false })) getWorker(specifier)
    } catch {
      return false
    }
    return restarted ? true : { ok: false, code: CODES.SERVICE_NOT_STARTED }
  })
}

// A back end this process did not start is its to replace only as its login service's. Any other is
// refused with a code the renderer words, and left exactly as it is. Resolved rather than thrown,
// because a rejection loses its code on the way to the renderer.
function restartWorker(specifier) {
  const backend = workers.get(specifier)
  if (!backend?.attached) return restartSpawned(specifier)
  if (serviceInstalled()) return restartServed(specifier, backend)
  return Promise.resolve({ ok: false, code: CODES.WORKER_STARTED_ELSEWHERE })
}

const exitFailure = (code) => Object.assign(new Error('worker exited with code ' + code), { exitCode: code })
const stopIfQuitting = () => { if (isQuitting()) throw new Error('the app is quitting') }
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

function ownVersion() {
  return versionLabel({ dev: isDev, appVersion: version })
}

// One path for every look at the profile's run record: the back end it names is used when it is
// this user's, serves this data folder and runs this build's version. One that serves the profile
// and cannot be used (another version, or one that accepted and did not answer within a boot's
// bound) is not used: the window is told the profile is already served, as a spawn holding no lock
// would tell it. Null when there is no back end to use.
//
// One at another version is what the login service still runs after the app was updated under it,
// so with `replace` the service is restarted and its new back end looked for. One that is still
// there afterwards is not the service's, and is left alone. One at the version an update already put
// in place under this running app is ahead of it: the app restarts into that version.
async function findRunning(specifier, found, { replace = true } = {}) {
  const verdict = await probeRunRecord(found, { version: ownVersion(), channel: deriveChannel({ dev: isDev, appVersion: version }), holdPipe, ...(busyAnswerMs ? { busyAnswerMs } : {}) })
  // A pipe verdict comes with main's own connection to the pipe (backend-discovery.js): it is kept
  // for as long as the back end is used, and ended here when it is not.
  const release = verdict.release ?? (() => {})
  try {
    stopIfQuitting()
    if (verdict.verdict === 'other-version') console.warn('a back end of another version serves this profile:', verdict.version)
    if (verdict.verdict === 'busy') console.warn('the back end serving this profile does not answer')
    if (verdict.verdict === 'other-version' && relaunchInto(verdict.version)) throw Object.assign(new Error('the app is restarting into its update'), { relaunching: true })
    if (verdict.verdict === 'other-version' && replace && await restartService()) {
      console.log('restarted the login service to run this version')
      return awaitHolder(specifier, serviceLooksMs, { replace: false })
    }
    if (verdict.verdict === 'other-version' || verdict.verdict === 'busy') throw exitFailure(WORKER_EXIT_ALREADY_RUNNING)
    if (verdict.verdict !== 'attach') return null
  } catch (err) {
    release()
    throw err
  }
  const known = workers.get(specifier)
  if (known) release()
  return known ?? attach(specifier, verdict.socket, verdict)
}

// What every connection main makes to a back end it uses is given: on a pipe, the proof that the
// connection reached the pipe whose owner was verified. Nothing for a worker this process started.
function confirmed(worker) {
  return worker.confirm ? { confirm: worker.confirm } : {}
}

function askAttached(backend) {
  return (socketPath, type, args, options) => requestOverSocket(socketPath, type, args, { ...options, ...confirmed(backend) })
}

// Reads a pipe's owner by starting the owner probe on the back end's runtime, and proves over a
// connection of main's own that the pipe judged is the pipe main talks to.
function holdPipe(pipeName) {
  return holdOwnedPipe(pipeName, { run: (name) => getPear().run(pipeOwnerProbeEntrypoint(), [name], { stdio: 'ignore' }) })
}

// Asks whichever back end serves this profile to shut down, and waits for it: the login service's
// clean stop (backend-service.js).
function stopServedBackend() {
  return stopServing(getPear().storage, { holdPipe })
}

// Looks again at each interval for a back end that holds, or has retaken, the profile.
async function awaitHolder(specifier, intervalsMs, looking = {}) {
  for (const delayMs of intervalsMs) {
    await sleep(delayMs)
    stopIfQuitting()
    const found = readRunRecord(getPear().storage)
    const holder = found ? await findRunning(specifier, found, looking) : null
    if (holder) return holder
  }
  return null
}

// Registered in `workers` at once, so a restart asked for meanwhile is refused. Only the key and the
// relay seed go to it, and only when it waits for them: no bootstrap, so it keeps its own settings.
// A pipe's `confirm` and `release` stay with the back end: every connection to it is confirmed, the
// one carrying the key included, and main's own connection ends when the back end is let go of.
function attach(specifier, socketPath, { confirm = null, release = null } = {}) {
  const backend = { attached: true, specifier, socketPath, confirm, release }
  workers.set(specifier, backend)
  const run = openIdentity(socketPath, currentKey(getPear().storage), { stop: isQuitting, request: askAttached(backend) }).then(() => socketPath, (err) => {
    console.warn('using the running back end failed:', err.code || err.message)
    forgetAttached(backend)
    throw err
  })
  run.catch(() => {})
  started.set(backend, run)
  console.log('using the back end already running on', socketPath)
  return backend
}

// `lost`: the back end went away under a window, and its owner may be starting it again.
function forgetAttached(backend, { lost = false } = {}) {
  if (workers.get(backend.specifier) !== backend) return
  workers.delete(backend.specifier)
  backend.release?.()
  if (lost) returning.add(backend.specifier)
}

// The back end a fresh start uses. After an attached back end was lost, its owner gets a few seconds
// to bring it back before this process takes the lock with a spawn of its own. Otherwise: the one
// the run record names, or a spawn, which happens in the caller's turn when there is no record.
async function acquire(specifier) {
  if (returning.delete(specifier)) {
    const back = await awaitHolder(specifier, returnLooksMs)
    if (back) return back
  }
  const found = readRunRecord(getPear().storage)
  const running = found ? await findRunning(specifier, found) : null
  const known = running ?? workers.get(specifier)
  if (known) return known
  // Asked only where a service is installed: with none, the spawn stays in the caller's turn.
  return (serviceInstalled() ? await fromService(specifier) : null) ?? getWorker(specifier)
}

// With the login service installed and no back end running, the service is the one to serve the
// profile: it is resumed, which also ends the hold "Stop Sharing and Quit" left (S-30), and its back
// end is waited for. A spawn here would take the profile, and the service starting a moment later
// would find it taken and end. Null where there is no service, or its back end did not come up.
async function fromService(specifier) {
  if (!await resumeService()) return null
  return awaitHolder(specifier, serviceLooksMs, { replace: false })
}

// The back end a window connects to, once started. An attached back end no window is connected to
// may have ended or been replaced since it was found, so it is looked for and opened afresh. A
// spawn that exits as already running lost the lock to a back end that started meanwhile, which is
// looked for a few more times before that exit stands.
async function resolveBackend(specifier) {
  // Only when one is in flight: with none, a spawn still happens in the caller's turn.
  const change = switching.get(specifier)
  if (change) await change.catch(() => {})
  stopIfQuitting()
  let backend = workers.get(specifier)
  if (backend?.attached && !windowConnections.connectedTo(backend)) {
    forgetAttached(backend)
    backend = null
  }
  if (!backend) backend = await acquire(specifier)
  try {
    await started.get(backend)
    return backend
  } catch (err) {
    if (backend.attached || exitCodes.get(backend) !== WORKER_EXIT_ALREADY_RUNNING) {
      throw exitCodes.has(backend) ? Object.assign(err, { exitCode: exitCodes.get(backend) }) : err
    }
  }
  const holder = await awaitHolder(specifier, holderLooksMs)
  if (!holder) throw exitFailure(WORKER_EXIT_ALREADY_RUNNING)
  await started.get(holder)
  return holder
}

function backendFor(specifier) {
  let pending = resolving.get(specifier)
  if (!pending) {
    pending = resolveBackend(specifier).finally(() => resolving.delete(specifier))
    resolving.set(specifier, pending)
  }
  return pending
}

// Finds or spawns the back end, then opens this window's own connection to it. Resolves once the
// window can write; a back end that ends first rejects, after its exit code reached the window. A
// window destroyed while it waited is not claimed: its 'destroyed' is past, and nothing would let
// go of the connection.
async function startWorkerFor(sender, specifier) {
  let backend
  try {
    backend = await backendFor(specifier)
  } catch (err) {
    if ('exitCode' in err && !sender.isDestroyed()) windowConnections.reportExit(sender, specifier, err.exitCode)
    throw err
  }
  if (sender.isDestroyed()) return false
  windowConnections.claim(sender, specifier, backend)
  if (exitCodes.has(backend)) windowConnections.workerExited(backend, exitCodes.get(backend))
  try {
    await windowConnections.open(sender.id, await started.get(backend), confirmed(backend))
  } catch (err) {
    if (backend.attached) forgetAttached(backend, { lost: true })
    throw err
  }
  return true
}

function socketOf(worker) {
  return worker.attached ? Promise.resolve(worker.socketPath) : socketPathOf(worker)
}

// Whether the running worker has opened its identity, and why not.
// Whether the back end for this specifier is one this app attached to rather than spawned: its
// output then never reached the log ring.
function isAttached(specifier) {
  return !!workers.get(specifier)?.attached
}

async function workerStatus(specifier) {
  const worker = workers.get(specifier)
  if (!worker) throw new Error('no worker is running')
  return requestOverSocket(await socketOf(worker), 'identity:status', {}, confirmed(worker))
}

// Hands the running worker the current key again: the locked screen's "Try again". Whether the
// identity opened; a worker that locks again answers false, and a worker that cannot be reached is
// an error.
async function retryUnlock(specifier) {
  const worker = workers.get(specifier)
  if (!worker) throw new Error('no worker is running')
  return handKey(await socketOf(worker), currentKey(getPear().storage), worker.attached ? { request: askAttached(worker) } : {})
}

function registerWorkerHost() {
  ipcMain.handle('pear:startWorker', (evt, specifier) => startWorkerFor(evt.sender, specifier))
  // False when this window has no connection: the renderer fails the request at once rather than
  // waiting out its timeout.
  for (const specifier of WORKER_SPECS) {
    ipcMain.handle('pear:worker:writeIPC:' + specifier, (evt, data) => windowConnections.write(evt.sender.id, data))
  }
  ipcMain.handle('pear:restartWorker', (_evt, specifier) => restartWorker(specifier))
  // Whether a restart of this window's back end is this app's to make, asked before an action that
  // ends in one takes its first step that cannot be undone.
  ipcMain.handle('pear:workerRestartable', (evt) => !windowConnections.workerOf(evt.sender.id)?.attached || serviceInstalled())
}

module.exports = {
  initWorkerHost,
  isAttached,
  registerWorkerHost,
  getWorker,
  stopWorker,
  stopWorkers,
  stopServedBackend,
  restartWorker,
  handToService,
  takeFromService,
  retryUnlock,
  workerStatus,
  sendToWorker,
  revealRoots,
  workerIsLocal,
}
