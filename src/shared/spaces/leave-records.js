// Durable leave state in the `spaces-meta` bee — the `leaving` marker, the `left/` tombstones
// and the `pendingleave/` markers (key layout: see space.js) — plus the record deletions and
// the boot pass that finishes an interrupted leave. The step ORDER a leave runs in is
// membership/leave-state.js; this module owns what survives a crash between those steps.
import { clearOwnMembership } from './profile.js'
import { listOwnedMounts, deleteOwnedMount, listForeignMounts, deleteForeignMount } from '../folders/mount-store.js'
import { readOwnShares, tombstoneShare } from '../shares/shares.js'
import { runLeaveTeardown } from './membership/leave-state.js'
import { getStore } from '../core/store.js'
import { prefixRange } from '../core/bee-keys.js'
import { createLogger } from '../core/logger.js'
import { spacesMeta, mutateSpace, deleteSpaceRecord, getSpace } from './space.js'
import { clearFileRecipients } from '../transfer/file-recipients.js'
import { recordRemoval } from '../storage/removal-evidence.js'
import { forgetSpaceActivity } from '../audit/space-activity.js'

const log = createLogger('leave-records')

// Durable, LOCAL-only leave tombstones: we observed a peer leave, so the member-view fold keeps
// subtracting it after a restart (including the creator/root, where revokeApproval cannot help).
// Never replicated, so it only ever suppresses the leaver in OUR OWN fold — no cross-peer eviction.
// Stamped with the leaver's clock so a genuine rejoin (a strictly-later member/<S> ts) self-clears
// it via tombstoneActive.
const LEFT_TOMBSTONE_PREFIX = 'left/'
const leftRange = (spaceId) => prefixRange(LEFT_TOMBSTONE_PREFIX + spaceId + '/')
// Coerced to a positive finite number: a negative reaching the tombstoneActive comparison would
// flip it false and re-admit the leaver, so on-disk garbage collapses to an inert 0.
const sanitizeLeaveTs = (v) => (Number.isFinite(v) && v > 0 ? v : 0)

// One ~1-record tombstone per lifetime departure, cleared on the leaver's rejoin (dropTombstone) and
// on space deletion (clearAllLeftTombstones). Writers go through the registry's per-space cap,
// which only ever clears a tombstone the fold no longer authorizes: one whose del has not
// replicated is exactly the one that must survive.
export async function persistLeftTombstone(spaceId, key, leaveTs) {
  await spacesMeta().put(LEFT_TOMBSTONE_PREFIX + spaceId + '/' + key, { leaveTs: sanitizeLeaveTs(leaveTs) })
}

// Non-throwing by contract (the caller ignores the result). A del that fails leaves the durable
// tombstone to re-seed the fold at the next boot, so it must not be silent.
export async function clearLeftTombstone(spaceId, key) {
  try { await spacesMeta().del(LEFT_TOMBSTONE_PREFIX + spaceId + '/' + key) } catch (err) {
    log.warn('could not clear a leave tombstone — the member stays suppressed after the next restart:', spaceId, key.slice(0, 12) + '...', '-', err.message)
  }
}

export async function loadLeftTombstones(spaceId) {
  const out = new Map()
  for await (const entry of spacesMeta().createReadStream(leftRange(spaceId))) {
    out.set(entry.key.slice((LEFT_TOMBSTONE_PREFIX + spaceId + '/').length), sanitizeLeaveTs(entry.value?.leaveTs))
  }
  return out
}

// The stamp of the last leave we applied for a member, kept apart from the tombstone because it
// outlives it: a rejoin request lifts the tombstone, while the departure it guarded against stays
// in our copy of the leaver's log until the fresh record replicates. Its own key namespace, so a
// build that does not know it reads no tombstone from it. LOCAL-only, one small row per member that
// ever left the space, dropped with the space.
const APPLIED_LEAVE_PREFIX = 'leaveapplied/'
const appliedRange = (spaceId) => prefixRange(APPLIED_LEAVE_PREFIX + spaceId + '/')

export async function persistAppliedLeave(spaceId, key, ts) {
  await spacesMeta().put(APPLIED_LEAVE_PREFIX + spaceId + '/' + key, { ts: sanitizeLeaveTs(ts) })
}

export async function loadAppliedLeaves(spaceId) {
  const out = new Map()
  for await (const entry of spacesMeta().createReadStream(appliedRange(spaceId))) {
    out.set(entry.key.slice((APPLIED_LEAVE_PREFIX + spaceId + '/').length), sanitizeLeaveTs(entry.value?.ts))
  }
  return out
}

async function clearLeaveRows(range, what) {
  const keys = []
  for await (const entry of spacesMeta().createReadStream(range)) keys.push(entry.key)
  for (const k of keys) {
    try { await spacesMeta().del(k) } catch (err) {
      log.warn('could not clear ' + what + ' with its space:', k, '-', err.message)
    }
  }
}

async function clearAllLeftTombstones(spaceId) {
  await clearLeaveRows(leftRange(spaceId), 'a leave tombstone')
  await clearLeaveRows(appliedRange(spaceId), 'an applied-leave stamp')
  await clearLeaveRows(appliedRemovalRange(spaceId), 'an applied-removal stamp')
  await clearSeenOwners(spaceId)
}

// ── applied removals ────────────────────────────────────────────────────────────
// When this device first acted on an owner's removal of a member. A request to come back counts
// only when it was heard after that, and a restart must not move the stamp past such a request.
const APPLIED_REMOVAL_PREFIX = 'removalapplied/'
const appliedRemovalRange = (spaceId) => prefixRange(APPLIED_REMOVAL_PREFIX + spaceId + '/')

export async function persistAppliedRemoval(spaceId, key, ts) {
  await spacesMeta().put(APPLIED_REMOVAL_PREFIX + spaceId + '/' + key, { ts: sanitizeLeaveTs(ts) })
}

export async function clearAppliedRemoval(spaceId, key) {
  await spacesMeta().del(APPLIED_REMOVAL_PREFIX + spaceId + '/' + key)
}

export async function loadAppliedRemovals(spaceId) {
  const out = new Map()
  for await (const entry of spacesMeta().createReadStream(appliedRemovalRange(spaceId))) {
    out.set(entry.key.slice((APPLIED_REMOVAL_PREFIX + spaceId + '/').length), sanitizeLeaveTs(entry.value?.ts))
  }
  return out
}

// ── owners last seen ────────────────────────────────────────────────────────────
// The owners this device last saw in a space, and each step-down's place in its author's log,
// kept so that a role changed while the app was closed is still told when it starts. Absent until the space's records were read once.
const SEEN_OWNERS_PREFIX = 'ownersseen/'

/** @param {string} spaceId @param {import('./membership/role-changes.js').SeenRoles} seen */
export async function persistSeenOwners(spaceId, seen) {
  await spacesMeta().put(SEEN_OWNERS_PREFIX + spaceId, seen)
}

/** @param {string} spaceId @returns {Promise<import('./membership/role-changes.js').SeenRoles | null>} */
export async function loadSeenOwners(spaceId) {
  const held = (await spacesMeta().get(SEEN_OWNERS_PREFIX + spaceId))?.value
  if (!Array.isArray(held?.owners)) return null
  const stepped = Object.entries(held.stepped || {}).filter(([, seq]) => typeof seq === 'number')
  return { owners: held.owners.filter((key) => typeof key === 'string'), stepped: Object.fromEntries(stepped) }
}

async function clearSeenOwners(spaceId) {
  try { await spacesMeta().del(SEEN_OWNERS_PREFIX + spaceId) } catch (err) {
    log.warn('could not clear the owners last seen with their space:', spaceId, '-', err.message)
  }
}

// A leave broadcast that provably reached no member (nobody connected, or no ack)
// leaves the departure known only to the leaver's now-offline bee — co-members keep a
// ghost member forever. The marker survives the space-record purge (own key prefix in
// spaces-meta); the swarm re-announces the leave on new connections and boot re-joins
// the topic, until one co-member acks the durable apply and the marker clears.
const PENDING_LEAVE_PREFIX = 'pendingleave/'

export async function persistPendingLeave(spaceId, topic, ts, members = []) {
  await spacesMeta().put(PENDING_LEAVE_PREFIX + spaceId, { topic, ts, members })
}

// Non-throwing by contract. A del that fails means the leave is re-announced at the next boot,
// which is harmless but must not be invisible.
export async function clearPendingLeave(spaceId) {
  try { await spacesMeta().del(PENDING_LEAVE_PREFIX + spaceId) } catch (err) {
    log.warn('could not clear the pending-leave marker — the leave is re-announced at the next boot:', spaceId, '-', err.message)
  }
}

export async function listPendingLeaves() {
  const out = []
  for await (const entry of spacesMeta().createReadStream(prefixRange(PENDING_LEAVE_PREFIX))) {
    out.push({
      spaceId: entry.key.slice(PENDING_LEAVE_PREFIX.length),
      topic: entry.value?.topic || null,
      ts: entry.value?.ts || 0,
      members: Array.isArray(entry.value?.members) ? entry.value.members : [],
    })
  }
  return out
}

// Durable "leave in progress" marker, set as the FIRST durable step of space:leave — before
// clearOwnMembership. A quit anywhere in the teardown then leaves a record boot can finish,
// instead of markOwnMembership re-asserting active:true and resurrecting the space. A clean
// leave deletes the whole record (forgetSpaceRecord), so the marker only ever outlives a crash.
// A separate boolean, not a `status` value, so no existing status branch changes.
export function markSpaceLeavingDurable(spaceId) {
  return mutateSpace(spaceId, (space) => (space.leaving ? null : { ...space, leaving: true }))
}

// Delete only the space record. Used early in leave so the space disappears durably even if a later
// purge step fails — a partial teardown then leaves reclaimable orphan cores, not a space stuck in
// the list. Every removal through the leave and join flows goes through here, so it records the
// evidence the backup loss check needs, before any of the space's data can be swept.
export async function forgetSpaceRecord(spaceId, { kind = 'space-left' } = {}) {
  const space = await getSpace(spaceId)
  if (space) await recordRemoval({ kind, spaceId, name: space.name ?? null })
  await clearAllLeftTombstones(spaceId)
  await clearFileRecipients(spaceId)
  await deleteSpaceRecord(spaceId)
  // After the record: a failure here leaves a stale time, which the next boot drops, never a space.
  await forgetSpaceActivity(spaceId).catch((err) => log.warn('activity time not forgotten:', spaceId, err.message))
}

// The end of a leave: the record is gone and the store is flushed so the deletion survives a quit
// that follows immediately.
export async function purgeSpace(spaceId, { kind = 'space-left' } = {}) {
  await forgetSpaceRecord(spaceId, { kind })
  try { await getStore().storage.db.flush() } catch (err) {
    log.warn('flush after purgeSpace failed:', err.message)
  }
}

// Idempotently finish a leave a prior process interrupted: re-assert the durable departure
// (covers a crash BEFORE the member del), drop the space's mount records + own share ads (the
// boot restart loops iterate the MOUNT stores, so a surviving record would re-arm a watcher or
// mirror against the space this pass is about to forget), then delete the local record. Reclaim
// of leftover cores/partials is left to the orphan/leftover sweeps, matching the teardown's own
// "record dropped up front, leftovers reclaimable" contract. Only the member del is a hard gate
// (a throw keeps the marker so the next boot retries it — co-member convergence depends on it);
// the mount/share steps are best-effort so one bad record can't strand the others or the forget.
export async function resumeInterruptedLeave(spaceId) {
  await runLeaveTeardown(spaceId, {
    clearMembership: () => clearOwnMembership(spaceId),
    ownedMounts: async () => {
      for (const m of (await listOwnedMounts()).filter((x) => x.spaceId === spaceId)) {
        await deleteOwnedMount(spaceId, m.shareId)
      }
    },
    shares: async () => {
      for (const s of await readOwnShares(spaceId)) await tombstoneShare(spaceId, s.id)
    },
    foreignMounts: async () => {
      for (const m of (await listForeignMounts()).filter((x) => x.spaceId === spaceId)) {
        await deleteForeignMount(spaceId, m.shareId)
      }
    },
    forget: () => forgetSpaceRecord(spaceId),
  }, { log })
}
