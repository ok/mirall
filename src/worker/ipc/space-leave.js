// @ts-check
// The space:leave handler. Its teardown ORDER is shared with boot's interrupted-leave pass through
// spaces/membership/leave-state.js (LEAVE_PHASES + runLeaveTeardown), so the two cannot drift.
/** @import { WorkerIpc } from '../../shared/core/ipc.js' */
/** @import { Logger } from '../../shared/core/logger.js' */
/** @import { WorkerRoot } from '../boot.js' */
/** @import { StoredSpace } from '../../shared/spaces/space.js' */
import { TARGET_KIND } from '../../shared/contract/audit-kinds.js'
import { selfActor, spaceRef, targetRef } from '../../shared/audit/audit-record.js'
import { record } from '../../shared/audit/audit-log.js'
import { unmountForeignFolder } from '../../shared/folders/foreign-verbs.js'
import { deleteOwnedMount, listForeignMounts, listOwnedMounts } from '../../shared/folders/mount-store.js'
import { stopOwnedFolder } from '../../shared/folders/owned-folders.js'
import { stopPublishingForSpace } from '../../shared/folders/publish-service.js'
import { purgeOwnCatalog } from '../../shared/shares/own-catalog.js'
import { readOwnShares, tombstoneShare } from '../../shared/shares/shares.js'
import { closeMemberView } from '../../shared/spaces/member-registry.js'
import { clearOwnMembership, getLocalPublicKeyHex } from '../../shared/spaces/profile.js'
import { getSpace } from '../../shared/spaces/space.js'
import { forgetSpaceRecord, markSpaceLeavingDurable, persistPendingLeave, purgeSpace } from '../../shared/spaces/leave-records.js'
import { runLeaveTeardown } from '../../shared/spaces/membership/leave-state.js'
import { forgetUnreferencedPeerCores } from '../../shared/storage/leftover.js'
import { purgeOwnRetiredDrive } from '../../shared/storage/retired-drive-cores.js'
import { looseForgetSpace } from '../../shared/transfer/overlay/loose-publish.js'
import { cancelSpaceDownloads } from '../../shared/transfer/overlay/share-downloads.js'
import { cleanupDownloadHistory } from '../../shared/transfer/files.js'
import { clearPendingForSpace } from '../../shared/transfer/pending-transfers.js'
import { discardRowPartials } from '../../shared/transfer/partial-sweep.js'
import { forgetListingMemo } from '../../shared/transfer/listing-memo.js'
import { disconnectPeersFromSpace, leaveSpaceTopic } from '../../shared/network/space-topics.js'
import { awaitLeaveAcks, hasPendingCancel, hasPendingLeave, isSpaceLeaving, joinPendingCancelTopic, joinPendingLeaveTopic, markSpaceLeaving, registerPendingCancel, registerPendingLeave, sendLeaveFrameToConnectedPeers, sendPendingCancelToConnected, takeLeaveAckedKeys, unmarkSpaceLeaving } from '../../shared/network/leave-protocol.js'
import { compactStore } from '../../shared/storage/compaction.js'
import { errorMessage } from '../../shared/core/errors.js'
import { assertProfileWritable } from '../../shared/core/restore-guard.js'
import { profileHeld } from '../../shared/core/restore-hold.js'
import { rosterOf } from '../../shared/spaces/membership/read.js'

// Persist a pending-leave marker BEFORE the record purge erases the topic, so the swarm can
// re-announce the leave to members who were offline at leave time (and boot re-joins the topic)
// until they provably apply it — without this they keep us as a ghost member forever. Arm iff
// some OTHER member did NOT ack: this excludes a solo space (no members → nobody to tell → no
// immortal marker) and covers a member that dropped mid-leave (never acked → still owed the
// replay), which the raw awaitLeaveAcks boolean conflated with "nobody was connected". ts is the
// leave stamp: a genuine later rejoin writes a strictly newer member/<S> ts and outranks the replay.
/** @param {string} spaceId @param {StoredSpace | null} space @param {Logger} log */
async function armPendingLeaveIfUnwitnessed(spaceId, space, log) {
  if (!space?.topic) return false
  const others = rosterOf(space).map((m) => m.publicKey)
  if (others.length === 0) return false
  const acked = takeLeaveAckedKeys(spaceId)
  if (others.every((k) => acked.has(k))) return false
  try {
    const leaveTs = Date.now()
    await persistPendingLeave(spaceId, space.topic, leaveTs, others)
    registerPendingLeave(spaceId, space.topic, leaveTs, others)
    log.info('leave unwitnessed — pending-leave marker armed:', spaceId)
    return true
  } catch (err) {
    log.warn('pending-leave persist failed:', errorMessage(err))
    return false
  }
}

// The teardown's leaveSpaceTopic dropped the topic — re-join it for the replay so a co-member
// returning THIS session still receives the leave (boot covers restarts). Re-check the live
// marker rather than a stale armed-flag: an ack that landed mid-teardown already cleared the
// marker and left the topic, and re-joining here would strand a zombie topic nothing can leave.
/** @param {string} spaceId @param {StoredSpace | null} space @param {Logger} log */
function rejoinPendingLeaveTopicAfterTeardown(spaceId, space, log) {
  if (!hasPendingLeave(spaceId) || !space?.topic) return
  try { joinPendingLeaveTopic(spaceId, space.topic) } catch (err) {
    log.warn('pending-leave topic rejoin failed:', errorMessage(err))
  }
}

// The live path's teardown steps. Unlike boot's pass they also stop the in-memory machinery —
// watcher, mirror loop, periodic reconcile, publish lane — that would otherwise keep writing to the
// catalog the purge closes.
/**
 * @param {string} spaceId
 * @param {{ mounts: WorkerRoot['mounts'], log: Logger, onPhase: (phase: string) => void, rosterKeys: string[] }} deps
 */
function liveLeaveSteps(spaceId, { mounts, log, onPhase, rosterKeys }) {
  return {
    clearMembership: async () => {
      // Best-effort here, unlike the boot pass's hard gate: the purge steps below still have
      // to run, and the durable marker already survives for the next boot to finish.
      try { await clearOwnMembership(spaceId) } catch (err) {
        log.warn('clearOwnMembership failed:', errorMessage(err))
      }
      onPhase('leave-frame')
      try { await sendLeaveFrameToConnectedPeers(spaceId, rosterKeys) } catch (err) {
        log.warn('leave-frame broadcast failed:', errorMessage(err))
      }
    },
    ownedMounts: async () => {
      for (const m of (await listOwnedMounts()).filter((x) => x.spaceId === spaceId)) {
        mounts.cancelPeriodicReconcile(spaceId, m.shareId)
        stopOwnedFolder(spaceId, m.shareId)
        mounts.unwatchOwned(m.shareId)
        await deleteOwnedMount(spaceId, m.shareId)
      }
      // Awaited: a cancelled publish still writes its revert on the next chunk boundary, and
      // that write must land before the purge below closes the catalog core.
      await stopPublishingForSpace(spaceId)
      looseForgetSpace(spaceId)
    },
    // Retire our share advertisements (deletedAt), like the unshare path. Without this our
    // profile bee keeps advertising share/<S>/<id>, so on a rejoin a co-member reads it back
    // and a folder they mirrored re-surfaces before any re-approval.
    shares: async () => {
      for (const s of await readOwnShares(spaceId)) await tombstoneShare(spaceId, s.id)
    },
    foreignMounts: async () => {
      for (const m of (await listForeignMounts()).filter((x) => x.spaceId === spaceId)) {
        await unmountForeignFolder(spaceId, m.shareId)
      }
    },
    // The forget stays below with the rest of the teardown: it must land AFTER the bounded
    // ack flush, which the boot pass has no equivalent of.
    forget: async () => {},
  }
}

/**
 * @param {WorkerIpc} ipc
 * @param {{ log: Logger, mounts: WorkerRoot['mounts'], overlayBackend: WorkerRoot['overlayBackend'], discardPendingSpace: (spaceId: string) => Promise<void>, dropSpaceDownloadRoot: (spaceId: string) => void }} deps
 */
export function registerSpaceLeave(ipc, { log, mounts, overlayBackend, discardPendingSpace, dropSpaceDownloadRoot }) {
  // A leave must stop serving the space's bytes, so a wiring without the overlay is refused here
  // rather than completing leaves that keep streaming.
  if (!overlayBackend) throw new TypeError('registerSpaceLeave: overlayBackend is required')
  const overlay = overlayBackend
  ipc.handle('space:leave', async (msg) => {
    // A teardown is already in flight (it can outlive the IPC response) — a re-click must be a no-op,
    // not a second run that clobbers the in-flight leave-ack tracking and re-purges half-torn state.
    // Claim the flag SYNCHRONOUSLY before any await, so two near-simultaneous leaves can't both pass
    // the guard during the getSpace round-trip below.
    if (isSpaceLeaving(msg.spaceId)) return { ok: true }
    markSpaceLeaving(msg.spaceId)
    // A pending space was never joined — take the lightweight cancel path instead of the teardown,
    // which assumes a materialized space.
    const pending = await getSpace(msg.spaceId)
    // Leaving lowers the co-members a held profile waits for: leaving every space would release it with
    // nobody having confirmed it. A pending request writes nothing to the profile and may be withdrawn.
    if (pending && pending.status !== 'pending' && profileHeld()) {
      unmarkSpaceLeaving(msg.spaceId)
      assertProfileWritable()
    }
    // Recorded up front, while the space record still exists: the teardown deletes it, and the row
    // must carry the name snapshot or it renders as raw hex forever afterwards.
    if (pending) {
      record('space.left', {
        actor: selfActor(),
        space: spaceRef(pending.spaceId, pending.name),
        target: targetRef(TARGET_KIND.SPACE, pending.spaceId, pending.name),
        subject: { wasPending: pending.status === 'pending' },
      })
    }
    if (pending?.status === 'pending') {
      unmarkSpaceLeaving(msg.spaceId)   // a pending cancel is not a teardown
      log.info('cancel pending join:', msg.spaceId)
      // Tell members who saw our request to drop it. A lost frame self-heals: register a pending
      // cancel replayed on every connection until a member acks it applied, and re-join the topic
      // (discard purges it) so a member offline now can still be reached. The initial send goes
      // through sendPendingCancelToConnected so the ack from a currently-connected member is honored.
      if (pending.topic) {
        registerPendingCancel(msg.spaceId, pending.topic, getLocalPublicKeyHex())
        sendPendingCancelToConnected()
      }
      await discardPendingSpace(msg.spaceId)
      // Re-join for replay ONLY if a member hasn't already acked during the teardown above (which
      // clears the pending cancel) — otherwise we'd re-join a purged topic nothing ever leaves.
      if (pending.topic && hasPendingCancel(msg.spaceId)) joinPendingCancelTopic(msg.spaceId, pending.topic)
      return { ok: true }
    }

    const memberViewClosed = closeMemberView(msg.spaceId)
    log.info('leave starting:', msg.spaceId)
    // markSpaceLeaving already set above (before the getSpace await) so files:list reads short-circuit.

    // The teardown runs as a background task that tracks its phase. The load-bearing signals (leave
    // frame, clearOwnMembership) and the durable catalog-record delete land before the slow steps
    // (swarm leave, peer core close/compaction, purge), so a stall there answers the renderer and
    // finishes in the background instead of holding the UI for the full IPC timeout. `phase` names
    // where it is so a stall is diagnosable from the logs.
    const tracker = { phase: 'start' }
    let space = null
    const teardown = (async () => {
      try {
        // Durable leaving marker BEFORE the member del: a quit anywhere in this teardown is then
        // completed at the next boot (resumeInterruptedLeave) instead of being reverted by the
        // markOwnMembership backfill. Best-effort.
        tracker.phase = 'mark-leaving'
        try { await markSpaceLeavingDurable(msg.spaceId) } catch (err) {
          log.warn('durable leaving mark failed:', errorMessage(err))
        }
        // The durable departure (member/<S> del) is authored BEFORE the frame is broadcast, so it is
        // written and announced when co-members apply the leave and their live-follow can re-host it
        // for members offline at leave time. Same step order as boot's pass (spaces/membership/leave-state.js).
        const onPhase = (/** @type {string} */ phase) => { tracker.phase = phase }
        const rosterKeys = (pending?.members || []).map((m) => m.publicKey)
        await runLeaveTeardown(msg.spaceId, liveLeaveSteps(msg.spaceId, { mounts, log, onPhase, rosterKeys }), { log, onPhase })
        log.info('leave: own state cleared, waiting flush...')

        // Wait (bounded) for connected members to confirm they applied our leave — an observed signal
        // that their durable revokeApproval ran — instead of a blind fixed sleep. Resolves early on
        // full ack coverage; falls back to the cap for pre-upgrade peers that never ack.
        tracker.phase = 'flush'
        await awaitLeaveAcks(msg.spaceId, { capMs: 2000, floorMs: 500 })
        log.info('leave: flush done, gathering members...')

        space = await getSpace(msg.spaceId)
        const members = rosterOf(space)

        await armPendingLeaveIfUnwitnessed(msg.spaceId, space, log)

        // Drop the catalog record up front so the leave is durable: if any purge step
        // below fails (or the worker dies mid-teardown), the space is already gone from
        // the list and won't reappear — leftover cores are reclaimable, a stuck space is
        // not.
        tracker.phase = 'forgetSpaceRecord'
        try { await forgetSpaceRecord(msg.spaceId) } catch (err) {
          log.warn('leave: catalog record delete failed:', errorMessage(err))
        }
        dropSpaceDownloadRoot(msg.spaceId)

        // Cancel + discard any in-flight downloads for this space before the purges, so the
        // download engine stops fetching (no orphaned partial) and can't re-write the
        // download-history rows cleanupDownloadHistory/clearPendingForSpace purge below.
        await cancelSpaceDownloads(msg.spaceId)
        // ...and stop SERVING this space to everyone else. The cancel above only walks OUR OWN
        // fetch slots — as the owner we have none, so without this a leave stops nothing on the
        // serving side and the content plane keeps streaming the space's bytes. Runs BEFORE the
        // purges: it needs serveIndex to still resolve hash → space.
        overlay.revokeServesForSpace(msg.spaceId)

        tracker.phase = 'leaveSpaceTopic'
        await leaveSpaceTopic(msg.spaceId)
        disconnectPeersFromSpace(msg.spaceId)
        log.info('leave: topic left, purging local...')

        tracker.phase = 'purge-local'
        await cleanupDownloadHistory(msg.spaceId)
        await discardRowPartials(await clearPendingForSpace(msg.spaceId), { live: overlay.engine?.activeDests() ?? [] })
        forgetListingMemo(msg.spaceId)
        try { await purgeOwnCatalog(msg.spaceId, space) } catch (err) {
          log.warn('leave: own catalog purge failed:', errorMessage(err))
        }
        if (space) {
          try { await purgeOwnRetiredDrive(space) } catch (err) {
            log.warn('leave: retired drive purge failed:', errorMessage(err))
          }
        }
        await purgeSpace(msg.spaceId)
        tracker.phase = 'forgetUnreferencedPeerCores'
        // The view's sessions on the members' profile cores close first: a purge keeps a core
        // that is still open.
        await memberViewClosed
        try { await forgetUnreferencedPeerCores(members) } catch (err) {
          log.warn('leave: peer-core gc failed:', errorMessage(err))
        }
        // One background compaction pass for everything purged above — never awaited, so the
        // leave completes as soon as the cores are tombstoned; the bytes come back shortly after.
        compactStore()
          .catch((err) => log.warn('leave: background reclaim compaction failed:', errorMessage(err)))
        tracker.phase = 'complete'
        log.info('leave: complete (reclaim compaction running in background):', msg.spaceId)
      } finally {
        unmarkSpaceLeaving(msg.spaceId)
        rejoinPendingLeaveTopicAfterTeardown(msg.spaceId, space, log)
      }
    })()

    // Never hold the renderer past this deadline: the leave is already durable (catalog record
    // dropped) and propagated (leave frame sent) well before the slow steps, so answer now and let
    // any straggling teardown finish in the background. The warn names the stalled phase so a real
    // hang is pinpointable from the console instead of surfacing only as a 30s IPC timeout.
    const LEAVE_RESPOND_DEADLINE_MS = 12000
    const stalled = await Promise.race([
      teardown.then(() => false, () => false),
      new Promise((resolve) => setTimeout(() => resolve(true), LEAVE_RESPOND_DEADLINE_MS)),
    ])
    if (stalled) {
      log.warn('leave: teardown exceeded', LEAVE_RESPOND_DEADLINE_MS, 'ms — stalled at phase:', tracker.phase, '— space', msg.spaceId, '— finishing in background')
      teardown.catch((err) => log.warn('leave: background teardown failed:', errorMessage(err)))
    }
    return { ok: true }
  })
}
