// Bare worker ENTRY — Mirall's data-layer process (see .claude/solution-architecture.md for the
// process model and glossary). This file runs once, top to bottom, and owns what only an entry
// can: the crash backstop and the pipe-close shutdown hooks (both installed before the first
// await), the bootstrap frame, the membership-control block, every renderer-facing IPC command
// handler (named `domain:verb`, grouped by the `// === … ===` section markers below), the
// shutdown deadline and Bare.exit.
//
// The data layer itself — Corestore, bees, migrations, folder subsystems, both swarms, the
// resume passes and the periodic backstops — is constructed and started by the composition root
// in ./boot.js, whose returned `root.close()` is the whole stop sequence. ipc.start() runs after
// every handler the worker's state allows is registered: all of them once the data layer is up, the
// recovery set while the identity is locked or still waiting for its key.

import path from 'bare-path'
import { createIPC } from '../shared/core/ipc.js'
import { createHealthMonitor } from '../shared/core/health.js'
import { registerSpaceLeave } from './ipc/space-leave.js'
import { registerSpaceRemoved } from './ipc/space-removed.js'
import { registerWorkerProcess } from './ipc/worker-process.js'
import { registerAudit } from './ipc/audit.js'
import { registerFileCheck } from './ipc/file-check.js'
import { registerNetwork } from './ipc/network.js'
import { registerSettings } from './ipc/settings.js'
import { registerStorage } from './ipc/storage.js'
import { registerProfile } from './ipc/profile.js'
import { registerIdentity } from './ipc/identity.js'
import { resealUnder } from './reseal.js'
import { registerIdentityUnlock } from './ipc/identity-unlock.js'
import { createKeyWait } from './key-wait.js'
import { openKeyStore, KEY_STORE_CHOICE } from './key-store.js'
import { startSelfUnlock } from './key-self-unlock.js'
import { rememberKey } from '../shared/core/key-store.js'
import { registerBackup } from './ipc/backup.js'
import { registerBackupRestore } from './ipc/backup-restore.js'
import { registerTips } from './ipc/tips.js'
import { registerManaged } from './ipc/managed.js'
import { createPassphraseThrottle } from '../shared/core/identity-recovery.js'
import { applyPendingIdentityChange } from '../shared/core/identity-adopt.js'
import { registerFeedback } from './ipc/feedback.js'
import { registerDiagnostics } from './ipc/diagnostics.js'
import { registerFiles } from './ipc/files.js'
import { registerTransfers } from './ipc/transfers.js'
import { registerTestFsEvents } from './ipc/test-fs-events.js'
import { registerFolderPreview } from './ipc/folder-preview.js'
import { registerForeignFolders } from './ipc/foreign-folders.js'
import { registerOwnedFolders } from './ipc/owned-folders.js'
import { registerShares } from './ipc/shares.js'
import { registerSpaces } from './ipc/spaces.js'
import { createMembership } from './ipc/membership.js'
import { slimSpaces } from './space-projection.js'
import { createFolderChooser } from './download-folder-push.js'
import { createOwnedMounter } from './owned-mount.js'
import {
  setRuntimeConfig, getIpcKeepaliveMs, getIpcKeepaliveGraceMs, areFileWatchersOff,
} from '../shared/core/runtime-config.js'
import { forgetSpaceDownloadRoot, listDownloadRoots, setDownloadRootsListener } from '../shared/core/paths.js'
import { listRevealRoots } from '../shared/folders/reveal-roots.js'
import { setMountRootsListener } from '../shared/folders/mount-store.js'
import { loadSettings, getSettings } from '../shared/core/settings-store.js'
import { loadFeatureFlags } from '../shared/core/feature-flags.js'
import { assembleRuntimeConfig } from '../shared/core/runtime-config-sources.js'
import { loadTestRun } from '../shared/core/test-run-file.js'
import { daemonPaths } from '../shared/contract/paths.js'
import { createLogger } from '../shared/core/logger.js'
import { openLogFile, teeConsole } from '../shared/core/log-file.js'
import { installCrashBackstop } from '../shared/core/crash-backstop.js'
import {
  WORKER_EXIT_UNSTABLE, WORKER_EXIT_PROTOCOL_MISMATCH, WORKER_EXIT_ORPHANED,
  WORKER_EXIT_LISTEN_FAILED, WORKER_EXIT_BOOT_FAILED,
} from '../shared/contract/exit-codes.js'
import { CODES } from '../shared/contract/errors.js'
import { bindConnectionLifecycle, claimPipeClose } from './connection-lifecycle.js'
import { startListener } from './listener.js'
import { MAIN_REQUEST_FRAME, MAIN_REQUEST } from '../shared/contract/main-requests.js'
import {
  getProfile,
} from '../shared/spaces/profile.js'
import { installDataDirTripwire, armDataDirTripwire } from './dir-tripwire.js'
import {
  readHeadlessBootstrap, printUsage, prepareStorageDir, announceListening, releaseUnusedPipe, installStopSignals,
} from './headless-entry.js'
import { boot } from './boot.js'
import { alreadyRunningExitCode } from './headless-args.js'
import { refreshAuditSelfName } from './audit-refs.js'
import { noteListingPoke } from '../shared/shares/folder-summary-cache.js'

// Wrap bare-fs before the composition root can capture a reference to it. The rule
// stays inert until armDataDirTripwire runs with the bootstrap's storage path, below.
installDataDirTripwire()

// A host spawns the worker with its pipe on fd 3 and no arguments. Without that pipe, or with a
// command line, nothing spawned it: it was started on its own and stays up until it is asked to
// stop (headless-entry.js).
claimPipeClose(Bare.IPC)
const headless = Bare.IPC === null || Bare.argv.length > 2
if (headless) releaseUnusedPipe(Bare.IPC)
// A listing a reader follows hears of every poke, to know which it cannot follow across.
const ipc = createIPC(headless ? null : Bare.IPC, { onPoke: noteListingPoke })
const log = createLogger('worklet')
const packageRoot = path.resolve(path.dirname(Bare.argv[1]), '..', '..')

// Started with the router, wherever that happens first — while the worker waits for its key or is
// locked as much as once the identity is open — so the sweeps below cover every client from the
// moment it can connect. The lag it samples during a boot is the boot's own I/O; a client waiting
// on that boot is exempt from the liveness sweep (ipc-liveness.js).
// The worker's one periodic loop, so it carries the router's deadline and liveness sweeps too — a
// second timer for those would be the parallel mechanism the supervisor already argues against.
const health = createHealthMonitor({
  onTick: () => {
    ipc.sweepDeadlines()
    ipc.sweepLiveness({ keepaliveMs: getIpcKeepaliveMs(), graceMs: getIpcKeepaliveGraceMs() })
  },
})

// Main authorizes "reveal in folder" against these — download roots and mount paths — and cannot
// read the space or mount records that hold them, so the set is pushed to it on every change; a host
// that did not spawn this worker is never pushed to and asks for it instead (folders:reveal-roots).
// Main's copy is last-frame-wins, so one listing is in flight at a time and a change that lands
// during it runs one more afterwards: a burst of mount deletes costs one scan, and no frame can
// overtake a newer one. A listing that fails still publishes the download roots, so a narrowing is
// never lost. Callers hand this on as a `() => void`.
function currentRevealRoots() {
  return listRevealRoots()
    .catch((err) => { log.warn('reveal roots listing failed, using the download roots only:', err.message); return listDownloadRoots() })
}
let revealRootsListing = null
let revealRootsDirty = false
function publishRevealRoots() {
  if (revealRootsListing) { revealRootsDirty = true; return }
  revealRootsListing = currentRevealRoots()
    .then((roots) => {
      ipc.emit(MAIN_REQUEST_FRAME, { command: MAIN_REQUEST.REVEAL_ROOTS, args: daemonPaths({ roots }) })
      revealRootsListing = null
      if (revealRootsDirty) { revealRootsDirty = false; publishRevealRoots() }
    })
}
setMountRootsListener(publishRevealRoots)
setDownloadRootsListener(publishRevealRoots)
const chooseFolder = createFolderChooser({ ipc, publishRevealRoots })

// Dropping a root is a NARROWING of that allowlist, so it has to be published like any other
// change: main's copy is push-only, and a forget that never republishes leaves it authorizing
// reveals under a departed space's folder for the rest of the process lifetime.
function dropSpaceDownloadRoot(spaceId) {
  forgetSpaceDownloadRoot(spaceId)
  publishRevealRoots()
}

// === Crash safety & shutdown ===

// Installed FIRST — before any await — so a fire-and-forget rejection during boot (a background
// core open by discovery key hitting STORAGE_EMPTY, say) is logged instead of aborting the worker.
// Armed only once the worker is LIVE (`isArmed`): escalating during boot would recreate the abort
// this guard exists to prevent. `bootComplete` flips next to the ready broadcast, so the worker
// and the renderer's respawn policy agree on what "this generation booted" means.
installCrashBackstop(log, {
  isArmed: () => bootComplete && !shuttingDown,
  onUnstable: () => { safeShutdown('unstable', WORKER_EXIT_UNSTABLE) },
})

let root = null
let listener = null
let bootComplete = false
let shuttingDown = false
// How the renderer tells one death from another: an unstable exit and a refused protocol want
// different respawn budgets, and nothing else about the exits differs. Module-scoped rather than
// a parameter because the code is read at exit time, not at call time — see below.
let exitCode = 0
async function safeShutdown(reason, code = 0) {
  // The FIRST reason owns the exit code, and a later one cannot relabel it. Shutdowns routinely
  // arrive in pairs: the host asks us to stop, our teardown runs for seconds, and main's escalation
  // closes the pipe underneath it. That second event is a CONSEQUENCE of the first, so letting it
  // set the code would report a clean quit as an orphaned worker on every slow teardown.
  if (shuttingDown) return
  exitCode = code
  shuttingDown = true
  log.warn('shutdown:', reason)
  // Hard deadline: a hung swarm/store teardown must never keep the worker alive.
  // (This covers the "stuck on an await" case; if the event loop is starved by a
  // busy loop the timer can't fire either — the parent's SIGKILL backstop is what
  // reaps that case.)
  const deadline = setTimeout(() => { try { Bare.exit(exitCode) } catch {} }, 4000)
  deadline.unref?.()
  health.stop()
  // Before the data layer closes under them: a handler parked on a bee read that is about to be
  // closed throws a "session closed" error into the crash backstop's fault window, which exits the
  // worker once it fills. Aborted first, the same handler leaves through the ECANCELLED path the
  // router already treats as expected.
  ipc.abortAll('worker is shutting down')
  // The whole stop sequence — the departure announce, the flush window, then every subsystem in
  // the reverse of its start order — lives in the composition root. `root` is null until boot()
  // returns, which is what lets the pipe-close hooks below fire at any point during startup.
  try { await root?.close() } catch (err) { log.warn('shutdown: close failed:', err.message) }
  // Last, so a window learns the worker is gone together with the code it exits with.
  try { await listener?.close() } catch (err) { log.warn('shutdown: listener close failed:', err.message) }
  log.info('shutdown complete')
  Bare.exit(exitCode)
}

// Registered BEFORE the bootstrap await. If the parent dies during startup, the pipe closes while
// we are parked on ipc.bootstrapPromise; without this the worker would sit at that await forever as
// an idle orphan. safeShutdown's teardown steps all no-op safely when called before init.
//
// A closed pipe disconnects a CLIENT and then asks separately whether to stay up. The answer is
// "stop" — see connection-lifecycle.js for why it has to be while the worker lives with its host.
// A headless worker has no host pipe, so no client's departure stops it.
if (!headless) {
  bindConnectionLifecycle({
    pipe: Bare.IPC,
    ipc,
    client: ipc.primary,
    isBootComplete: () => bootComplete,
    stop: (reason) => { safeShutdown(reason, WORKER_EXIT_ORPHANED) },
  })
}

if (headless) installStopSignals((signal) => { safeShutdown('signal ' + signal) })

// === Bootstrap frame ===

// Not left to the crash backstop: it is not armed until bootComplete, so an escaping rejection
// here would abort the worker with no code and no line. safeShutdown runs the real teardown (root
// is still null, so every step no-ops) and exits with the code the renderer branches on.
//
// It is awaited and then parked, never re-thrown: a throw here is a top-level-await rejection,
// which is the outcome this branch exists to avoid. The park covers the one case where
// safeShutdown returns instead of exiting — a teardown that got there first and owns the exit.
// A command line the worker cannot read is refused like a host on another protocol: starting it
// again with the same arguments meets the same refusal.
let bootstrap
let serviceStart = false
let keyStoreChoice = null
if (headless) {
  const read = readHeadlessBootstrap(packageRoot)
  if ('refusal' in read) {
    printUsage(read.refusal)
    Bare.exit(read.refusal === 'help' ? 0 : WORKER_EXIT_PROTOCOL_MISMATCH)
  }
  bootstrap = read.bootstrap
  serviceStart = read.service
  keyStoreChoice = read.keyStore
  prepareStorageDir(bootstrap.storage)
} else {
  try {
    bootstrap = await ipc.bootstrapPromise
  } catch (err) {
    await safeShutdown('protocol-mismatch: ' + err.message, WORKER_EXIT_PROTOCOL_MISMATCH)
    await new Promise(() => {})
  }
}
// The package root is two levels up from this entry — the repo in dev, app.asar.unpacked when
// packaged — and feature-flags.json sits there. The settings file is the worker's own and is read
// before anything else needs a preference; a first boot imports it from main's config.json.
// The identity opens only by identity:unlock over a host connection: a key a spawn frame carries is
// dropped unread, so the pipe is never a way to hand one over.
delete bootstrap.identityKEK
delete bootstrap.relaySeed
const flags = loadFeatureFlags(packageRoot, { override: bootstrap.featureFlags, log })
const settingsLoad = await loadSettings(bootstrap.storage)
if (settingsLoad.imported) log.info('settings: imported from config.json')
if (!settingsLoad.persisted) log.warn('settings: running on defaults, settings.json could not be', settingsLoad.broken ? 'read: ' + settingsLoad.broken : 'written')
const { testRun, broken: testRunBroken } = loadTestRun(bootstrap.storage)
if (testRunBroken) log.warn('test run file ignored:', testRunBroken)
setRuntimeConfig(assembleRuntimeConfig({ bootstrap, settings: getSettings(), flags, testRun }))

// The bootstrap frame carries the storage path, which is the first moment the worker
// knows which directory to protect. Armed here, before boot() opens the Corestore, so every
// migration and purge the data layer runs is already covered. See src/worker/dir-tripwire.js.
armDataDirTripwire(bootstrap.storage)

// From here every console line is also kept in backend.log beside the store (log-file.js), so a back
// end no window spawned can still be diagnosed.
teeConsole(openLogFile(path.dirname(bootstrap.storage)))

// Before anything touches the store: the profile lock taken here is what keeps a second worker away
// from it, and a locked-identity worker serves its recovery screen over this socket too.
{
  const listened = await startListener({ ipc, storage: bootstrap.storage, log })
  if (listened.verdict !== 'listening') {
    await safeShutdown('listener ' + listened.verdict + ': ' + listened.reason,
      listened.verdict === 'already-running' ? alreadyRunningExitCode({ service: serviceStart }) : WORKER_EXIT_LISTEN_FAILED)
    await new Promise(() => {})
  }
  listener = listened
  if (headless) announceListening(listened.path)
}

// === Boot: the composition root constructs and starts the data layer ===
//
// Everything from the Corestore to the swarm lives in src/worker/boot.js, which starts each
// subsystem in a declared order and closes them in reverse. What stays here is what only an
// entry can own: the pipe, the handlers, the deadline and Bare.exit.

// Membership owns both halves of a knock — the live frame and the replicated fold — so it is
// built before the root and hands back the two collaborators the root folds with.
// One throttle for every request that opens a recovery file, locked worker or not.
const openRecovery = createPassphraseThrottle()

const { memberRegistry, handleMembershipControl, discardPendingSpace, serve: serveMembership } =
  createMembership(ipc, { log, dropSpaceDownloadRoot })

// The key, the lock and the recoveries (key-wait.js). Every opening — the first key, a retry, and a
// recovery on a locked worker — runs openIdentity, so a pending identity change is always put in
// place before the store opens, and the worker goes live in the same process.
const keyWait = createKeyWait({ open: openIdentity })
const heldKEK = () => keyWait.key?.kek
// Where the key is kept for a start with no host (key-store.js). A worker under a host keeps none:
// its host hands it the key at every start.
const keyStore = await openKeyStore({ choice: headless ? keyStoreChoice : null, storage: bootstrap.storage, log })

// The handlers a worker serves whether or not its identity opened: stopping it, the identity's own
// surface, a restore from backup and the unlock. Registered once, before the boot, because what
// they answer follows the key wait's lock code and held key, which every attempt changes.
registerWorkerProcess(ipc, { stop: () => { safeShutdown('shutdown-request') } })
registerIdentity(ipc, {
  storagePath: bootstrap.storage, identityKEK: heldKEK, log, lockedBy: () => keyWait.code, recover: keyWait.recover, openRecovery,
  restoreStatus: () => root?.restoreCatchUp?.status() ?? null,
  rescanSpace: async (spaceId) => { await root?.mounts.rescanSpace(spaceId) },
  resumeWrites: async () => { await root?.resumeWrites() },
})
registerBackupRestore(ipc, {
  storagePath: bootstrap.storage, identityKEK: heldKEK, log, lockedBy: () => keyWait.code, recover: keyWait.recover, openRecovery,
})
// A worker the installed app spawned reads and writes no stored key, and removes the one its login
// service left when the host says so. A checkout touches no system store at all.
const removalStore = () => (headless || bootstrap.dev ? null : openKeyStore({ choice: KEY_STORE_CHOICE.SYSTEM, storage: bootstrap.storage, log }))
registerIdentityUnlock(ipc, {
  unlock: keyWait.unlock, keyInUse: () => keyWait.openKey, keyStore, removalStore, log,
  rekey: (kek) => keyWait.rekey(kek, (from, to) => resealUnder({ storagePath: bootstrap.storage, from, to })),
})

// The root constructs everything it needs; the membership collaborators and publishRevealRoots
// are passed in because they close over state that belongs here.
function bootDataLayer() {
  return boot(bootstrap, {
    ipc,
    log,
    membershipControl: handleMembershipControl,
    publishRevealRoots,
    memberRegistry,
    // Publishes a closable handle before the root finishes starting, so a pipe close or a quit
    // during boot still announces departure and drops what came up. The full root replaces it once
    // boot returns; both carry the same close().
    onPartialRoot: (partial) => { root = partial },
  })
}

// The key becomes the bootstrap's, so the boot is the one a host's key always ran. A store's files
// cannot move under an open database, so a staged restore, a set-aside or an adopted identity is put
// in place first; the settings a restore brought back reach the runtime config before the boot reads
// it. A boot that fails has already closed what it started.
/** @param {import('./key-wait.js').HandedKey} key */
async function openIdentity({ kek, relaySeed }) {
  bootstrap.identityKEK = kek
  bootstrap.relaySeed = relaySeed ?? undefined
  await applyPendingIdentityChange(bootstrap.storage)
  setRuntimeConfig(assembleRuntimeConfig({ bootstrap, settings: getSettings(), flags, testRun }))
  try {
    root = await bootDataLayer()
  } catch (err) {
    root = null
    throw err
  }
  goLive(root)
  void storeOpenedKey(kek)
  // The counterpart of the wait below, at the same level, so a service's log shows when it went live.
  ;(headless ? log.warn : log.info)('identity open, serving')
  return root
}

// The key that just opened the identity is the one a later start with no host needs, so the store is
// brought up to it: a key a host handed over is written, the stored one is found there and left. The
// opening never waits for it or fails with it; a host hands the key over again on its next start.
/** @param {string} kek */
async function storeOpenedKey(kek) {
  if (!keyStore) return
  try {
    const wrote = await rememberKey(keyStore, kek)
    if (!wrote.stored) log.warn(`identity: the key was not stored for a start without the app (${wrote.state}): ${wrote.reason}`)
    else if ('weak' in wrote && wrote.weak) log.warn('identity: no system store answers, the key is kept in an owner-only file')
  } catch (err) {
    log.warn('identity: storing the key failed: ' + (err?.message ?? err))
  }
}

// The router goes live with only the handlers above, and every client is told the worker is up and
// reads why from identity:status. A key that cannot open this identity locks the worker instead of
// crashing it: the renderer shows the recovery screen, the store is free for a recovery key to be
// checked against, and a recovery or another key opens it in place.
function serveRecoveryOnly() {
  ipc.onClientAttach((client) => {
    ipc.emit('event:worker-ready', { epoch: ipc.epoch, head: ipc.head() }, { to: client })
  })
  health.start()
  ipc.start()
}

if (keyWait.code === CODES.IDENTITY_AWAITING_KEY) {
  // Under a host this is every normal start: the key follows within moments. Started by hand,
  // nothing sends one unasked, so the person at the terminal is told.
  const say = headless ? log.warn : log.info
  say('waiting for the identity key (identity:unlock)')
  serveRecoveryOnly()
  if (headless && keyStore) {
    startSelfUnlock({
      store: keyStore, unlock: keyWait.unlock, log,
      waiting: () => !shuttingDown && keyWait.code === CODES.IDENTITY_AWAITING_KEY,
    })
  }
} else if (keyWait.code) {
  log.warn('identity locked, serving recovery only: ' + keyWait.code)
  serveRecoveryOnly()
}
// A boot that fails for any reason but the key ends the worker here: nothing a key or a recovery
// could change, and a worker left running would hold the profile lock against the next start. One
// cut short by a shutdown leaves the exit to the shutdown. Never re-thrown: the crash backstop
// would log a top-level rejection and keep the worker alive.
try {
  await keyWait.booted
} catch (err) {
  if (!shuttingDown) log.error('boot failed:', err?.stack || err?.message || err)
  await safeShutdown('boot failed', WORKER_EXIT_BOOT_FAILED)
  await new Promise(() => {})
}

// Every handler the open data layer serves, registered once the identity opens and before the
// request that opened it is answered, so the client that sent it finds them all.
function goLive(opened) {
  const { mounts, intents, applyRelayConfig, overlayBackend } = opened
  const mountOwnedShare = createOwnedMounter({ ipc, mounts })

  serveMembership()

  // === IPC: folder-share handlers (shares, owned & foreign mounts) ===

  registerShares(ipc, { log, intents, mountOwnedShare, chooseFolder })

  registerFolderPreview(ipc)

  registerOwnedFolders(ipc, { log, mounts, intents, mountOwnedShare })

  registerForeignFolders(ipc, { log, intents })

  // === IPC: profile & space handlers ===

  registerProfile(ipc, { log })

  registerSpaces(ipc, { log, chooseFolder })

  registerBackup(ipc, { backup: opened.backup, paused: opened.backupPaused, dataDir: path.dirname(bootstrap.storage), openRecovery })
  registerTips(ipc, { storagePath: bootstrap.storage, backup: opened.backup, paused: opened.backupPaused, log })

  const { tearDownRemovedSpace } = registerSpaceLeave(ipc, { log, mounts, overlayBackend, discardPendingSpace, dropSpaceDownloadRoot })
  registerSpaceRemoved(ipc, { log, tearDownRemovedSpace })

  // === IPC: presence, file & transfer handlers ===

  registerFiles(ipc, { log, chooseFolder })
  registerTransfers(ipc, { log })

  // A test that turned the file watchers off delivers the file events itself.
  if (areFileWatchersOff()) registerTestFsEvents(ipc, { log })

  // === IPC: feedback, storage & settings handlers ===

  registerSettings(ipc, { mounts, publishRevealRoots, revealRoots: currentRevealRoots })
  registerStorage(ipc)
  registerFeedback(ipc)
  registerNetwork(ipc, { applyRelayConfig, storagePath: bootstrap.storage, identityKEK: heldKEK })
  registerDiagnostics(ipc, { health, getRoot: () => root })

  // === IPC: audit log ===

  registerAudit(ipc)
  registerFileCheck(ipc)

  // === IPC: organization configuration ===

  registerManaged(ipc, { service: opened.managed })

  // === Go live: flush queued frames, announce ready ===

  // What every client is told on arrival, recomputed per client rather than replayed from boot, so a
  // client that attaches later — or the same renderer after a reload — hears the same. Going live
  // again greets every client already attached to a worker that waited for its key.
  ipc.onClientAttach(async (client) => {
    // The coordinates ride the greeting, so a client learns where the stream is without asking: the
    // epoch tells it whether this is the worker it was talking to, and head where the numbering is.
    ipc.emit('event:worker-ready', { epoch: ipc.epoch, head: ipc.head() }, { to: client })
    const profile = await getProfile()
    refreshAuditSelfName(profile?.displayName)
    if (!profile) ipc.emit('event:profile-needed', {}, { to: client })
    else ipc.emit('event:state', { profile, spaces: await slimSpaces(profile) }, { to: client })
  })

  health.start()
  ipc.start()

  log.info('ready')
  // From here a fault storm is the worker's own failure, not a boot that has not finished, so the
  // backstop may escalate. Set after the router goes live so the renderer has already recorded this
  // generation as booted before any escalation can end it.
  bootComplete = true
}
