// The worker's composition root.
//
// Everything the data layer needs is constructed here, with its collaborators passed in, and
// started in a declared order; `root.close()` closes what started, in reverse. Adding a subsystem
// is one `life.start(...)` line here — nothing else has to remember to stop it.
//
// `worker/main.js` keeps what only an entry point can own: the crash backstop, the IPC pipe, the
// renderer-facing handlers, the shutdown deadline and `Bare.exit`. boot() and close() never exit
// the process, which is exactly what lets a test call them twice.
import { createLifecycle } from '../shared/core/subsystem.js'
import { Supervisor } from '../shared/core/supervisor.js'
import { getPeerPresenceDwellMs, getRelayAuditDwellMs, getRelayConfig } from '../shared/core/runtime-config.js'
import { getNewSpaceDownloadDir, hydrateDownloadRoots, listDownloadRoots, setLandedFolders } from '../shared/core/paths.js'
import { IntentsBee, getIntentsBee } from '../shared/core/intents.js'
import { createIntentLog } from '../shared/core/intents.js'
import { registerFolderIntents } from '../shared/folders/folder-intents.js'
import { Store, getStore, setMasterSecret } from '../shared/core/store.js'
import { resolveMasterSecret } from '../shared/core/identity.js'
import { moveKeyFilesIntoStore, readRelaySeed } from '../shared/core/key-files.js'
import { unlockProviderFor } from '../shared/core/unlock-provider.js'
import { runMigrations, stageCompacted } from '../shared/storage/migrations/index.js'
import { maintainLocalBees } from '../shared/storage/local-bee-rewrite.js'
import { SpaceKeysVault } from '../shared/spaces/space-keys.js'
import { ProfileBee, markOwnMembership, ensureMembershipManifestCap, ensureRolesCap } from '../shared/spaces/profile.js'
import { SpacesBee, listSpaces, getSpace, isLegacySpace, mutateSpace } from '../shared/spaces/space.js'
import { announceParticipation, joiningOf } from '../shared/spaces/participation.js'
import { backfillCreatedBySelf, backfillSelfCreatedCreatorKey, flagUnverifiedJoinedCreators } from '../shared/spaces/creator-pin.js'
import {
  resumeInterruptedLeave, persistPendingLeave, clearPendingLeave, listPendingLeaves,
} from '../shared/spaces/leave-records.js'
import { MemberViews } from '../shared/spaces/member-registry.js'
import { DownloadsBee, cleanupDownloadHistory, listClaimFolders } from '../shared/transfer/files.js'
import { PendingTransfersBee, clearPendingForSpace, forgetStaleFailures, listPending } from '../shared/transfer/pending-transfers.js'
import { backfillSpaceFolders, hydrateRecentDownloadFolders } from '../shared/transfer/download-folder-choice.js'
import { abortInFlightPublishes } from '../shared/transfer/overlay/overlay-publish.js'
import { ServeLedger } from '../shared/transfer/serve-ledger.js'
import { FileRecipients } from '../shared/transfer/file-recipients.js'
import { sweepOrphanedJournals } from '../shared/transfer/overlay/overlay-journals.js'
import { cleanupOrphanedPartials, discardRowPartials } from '../shared/transfer/partial-sweep.js'
import { Swarm } from '../shared/network/swarm.js'
import { beginGoodbye } from '../shared/network/swarm-goodbye.js'
import { joinSpaceTopic } from '../shared/network/space-topics.js'
import {
  broadcastDeparture,
  broadcastSharePrepareProgress,
  broadcastShareIndexProgress,
} from '../shared/network/presence-broadcast.js'
import {
  configurePendingLeaves,
  registerPendingLeave,
  joinPendingLeaveTopic,
  leavePendingLeaveTopic,
  configurePendingCancels,
  leavePendingCancelTopic,
} from '../shared/network/leave-protocol.js'
import { installConfiguredRelay } from '../shared/network/relay-install.js'
import { compactStore } from '../shared/storage/compaction.js'
import { ContentSwarm } from '../shared/network/content-swarm.js'
import { pokeMemberSpacesByKey } from '../shared/network/handshake-apply.js'
import { ensureSharesCap } from '../shared/shares/shares.js'
import { ensureFolderMirrorsCap } from '../shared/folders/mirror-records.js'
import { MountsBee, listForeignMounts } from '../shared/folders/mount-store.js'
import { OwnedFolders } from '../shared/folders/owned-folders.js'
import { PublishService } from '../shared/folders/publish-service.js'
import { ForeignMirrors } from '../shared/folders/foreign-folders.js'
import { EchoGuardPurge } from '../shared/folders/echo-guard.js'
import { cleanupOrphanedData } from '../shared/storage/storage.js'
import { AuditLog, ActivityFeed } from '../shared/audit/audit-runtime.js'
import { auditBee } from '../shared/audit/audit-log.js'
import { SpaceActivity } from '../shared/audit/space-activity.js'
import { createSpaceOrderPush } from './space-order-push.js'
import { OwnCatalogs } from '../shared/shares/own-catalog.js'
import { PeerCatalogs } from '../shared/shares/peer-catalog.js'
import { CatalogSpaces } from '../shared/storage/space-catalog-cores.js'
import { PeerWatch } from '../shared/audit/peer-records-watch.js'
import { OverlayBackend } from '../shared/transfer/overlay/overlay-runtime.js'
import { TransferTrace } from '../shared/transfer/trace/transfer-trace.js'
import { TransferMeter } from '../shared/transfer/transfer-meter.js'
import { getInstallId } from '../shared/telemetry/install-id.js'
import { MountsRuntime } from './mounts-runtime.js'
import { FileWatchers } from './watchers/file-watchers.js'
import { Sweeps } from './sweeps.js'
import { RestoreCatchUp } from './restore-catch-up.js'
import { Backup } from './backup-service.js'
import { ManagedConfig } from './managed/managed-config.js'
import { loadRestoreHold, profileHeld, heldNames } from '../shared/core/restore-hold.js'
import { profileWritesPaused } from '../shared/core/restore-guard.js'
import { initTwinStop } from '../shared/core/twin-stop.js'
import { rosterOf } from '../shared/spaces/membership/read.js'

// Apply the configured relay to BOTH swarms. Exported through the root because the
// settings handler re-applies it at runtime.
function applyRelayConfig(log) {
  const res = installConfiguredRelay()
  const { mode, relay } = getRelayConfig()
  if (res.applied > 0) log.info('relay configured: mode', mode, relay?.kind === 'private' ? '(private)' : '(open)')
  else if (res.reason) log.warn('relay NOT configured:', res.reason)
  return res
}

// The tier that must outlive the network teardown: everything holding a Corestore session (closing
// the store closes them all, so they have to be gone first) plus the recorder that tail writes
// through. Exported so a test whose subject is what boot() does NEXT — a content migration, the
// manifest caps — can start exactly this much and no more. It stays in this file because the
// crash-backstop test pins the core-opening call sites to boot.js by source text.
/** @internal */
export async function bootDurable(bootstrap, { ipc, log, masterSecret = undefined, onTier = null } = {}) {
  // Chosen before anything opens, so a host that sent no unlock key fails boot with nothing to close.
  const provider = masterSecret === undefined ? unlockProviderFor(bootstrap) : null
  const durable = createLifecycle({ log })
  // Handed over before anything can throw: a failure part-way through this tier must still leave
  // the caller something to close, or the store and every resource started so far leak.
  onTier?.(durable)
  const store = await durable.start(new Store('store', { path: bootstrap.storage }))
  setMasterSecret(provider
    ? await resolveMasterSecret({ store: getStore(), storagePath: bootstrap.storage, provider })
    : masterSecret)
  moveKeyFilesIntoStore(bootstrap.storage)
  await loadRestoreHold(bootstrap.storage)
  await initTwinStop({ storagePath: bootstrap.storage, onChange: () => ipc?.emit('event:twin-updated', {}) })
  const durableMigrations = await runMigrations('durable', { log })
  // Rewrites local bees in place, so it runs before anything holds one.
  const localBees = await maintainLocalBees({ log })
  await durable.start(new SpaceKeysVault('space-keys'))
  const profile = await durable.start(new ProfileBee('profile'))
  await durable.start(new SpacesBee('spaces'))
  await durable.start(new DownloadsBee('downloads'))
  await durable.start(new PendingTransfersBee('pending-transfers'))
  await durable.start(new MountsBee('mounts-meta'))
  await durable.start(new IntentsBee('intents'))
  const installId = await getInstallId(bootstrap.storage).catch((err) => {
    log.warn('install id unavailable:', err.message)
    return null
  })
  const auditLog = new AuditLog('audit', { installId })
  try { await durable.start(auditLog) } catch (err) {
    log.warn('audit log unavailable — events will not be recorded:', err.message)
  }
  // After the log, which seeds it once. A failure keeps this run's times in memory only; the app
  // still starts.
  const orderPush = createSpaceOrderPush({ ipc, log })
  try {
    await durable.start(new SpaceActivity('space-activity', {
      auditBee,
      spaceIds: async () => (await listSpaces()).map((space) => space.spaceId),
      onChange: orderPush.announce,
    }))
    await orderPush.baseline()
  } catch (err) {
    log.warn('space activity not saved this run:', err.message)
  }
  // Started whether or not the log did, so its notifications do not hang on the log's bee.
  await durable.start(new ActivityFeed('activity', { ipc, peerDwellMs: getPeerPresenceDwellMs(), relayDwellMs: getRelayAuditDwellMs() }))
  // After the log and the feed, and the ledger after the recipients, so on the way out each closes
  // before the one it writes into: the sessions the ledger's close reaps land as recipients, whose
  // close drains them into the audit log and the feed while the spaces bee is still open.
  await durable.start(new FileRecipients('file-recipients', { ipc }))
  await durable.start(new ServeLedger('serve-ledger', { ipc }))
  await durable.start(new OwnCatalogs('own-catalogs'))
  await durable.start(new PeerCatalogs('peer-catalogs'))
  await durable.start(new CatalogSpaces('catalog-spaces'))
  return { durable, store, profile, auditLog, installId, durableMigrations, localBees, close: (opts) => durable.close(opts) }
}

/**
 * Construct and start the worker's data layer.
 *
 * @param bootstrap        the config frame from Electron main (storage path, flags, KEK).
 * @param deps.ipc         the IPC channel; every subsystem emits through it.
 * @param deps.log         the entry's logger, used for the boot narration.
 * @param deps.membershipControl   the entry's membership-control handler (it needs the handler
 *                                 closure's state, so it is passed in rather than moved here).
 * @param deps.publishRevealRoots  pushes the reveal allowlist to Electron main.
 * @param deps.memberRegistry  the entry's member-registry collaborators (`memberRegistry` in
 *                         worker/main.js), spread into the MemberViews subsystem's deps.
 * @param deps.swarm       false skips the swarm, the content swarm and topic joins — how the
 *                         single-peer test suite boots the data layer with no network.
 * @param deps.onPartialRoot  called with `{ close }` before anything starts, so a shutdown that
 *                         arrives mid-boot can still stop what has started.
 * @param deps.masterSecret  overrides the identity unlock; undefined resolves M from
 *                         bootstrap.identityKEK as production does.
 * @returns the root: the handles the entry's handlers need, plus close().
 */
/** @typedef {Awaited<ReturnType<typeof boot>>} WorkerRoot */

export async function boot(bootstrap, {
  ipc, log, membershipControl = null, publishRevealRoots = () => {}, memberRegistry = {},
  swarm = true, onPartialRoot = null, masterSecret = undefined,
} = {}) {
  const life = createLifecycle({ log })
  let durable = null
  let publishService = null
  /** @type {OverlayBackend | null} */
  let overlayBackend = null
  /** @type {FileWatchers | null} */
  let fileWatchers = null
  let supervisor = null
  /** @type {Backup | null} */
  let backup = null
  let closing = false

  // The reverse of boot, defined BEFORE anything starts and handed to the caller at once. A
  // shutdown can arrive at any point during boot — the pipe closes when Electron main dies, and
  // the passes after the swarm comes up run for seconds on a large library — and the entry has to
  // be able to stop whatever has started so far. Until this is published, `root` is null and a
  // quit would exit without announcing departure or dropping the swarm.
  //
  // The first steps are deliberately NOT in reverse order: announce departure, stop the file
  // watchers and abort hashing FIRST, then a short flush window, so the departure datagram leaves
  // UDX before any socket drops and no file event reaches a data layer that is closing.
  //
  // The budgets bound the subsystem drains (their ceilings sum past the entry's hard deadline);
  // an unbounded drain would leave the swarms and the store never closed, which is worse than
  // abandoning it. Each tier gets its own budget: one shared deadline let a busy runtime tier
  // spend all of it and skip the durable tier outright — including the store close that releases
  // the RocksDB lock, and the audit log's drain that records the shutdown's own audit rows.
  async function close({ budgetMs = 1500, durableBudgetMs = 1500 } = {}) {
    // First, ahead of the flush window below: no subsystem's `stopping` is set until life.close()
    // runs, so a probe firing in between reads a healthy lifecycle and could re-arm work this
    // shutdown has already stopped. The lifecycle's reverse close order covers the timer, not a
    // probe already awaiting a recovery.
    closing = true
    try { supervisor?.pause() } catch {}
    if (swarm) { try { broadcastDeparture() } catch {} }
    // The swarms start leaving their topics now, beside the closes below that need no network; the
    // control swarm's close waits for them, bounded (swarm-goodbye.js).
    try { beginGoodbye() } catch {}
    try { fileWatchers?.halt() } catch {}
    try { abortInFlightPublishes() } catch {}
    try { publishService?.halt() } catch {}
    // Ref'd: this is the only await on the close path with no work behind it, and an unref'd
    // timer here empties the loop for any in-process caller that holds no other handle.
    try { await new Promise((resolve) => setTimeout(resolve, 150)) } catch {}

    await life.close({ deadlineAt: Date.now() + budgetMs })
    // Last: the runtime tier's overlay teardown is what emits the serve-completed rows this tier
    // records, and closing the store closes every session anything still holds.
    await durable?.close({ deadlineAt: Date.now() + durableBudgetMs })
  }
  onPartialRoot?.({ close })

  try {
    return await start()
  } catch (err) {
    // A boot that throws must still close what it started: `root` is never assigned in the entry
    // on this path, so nothing downstream would. Close, then rethrow.
    log.error('boot failed:', err.code ? `${err.code}: ${err.message}` : err.message)
    await close().catch((closeErr) => log.warn('cleanup after failed boot failed:', closeErr.message))
    throw err
  }

  async function start() {

    log.info('starting...')

    const tier = await bootDurable(bootstrap, { ipc, log, masterSecret, onTier: (d) => { durable = d } })
    const { store, auditLog, durableMigrations, localBees } = tier
    // Restore mode: the profile was restored and peers may hold more of it, so every boot step that
    // writes it waits for the next worker, and so does the leftover sweep, whose wanted set is read
    // from the records this store has not caught up on yet.
    const restoring = profileHeld()
    // While another computer runs this identity every write is refused, so these wait for
    // resumeWrites: a refusal here would end the start, with it the only way to lift the stop.
    if (!profileWritesPaused()) await announceCapabilities()
    // Ordered and positioned by the migration list, not by this call site: both of these must land
    // BEFORE the initial publish scans and before the overlay backend opens its index.
    const content = await runMigrations('content', { log })

    // Constructed here (side-effect-free) so OwnedFolders can take its settle callback at wiring
    // time; started below, after the swarm and the topic joins, so its resume passes read a fully
    // wired data layer.
    // Before everything that arms a watch: the overlay's rehydrate re-arms the loose files, the
    // mirrors arm their roots, the mount runtime the owned folders.
    fileWatchers = await life.start(new FileWatchers('file-watchers'))
    const mounts = new MountsRuntime('mounts', { ipc, watchers: fileWatchers })
    // Before every hook consumer and before the swarm: an inbound connection that landed without
    // the overlay channel attached would silently never get one.
    overlayBackend = await life.start(new OverlayBackend('overlay', {
      ipc,
      broadcastSharePrepare: broadcastSharePrepareProgress,
      watchers: fileWatchers,
    }))
    // After the overlay, whose snapshot it reads, and before the swarms, so the first connection's
    // opening is already recorded.
    await life.start(new TransferTrace('transfer-trace'))
    await life.start(new TransferMeter('transfer-meter', { ipc }))
    publishService = await life.start(new PublishService('publish'))
    const ownedFolders = await life.start(new OwnedFolders('owned-folders', {
      ipc,
      publishService,
      settleScan: (promise, spaceId, shareId) => mounts.settleScanStatus(promise, spaceId, shareId),
      broadcastIndex: broadcastShareIndexProgress,
    }))
    await life.start(new ForeignMirrors('foreign-mirrors', { ipc, watchers: fileWatchers }))
    await life.start(new EchoGuardPurge('echo-guard'))
    await life.start(new PeerWatch('peer-watch'))
    // Reconcilers register with the flows they complete, then one pass finishes everything a prior
    // process left half-done. Before the swarm and the topic joins: recovery re-asserts durable
    // departures and drops mount records, and a join racing that would re-arm a watcher or a
    // mirror against a space this pass is about to forget.
    const intents = createIntentLog({ bee: getIntentsBee, log })
    registerFolderIntents(intents)

    const knownSpaces = await listSpaces()
    if (!restoring) {
      await resumeInterruptedLeaves(knownSpaces, log)
      await intents.recover()
    }
    const activeSpaces = knownSpaces.filter((s) => !s.leaving)
    // Hydrated here, from the spaces that SURVIVED the interrupted-leave pass above, and off the
    // scan that pass already did. A space being left keeps no download root: hydrating it would
    // leak a dead space's folder into main's reveal allowlist and into mount validation for the
    // whole session (the resume path purges the record without going through space:leave's forget).
    // Safe this late — nothing between store init and here reads a download root, and main.js calls
    // ipc.start() (which admits the first frame that could) only after boot() has returned.
    await settleSpaceFolders(activeSpaces, log)
    hydrateDownloadRoots(activeSpaces)
    publishRevealRoots()
    if (!restoring) await backfillMembership(activeSpaces, log)

    // Before the swarm: starting it wires the registry's collaborators, and a handshake that
    // landed while they were still the no-op defaults would read every peer as disconnected.
    // Also before the topic joins, so an inbound membership:request from a departed peer that
    // reconnects can't be handled with an unseeded tombstone set — which would misread `hadLeft`,
    // take the reconnect re-grant shortcut, and clear the durable tombstone before it was loaded.
    await life.start(new MemberViews('member-views', { overlayBackend, ...memberRegistry }))

    // On every install: without an accepted license it holds nothing. Before the swarms, so they
    // start on the organization's relay, and before the backup, so its first open already sees an
    // organization's folder.
    const managed = await life.start(new ManagedConfig('managed', {
      ipc,
      storage: bootstrap.storage,
      network: swarm,
      installId: tier.installId,
      applyRelayConfig: () => applyRelayConfig(log),
      getBackup: () => backup,
    }))

    // `swarm: false` is how the single-peer test suite boots the data layer without a network.
    if (swarm) {
      const swarmSubsystem = await life.start(new Swarm('swarm', {
        ipc,
        membershipControl,
        overlayBackend,
        stalledOwners: () => overlayBackend.awaitedOwnerKeys(),
        // Held nowhere but here: a private relay's member seed is a bearer credential. The seed main
        // hands over with the key is for a vault only main can open.
        relaySeedHex: readRelaySeed(bootstrap.storage, bootstrap.identityKEK, log) ?? bootstrap.relaySeed ?? null,
      }))
      await life.start(new ContentSwarm('content-swarm', { swarm: swarmSubsystem, overlayBackend, onPeerBound: pokeMemberSpacesByKey }))
      // After BOTH: getContentSwarm() is null until the content swarm starts, and a relay
      // installed on the control swarm alone leaves every file byte unrelayed.
      applyRelayConfig(log)
    }

    // Deferred past the core-opening init above so the compaction (which scrubs migrated plaintext
    // and rewritten local-bee history from old SSTs) doesn't contend with boot I/O.
    if (stageCompacted(durableMigrations) || localBees.compact || stageCompacted(content)) {
      compactStore().catch((err) => log.warn('post-migration compaction failed:', err.message))
    }

    await sweepOrphans(activeSpaces, log)

    if (swarm) {
      for (const space of activeSpaces) {
        await joinSpaceTopic(space.spaceId)
      }
    }
    await replayPendingLeaves(swarm, log)

    // The mount runtime and the sweeps start after every subsystem they poll, so nothing they
    // sweep is still opening.
    await life.start(mounts)
    await life.start(new Sweeps('sweeps', { ipc, auditLog }))

    // After every subsystem has started, not interleaved with their startup: the sweep opens each
    // own catalog to build its wanted set, and doing that while the publish and owned-folder
    // subsystems are still coming up leaves an owner that boots, answers IPC, and never serves. Running here also keeps it after the content migrations and the overlay start,
    // both load-bearing: migrateCatalogsToEncrypted still needs the plaintext catalog it copies
    // from (a sweep ahead of it would classify that core as stray and delete it), and
    // getOverlayLocalDiscoveryKeys returns [] while the overlay is down, which would leave the
    // index cores out of the wanted set.
    if (!restoring) {
      try { await cleanupOrphanedData() } catch (err) {
        log.warn('leftover metadata cleanup failed:', err.message)
      }
    }
    // Not while anything is held: a held bee may be behind what peers hold, and backing it up would
    // record that as the newest state. The backup starts once the last hold is released, unless
    // this boot is already shutting down.
    const startBackup = async () => {
      if (closing || backup) return
      const started = await life.start(new Backup('backup', { ipc, corestore: getStore, storagePath: bootstrap.storage, installId: tier.installId ?? 'unknown-install' }))
      if (closing) await started.close()
      else {
        backup = started
        // The organization's report carries the backup's state, which it had none of until now.
        managed.backupOpened()
      }
    }
    const restoreCatchUp = heldNames().length
      ? await life.start(new RestoreCatchUp('restore-catch-up', {
        ipc,
        profile: tier.profile,
        onAllReleased: startBackup,
        onCatalogReleased: (spaceId) => mounts.rescanSpace(spaceId),
      }))
      : null
    if (!heldNames().length) await startBackup()

    // After every subsystem it will supervise, so the lifecycle's reverse close order stops it
    // FIRST. It reads life.started; the durable tier is deliberately unsupervised — nothing there
    // has a recoverable unit, and closing a store-backed handle would close every session with it.
    supervisor = await life.start(new Supervisor('supervision', { lifecycle: life }))

    return {
      close, store, mounts, intents, ownedFolders, publishService, overlayBackend, restoreCatchUp, managed, fileWatchers,
      backup: () => backup,
      backupPaused: () => restoreCatchUp !== null && backup === null,
      applyRelayConfig: () => applyRelayConfig(log),
      // What a start leaves out while another computer runs this identity, once this one was chosen.
      // A profile still held for a restore waits on, for the start after its release.
      resumeWrites: async () => {
        if (profileWritesPaused()) return
        await announceCapabilities()
        await backfillMembership((await listSpaces()).filter((s) => !s.leaving), log)
      },
      health: () => [...(durable?.health() || []), ...life.health()],
      supervision: () => supervisor?.stats() ?? null,
    }
  }
}

// What this version can do, for the other members' versions to read in the profile.
async function announceCapabilities() {
  await ensureMembershipManifestCap()
  await ensureRolesCap()
  await ensureSharesCap()
  await ensureFolderMirrorsCap()
}

async function resumeInterruptedLeaves(knownSpaces, log) {
  // Finish any leave a prior process interrupted (durable `leaving` marker still present) BEFORE
  // the membership backfill — otherwise markOwnMembership below re-asserts active:true and silently
  // resurrects the space, undoing the user's leave (and diverging from co-members who already
  // revoked). Runs pre-swarm: the completion is purely durable-local; co-members converge on the
  // member del via replication, like any offline leave.
  for (const space of knownSpaces) {
    if (!space.leaving) continue
    // The interrupted teardown may have died BEFORE its leave frame reached anyone — arm the
    // pending-leave replay (the live teardown's own machinery) so the departure still gets
    // announced once a co-member connects. Armed before the resume deletes the record: the
    // replay setup below skips markers whose record still exists, so a failed resume merely
    // retires this marker until the next boot re-arms it. Solo spaces skip (nobody to tell).
    const members = rosterOf(space).map((m) => m.publicKey)
    if (space.topic && members.length) {
      try { await persistPendingLeave(space.spaceId, space.topic, Date.now(), members) } catch (err) {
        log.warn('interrupted-leave replay arm failed:', space.spaceId, '-', err.message)
      }
    }
    try {
      await resumeInterruptedLeave(space.spaceId)
      // The live teardown also purges these spaceId-keyed rows; nothing else ever reclaims them
      // (the sweeps cover cores, not bee rows). Best-effort — the leave itself is already durable.
      try {
        await cleanupDownloadHistory(space.spaceId)
        await discardRowPartials(await clearPendingForSpace(space.spaceId))
      } catch (err) {
        log.warn('interrupted-leave transfer-row cleanup failed:', space.spaceId, '-', err.message)
      }
      log.info('completed interrupted leave at boot:', space.spaceId)
    } catch (err) {
      log.warn('resume interrupted leave failed:', space.spaceId, '-', err.message)
    }
  }
}

// Every space downloads into its own folder; a record from before that gets the app folder, and the
// recent list starts from the folders in use. The two steps fail apart: a failed backfill leaves
// that space answering the app folder (getDownloadDir), never a missing one, and the recent list is
// hydrated either way.
/** @internal the steps are injectable so a test can fail one */
export async function settleSpaceFolders(activeSpaces, log, { backfill = backfillSpaceFolders, hydrateRecent = hydrateRecentDownloadFolders } = {}) {
  const seed = getNewSpaceDownloadDir()
  try {
    await backfill(activeSpaces, seed)
  } catch (err) {
    log.warn('space download-folder backfill failed:', err.message)
  }
  try {
    await hydrateRecent(activeSpaces, seed)
  } catch (err) {
    log.warn('recent download folders could not be hydrated:', err.message)
  }
}

// The folders that hold a download or a partial, so Reveal and the sweep below reach them.
async function hydrateLandedFolders(activeSpaces, log) {
  try {
    const rows = await listPending()
    setLandedFolders([...rows.map((row) => row.destDir), ...await listClaimFolders(activeSpaces.map((s) => s.spaceId))])
  } catch (err) {
    log.warn('landed download folders could not be read:', err.message)
  }
}

// Membership manifest backfill plus the one-time creator-key passes.
async function backfillMembership(activeSpaces, log) {
  for (const space of activeSpaces) {
    try {
      await markOwnMembership(space.spaceId, { refresh: space.membershipRefresh === true, joining: joiningOf(space.spaceId, space) })
      if (space.membershipRefresh) await mutateSpace(space.spaceId, ({ membershipRefresh, ...rest }) => rest)
    } catch (err) {
      log.warn('manifest backfill failed for space', space.spaceId, '-', err.message)
    }
    try { await announceParticipation(space.spaceId, space) } catch (err) {
      log.warn('participation backfill failed for space', space.spaceId, '-', err.message)
    }
  }
  // First, so the two creator passes below read the split created-by-me field.
  try { await backfillCreatedBySelf() } catch (err) {
    log.warn('createdBySelf backfill failed:', err.message)
  }
  // One-time, idempotent backfill: stamp the member-set root (creatorKey) on self-created
  // spaces whose records predate the field. The OR-Set membership fold (conflict-free
  // add/remove roster) seeds its root of trust from it.
  try { await backfillSelfCreatedCreatorKey() } catch (err) {
    log.warn('creatorKey backfill failed:', err.message)
  }
  // One-time migration: flag joined spaces whose creatorKey was TOFU-pinned (trust on first
  // use) from a bearer invite as unverified, so the handshake cross-check re-authenticates
  // the member-set root on the next connection.
  try { await flagUnverifiedJoinedCreators() } catch (err) {
    log.warn('creatorKey migration failed:', err.message)
  }
  // Pre-v1.7.0 records cannot be upgraded and the data layer now assumes an encrypted space
  // throughout, so name them here rather than let one fail obscurely later. The renderer shows
  // the same spaces as unsupported.
  const legacy = activeSpaces.filter(isLegacySpace)
  if (legacy.length) log.warn('unsupported pre-encryption space(s):', legacy.map((s) => s.spaceId).join(', '))
}

// Crash leftovers: partials, retired peer-cache cores, orphaned receive journals. All
// best-effort — a failure here defers reclamation, it never blocks boot.
async function sweepOrphans(activeSpaces, log) {
  await hydrateLandedFolders(activeSpaces, log)
  // Before the partial sweep, so a forgotten row's partial goes in the same pass: it goes with its
  // row (discardRowPartials), whichever folder it sits in.
  try {
    const forgotten = await forgetStaleFailures()
    if (forgotten.length) {
      log.info('forgot', forgotten.length, 'failed downloads past their age cap')
      await discardRowPartials(forgotten)
    }
  } catch (err) {
    log.warn('failed-download age-out failed:', err.message)
  }
  try {
    // Sweep Downloads (loose/folder downloads) + every foreign mount dir (mirror fetches
    // write partials at the file's nested location), reclaiming crash-orphaned partials
    // while keeping any a paused/in-flight transfer can still resume from.
    const foreignDirs = (await listForeignMounts()).map((m) => m.mountPath)
    const sweep = await cleanupOrphanedPartials(listDownloadRoots(), foreignDirs)
    if (sweep.swept || sweep.failed) {
      log.info('partial sweep:', sweep.swept, 'reclaimed across', sweep.rootsScanned, 'roots,', sweep.failed, 'unreadable')
    }
  } catch (err) {
    log.warn('partial sweep failed:', err.message)
  }

  // The background stage: flag-guarded and deliberately NOT awaited, so its compaction never
  // blocks boot. runMigrations never rejects, so there is nothing here to guard. The compaction is
  // the caller's here as everywhere else — a migration reports that it moved bytes, it does not
  // decide when the store pays for it.
  runMigrations('background', { log }).then((results) => {
    if (stageCompacted(results)) compactStore().catch((err) => log.warn('background compaction failed:', err.message))
  })

  try {
    sweepOrphanedJournals()
  } catch (err) {
    log.warn('journal sweep failed:', err.message)
  }
}

async function replayPendingLeaves(swarm, log) {
  // Replay leaves that never reached a member (leave-while-alone): re-join each marker's
  // topic and let the swarm re-announce the leave frame on every new connection; the first
  // co-member ack clears the marker and drops the topic again.
  if (swarm) configurePendingLeaves(async (spaceId) => {
    await clearPendingLeave(spaceId)
    await leavePendingLeaveTopic(spaceId)
  })
  if (swarm) configurePendingCancels((spaceId) => leavePendingCancelTopic(spaceId))
  try {
    for (const pl of await listPendingLeaves()) {
      // The marker is persisted mid-teardown, BEFORE the space record is purged. If the worker
      // died in that window the record survives (the leave was interrupted, the user still has the
      // space) — drop the stale marker rather than replaying a leave for a live space, which would
      // otherwise swarm.leave() its topic on the first ack and strand it deaf until restart.
      if (!pl.topic || await getSpace(pl.spaceId)) { await clearPendingLeave(pl.spaceId); continue }
      registerPendingLeave(pl.spaceId, pl.topic, pl.ts || Date.now(), pl.members)
      if (swarm) joinPendingLeaveTopic(pl.spaceId, pl.topic)
      log.info('replaying pending leave for space', pl.spaceId)
    }
  } catch (err) {
    log.warn('pending-leave replay setup failed:', err.message)
  }
}