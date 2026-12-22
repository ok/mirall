import { getSpace, listSpaces, mutateMembers, removeMember } from './space.js'
import { setDerivedRequests, clearJoinRequest, getConvergingMember } from './join-requests.js'
import { loadLeftTombstones, clearLeftTombstone, persistLeftTombstone, loadAppliedLeaves, persistAppliedLeave, loadAppliedRemovals, persistAppliedRemoval, clearAppliedRemoval, loadSeenOwners, persistSeenOwners } from './leave-records.js'
import { getLocalPublicKeyHex, revokeApproval, readMembershipRecord, capturePeerBee, peerBeeLength, hasOwnApproval, markApproval } from './profile.js'
import { createMemberView } from './member-view.js'
import { makeCaptureScheduler } from './peer-bee.js'
import { mergeMemberIdentity } from './membership/fold.js'
import { roleChangesFor, sameRoles, seenRolesOf } from './membership/role-changes.js'
import { foldPendingSet } from './membership/fold.js'
import { tombstoneActive, observedLeavers, voucheesToAdopt, departureAlreadyApplied } from './membership/fold.js'
import { getMembershipCaps } from '../core/runtime-config.js'
import { createLogger } from '../core/logger.js'
import { profileWritesPaused } from '../core/restore-guard.js'
import { createKeyedLock } from '../core/concurrency.js'
import { Subsystem } from '../core/subsystem.js'
import { recordResolved } from '../audit/audit-log.js'
import { TARGET_KIND } from '../contract/audit-kinds.js'
import { systemActor, spaceRef, targetRef } from '../audit/audit-record.js'
import { verifiedMembersOf, rosterEntryOf } from './membership/read.js'
import { allLifted, asksToComeBack, keptThroughUnread, ownRemovalSettled, recordsToLend } from './membership/removal-notice.js'

// Set by the worker. A hook, not an import: the overlay reaches back into spaces/ for the
// membership gate, so importing it here would close the cycle.
let membershipRevokedHook = null

const log = createLogger('member-registry')

// One live member-view per active v2 space. The view folds the replicated membership
// records into the current member set and, on every change (local or replicated),
// reconciles it into `space.members` (the renderer's read model) — making membership a
// derived fact, not a handshake-time cache. Swarm metadata (a connected peer's displayName /
// avatar / loose-catalog key) and the IPC emitter are injected so this module stays free of a
// swarm import (no cycle); swarm owns connectedPeers, this owns the derived set.
const views = new Map()   // spaceId -> { view, members: Set<keyHex> }

// Explicit-get capture of every followed roster bee, so enforcement reads (invite
// records, member records) stay answerable from a local contiguous snapshot after the
// author goes offline — independent of the follow's range download, which a starved
// replication session never delivers. Fire-and-forget everywhere; the convergence tick
// retries deficits under its own throttle.
const captures = makeCaptureScheduler({
  capture: (key) => capturePeerBee(key),
  coreLength: peerBeeLength,
  onError: (key, err) => log.debug('peer-bee capture failed:', key.slice(0, 12), err?.message || err),
})

// One bee is followed by every view whose roster reaches it, so a key is only retired
// once the last space referencing it closes — otherwise leaving one space would stop
// capturing a peer we still share another space with.
const captureRefs = new Map()   // keyHex -> Set<spaceId>

function trackCapture(spaceId, key) {
  let spaces = captureRefs.get(key)
  if (!spaces) { spaces = new Set(); captureRefs.set(key, spaces) }
  spaces.add(spaceId)
  captures.schedule(key)
}

function releaseCaptures(spaceId) {
  for (const [key, spaces] of captureRefs) {
    if (!spaces.delete(spaceId)) continue
    if (spaces.size === 0) {
      captureRefs.delete(key)
      captures.forget(key)
    }
  }
}

export function scheduleCapture(key) {
  captures.schedule(key)
}

export function captureDeficits() {
  return captures.incomplete()
}

// Peers we received a leave FRAME from. A leaver's `del member/S` is durable but may not
// replicate before they disconnect during teardown, so the fold would keep reading their
// stale `active:true` record and re-add them. This tombstone makes the (reliable) leave
// frame authoritative for the derived set: the fold subtracts these keys (so a confirmed
// leaver is never re-added), and the handshake gate ignores their lingering frames — until
// they genuinely rejoin (dropTombstone, driven by a fresh membership:request or a newer record).
// Durably backed by
// spaces-meta (loadLeftTombstones) so an applied leave survives a restart; the stored leave-ts
// lets a rejoin self-clear the tombstone via tombstoneActive.
const lefts = new Map()   // spaceId -> Map<keyHex, leaveTs>

// The stamp of the last leave applied for each key, on the leaver's clock. It is what makes
// applying a leave idempotent: a tombstone is lifted by the leaver's rejoin request, while the
// departure it guarded against stays in our copy of the leaver's log until the fresh record
// replicates. Kept past the tombstone and durably (leave-records.js), so a fold that reads that
// departure again, in this session or the next, does not take it for a new leave.
const appliedLeaves = new Map()   // spaceId -> Map<keyHex, appliedTs>

const DEFAULT_DEPS = {
  metaFor: () => null,              // (spaceId, key) => { displayName, avatar, looseCatalog* } | null (live swarm)
  isConnected: () => false,         // (spaceId, key) => bool (a live handshake for this space)
  profileFor: async () => null,     // (spaceId, key) => { displayName, avatar } | null (replicated bee)
  readmitConnected: () => {},       // (spaceId, keys[]) => void (admit derived peers we have a socket with)
  emitMembersUpdated: () => {},     // (spaceId) => void
  emitRolesUpdated: () => {},       // (spaceId) => void — who owns the space, or what an owner may do, changed
  rolesSettled: () => {},           // (spaceId, roles) => void — a fold that read every record it reaches
  roleChanged: () => {},            // (spaceId, { key, owner, by }) => void — a role this device's person is told about changed hands
  memberRemoved: () => {},          // (spaceId, key, { by, name, news }) => void — an owner's removal of this member is applied here; `news` when it is to be told
  selfRemoved: () => {},            // (spaceId, { by, removals, roles }) => void — the fold says an owner removed this device's person
  emitJoinRequest: () => {},        // (spaceId, { publicKey, displayName, avatar }) => void
  emitJoinRequestsUpdated: () => {},// (spaceId) => void
  memberFollowed: () => {},         // (spaceId, key) => void — this member's profile is now kept arriving
  memberViewClosed: () => {},       // (spaceId) => Promise<void> | void — nobody follows this space's members now
}

let deps = { ...DEFAULT_DEPS }

/** @internal */
export function configureMemberRegistry(next) {
  deps = { ...deps, ...next }
}

// Open a view for a space once it is approved AND has a creatorKey (the OR-Set root). Pending
// spaces and spaces without a creatorKey have no fold root to seed from, so they stay on the
// handshake-driven membership path instead.
export async function openMemberView(spaceId) {
  if (views.has(spaceId)) return
  // Claim the slot SYNCHRONOUSLY before any await so two concurrent opens can't both build a view
  // (the second would orphan the first's live bee-follow downloads). On any failure below we delete
  // the slot again, so a read throw never strands a poisoned `{view:null}` entry.
  const entry = { view: null, members: new Set(), pending: new Map(), prior: new Map(), unread: new Set(), creatorKey: null, removalsApplied: new Map(), lifted: new Map(), seenOwners: null, ownApprovals: new Map() }
  views.set(spaceId, entry)
  try {
    const space = await getSpace(spaceId)
    if (!space || !space.creatorKey || space.status === 'pending' || space.leaving) {
      views.delete(spaceId)
      return
    }
    entry.creatorKey = space.creatorKey
    // First, so a removed peer that announces itself before the first fold is still refused.
    entry.removalsApplied = await loadAppliedRemovals(spaceId)
    entry.seenOwners = await loadSeenOwners(spaceId)

    // Seed the tombstone set from durable storage so an applied leave keeps suppressing the leaver
    // across a restart (the in-memory Map alone would be gone). Merge, never clobber, in case a leave
    // frame already landed this session.
    const persisted = await loadLeftTombstones(spaceId)
    if (persisted.size) {
      const set = lefts.get(spaceId) || new Map()
      for (const [k, ts] of persisted) if (!set.has(k)) set.set(k, ts)
      lefts.set(spaceId, set)
    }

    const applied = await loadAppliedLeaves(spaceId)
    for (const [k, ts] of applied) rememberAppliedLeave(spaceId, k, ts)

    // Seed prior-membership belief (key → last-known member ts) from the durable roster
    // (space.members — the last folded set reconcile persists) AND from our own authored
    // approvals. The roster alone misses a vouchee reconcile dropped on a transient null read;
    // the approvals seed covers exactly the keys where a missed revoke matters, and it keeps a
    // leaver seeded until the revoke actually lands (the vouch is only gone once it does).
    // `prior` is separate from `members` (the pure fold result): a fold that runs before the
    // leaver's bee replicates must not erase the belief.
    for (const m of verifiedMembersOf(space)) entry.prior.set(m.publicKey, 0)
    const own = await readMembershipRecord(getLocalPublicKeyHex(), spaceId)
    for (const j of own?.approvals || []) if (!entry.prior.has(j)) entry.prior.set(j, 0)

    entry.view = createMemberView({
      spaceId,
      creatorKey: space.creatorKey,
      selfKey: getLocalPublicKeyHex(),
      onMembers: ({ members, considered, approved, vouchedJoinings, requests, denied, memberTs, inactive, unread, departedTs, foldStartedAt, ...folded }) => {
        entry.unread = unread || new Set()
        const roles = keptThroughUnread({ roles: withLocalLifts(entry, folded), unread: entry.unread, applied: entry.removalsApplied, before: entry.roles })
        entry.vouchedJoinings = vouchedJoinings || null
        noteRoles(spaceId, entry, roles)
        applyRemovals(spaceId, entry, roles)
        // Subtract leavers (see `lefts`): without this the fold re-adds a member whose del-record
        // hasn't replicated yet from their stale active copy. A tombstone self-clears once the leaver
        // re-asserts a newer member/<S> (tombstoneActive), covering the creator/root too.
        const left = lefts.get(spaceId)
        const eff = withoutLeavers(spaceId, members, left, memberTs)
        // The observed-leave decision reads `prior` (was a member, now reads active:false) before
        // the merge below; a leaver is never in `eff`, so its last-seen ts is retained. `prior` is
        // monotonic (bounded like the tombstones: distinct keys ever held), so an acted-on leaver
        // stays in it: the tombstone guards it while it stands, the applied-leave stamp after a
        // rejoin request lifted it.
        applyObservedLeaves(spaceId, entry, { inactive, departedTs }, new Set([entry.creatorKey, ...(approved || EMPTY)]))
        entry.members = eff
        for (const k of eff) entry.prior.set(k, memberTs?.get(k) ?? entry.prior.get(k) ?? 0)
        // Settled: nothing the tree reaches is unread, and the chain reaches our own approval.
        const settled = !entry.unread.size && eff.has(getLocalPublicKeyHex())
        if (settled) deps.rolesSettled(spaceId, roles)
        if (settled) noteRoleChanges(spaceId, entry, roles)
        reconcile(spaceId, eff, considered, settled, roles.removed).catch((err) => log.warn('reconcile failed:', spaceId, err.message))
        reconcilePending(spaceId, entry, { requests, denied, members: eff, approved: withOwnApprovals(entry, approved, foldStartedAt), lefts: left })
        noteOwnRemoval(spaceId, entry, roles)
      },
      onError: (err) => log.warn('member view error:', spaceId, err.message),
      onFollow: (key) => { trackCapture(spaceId, key); deps.memberFollowed(spaceId, key) },
    })
  } catch (err) {
    views.delete(spaceId)
    throw err
  }
  log.info('opened member view for space', spaceId)
}

function withoutLeavers(spaceId, members, left, memberTs) {
  if (!left || !left.size) return members
  const eff = new Set()
  for (const k of members) {
    const leaveTs = left.get(k)
    if (tombstoneActive(leaveTs, memberTs?.get(k) || 0)) continue
    if (leaveTs != null) dropTombstone(spaceId, k)
    eff.add(k)
  }
  return eff
}

function noteOwnRemoval(spaceId, entry, roles) {
  const self = getLocalPublicKeyHex()
  if (!roles.removed?.has(self) || !ownRemovalSettled({ roles, unread: entry.unread })) return
  const held = roles.removals?.get(self)
  deps.selfRemoved(spaceId, { by: held?.by ?? null, removals: namedStanding(held), roles })
}

export function closeMemberView(spaceId) {
  const entry = views.get(spaceId)
  if (!entry) return
  views.delete(spaceId)
  lefts.delete(spaceId)
  appliedLeaves.delete(spaceId)
  releaseCaptures(spaceId)
  setDerivedRequests(spaceId, null)
  // Returned so the shutdown path can await it — the view, and whoever was told of its members,
  // hold peer-bee sessions the store must not close underneath. Every other caller drops the
  // promise. The view stops naming members as its close begins, so none is named after this.
  const closing = [entry.view?.close?.(), deps.memberViewClosed(spaceId)]
  return Promise.allSettled(closing)
}

// Record that `key` left this space (from their leave frame) at the leaver's clock stamp `leaveTs`.
// Subtracted from the fold and honored by the handshake gate so a confirmed leaver doesn't resurrect
// from a stale record.
export function markLeft(spaceId, key, leaveTs) {
  let set = lefts.get(spaceId)
  if (!set) lefts.set(spaceId, set = new Map())
  set.set(key, leaveTs)
}

// Clear both the in-memory and the durable tombstone — a genuine rejoin (fresh membership:request,
// or a newer member/<S> ts observed by the fold). Returns the durable-clear promise (which never
// rejects — clearLeftTombstone swallows) so a caller can await it; the fold ignores it.
export function dropTombstone(spaceId, key) {
  lefts.get(spaceId)?.delete(key)
  return clearLeftTombstone(spaceId, key)
}

export function isLeft(spaceId, key) {
  return lefts.get(spaceId)?.has(key) || false
}

function rememberAppliedLeave(spaceId, key, ts) {
  let stamps = appliedLeaves.get(spaceId)
  if (!stamps) appliedLeaves.set(spaceId, stamps = new Map())
  stamps.set(key, Math.max(stamps.get(key) || 0, ts))
}

// Record that the leave stamped `ts` is applied for `key`: called only once our vouch is revoked,
// because a stamp set earlier would hide the retry of a revoke that failed. A leave without a
// stamp records nothing. The durable write is awaited but never rejects: a lost row only means
// the next session may act on that departure once more.
export async function noteLeaveApplied(spaceId, key, ts) {
  if (!(ts > 0)) return
  rememberAppliedLeave(spaceId, key, ts)
  try {
    await persistAppliedLeave(spaceId, key, appliedLeaves.get(spaceId)?.get(key) ?? ts)
  } catch (err) {
    log.warn('could not persist an applied-leave stamp:', spaceId, key.slice(0, 12) + '...', '-', err.message)
  }
}

// The fold's authorization tree as of its last run: the root plus every key a standing vouch
// reaches, whether or not it is live. Null before the view's first fold.
function foldAuthorizedKeys(spaceId) {
  const entry = views.get(spaceId)
  if (!entry?.creatorKey || !entry.approved) return null
  return new Set([entry.creatorKey, ...entry.approved])
}

// Who may hand over vouchees: the fold's tree, or before its first fold the verified roster, which
// reconcile writes from the fold. Null when the space has no fold root.
async function adoptionAuthority(spaceId) {
  const folded = foldAuthorizedKeys(spaceId)
  if (folded) return folded
  const space = await getSpace(spaceId)
  if (!space?.creatorKey) return null
  return new Set([space.creatorKey, ...verifiedMembersOf(space).map((m) => m.publicKey)])
}

// Take over a departing peer's vouchees so revoking our vouch for it doesn't strand the subtree it
// alone vouched for. MUST run before revokeApproval: once the leaver is unauthorized the fold stops
// walking its bee, so its approvals may never be readable again. Returns false when the record is
// unreadable or the space has no fold root — the caller then leaves the whole departure unapplied so
// a later fold retries, and never revokes on its own. A caller inside a fold passes that fold's own
// authorization set.
export async function adoptVouchees(spaceId, leaverKey, authorized = null) {
  const trusted = authorized ?? await adoptionAuthority(spaceId)
  if (!trusted) return false
  const rec = await readMembershipRecord(leaverKey, spaceId)
  if (!rec) return false
  for (const vouchee of voucheesToAdopt(rec.approvals, { selfKey: getLocalPublicKeyHex(), leaverKey, authorized: trusted })) {
    if (await hasOwnApproval(spaceId, vouchee)) continue
    await markApproval(spaceId, vouchee, rec.approvalJoinings?.get(vouchee) ?? null)
    log.info('adopted vouchee from a departing peer:', vouchee.slice(0, 12) + '...', '→', spaceId)
  }
  return true
}

// Durable leave tombstones per space stay within the member cap. A tombstone suppresses a key only
// while a standing vouch still authorizes it, so at the cap the ones the fold no longer authorizes
// are cleared first; a space still full of authorized ones refuses the new tombstone. Serialized per
// space, because the count and the write are separate awaits.
const tombstoneCapLock = createKeyedLock()

export function persistTombstoneWithinCap(spaceId, key, leaveTs) {
  return tombstoneCapLock(spaceId, () => persistWithinCap(spaceId, key, leaveTs))
}

async function persistWithinCap(spaceId, key, leaveTs) {
  const cap = getMembershipCaps().maxMembersPerSpace
  const held = await loadLeftTombstones(spaceId)
  if (cap && !held.has(key) && held.size >= cap) {
    const authorized = foldAuthorizedKeys(spaceId)
    let kept = held.size
    for (const k of held.keys()) {
      if (!authorized || authorized.has(k)) continue
      await clearLeftTombstone(spaceId, k)
      kept--
    }
    if (kept >= cap) {
      log.warn('leave tombstone cap reached — keeping the leave in memory only:', spaceId, key.slice(0, 12))
      return false
    }
  }
  await persistLeftTombstone(spaceId, key, leaveTs)
  return true
}

// Spaces whose last fold considered roster keys it could not read (records not replicated
// yet) — the level signal the convergence tick keys on. A healthy space returns nothing.
export function rosterDeficits() {
  const out = new Map()
  for (const [spaceId, entry] of views) {
    if (entry.unread?.size) out.set(spaceId, entry.unread)
  }
  return out
}

export function recomputeMemberView(spaceId) {
  views.get(spaceId)?.view?.recompute()
}

// Level-triggered twin of handleLeaveFrame: a peer we previously counted as a member whose bee
// now reads active:false (their durable `del member/<S>` replicated to us) is a genuine
// self-leave, even though the live leave frame never reached us (we were offline). Mirror the
// frame handler for it — revoke our grow-only vouch (so a later re-assert can't be silently
// re-admitted off it) and tombstone the leaver. leaveTs is the leaver's last-observed member ts
// (single-clock, so a genuine rejoin self-clears via tombstoneActive); 0 (inert) when unknown —
// the revoke, the load-bearing effect, is ts-independent. Skips a leaver whose tombstone stands
// (isLeft) and a departure whose stamp was already applied, so no leave is acted on twice by
// either path.
function applyObservedLeaves(spaceId, entry, { inactive, departedTs }, authorized) {
  const applied = appliedLeaves.get(spaceId)
  for (const key of observedLeavers(entry.prior, inactive)) {
    if (isLeft(spaceId, key)) continue
    const departed = departedTs?.get(key) || 0
    if (departureAlreadyApplied(applied?.get(key), departed)) continue
    applyObservedLeave(spaceId, key, { leaveTs: entry.prior.get(key) || 0, departed }, authorized)
  }
}

// Adoption and the revoke come FIRST and gate the tombstone: markLeft would satisfy the isLeft skip
// above (and the durable tombstone re-seeds it every boot), so tombstoning before either one failed
// would silence every retry while the vouch survives — the exact re-admit hole this closes. A
// failure leaves the key unhandled instead: the vouch keeps it seeded in `prior` at the next view
// open, so the next session's first fold retries. Every write here is idempotent, so an overlapping
// fold double-applying is harmless.
async function applyObservedLeave(spaceId, key, { leaveTs, departed }, authorized) {
  try {
    // Adoption must precede the revoke: the revoke unroots the leaver, after which the fold stops
    // walking its bee and the vouchees it alone carried could never be recovered.
    if (!(await adoptVouchees(spaceId, key, authorized))) {
      log.warn('observed-leave deferred — leaver record unreadable, cannot adopt:', spaceId, key.slice(0, 12))
      return
    }
    await revokeApproval(spaceId, key)
    applyLocalRevocation(spaceId, key)
  } catch (err) {
    log.warn('observed-leave revoke failed (will retry on a later fold):', spaceId, key.slice(0, 12), err.message)
    return
  }
  markLeft(spaceId, key, leaveTs)
  noteLeaveApplied(spaceId, key, departed)
  persistTombstoneWithinCap(spaceId, key, leaveTs).catch((err) => log.warn('observed-leave tombstone failed:', spaceId, key.slice(0, 12), err.message))
  // The other revocation path (a leave frame we received directly) is handled in swarm.js. This
  // one is driven by replication, and it must invalidate cached serve grants just the same:
  // without it we keep serving an ex-member whose departure we learned about through the fold.
  membershipRevokedHook?.(spaceId, key)
  // Learned through replication rather than a live frame, hence tier C on this kind. It records
  // our own vouch being withdrawn as a consequence of their departure — not a removal.
  recordResolved('membership.approval_revoked', async () => {
    const space = await getSpace(spaceId)
    return {
      actor: systemActor(),
      space: spaceRef(spaceId, space?.name ?? null),
      target: targetRef(
        TARGET_KIND.MEMBER,
        key,
        rosterEntryOf(space, key)?.displayName ?? null,
      ),
    }
  }, { context: { space: spaceId.slice(0, 12) }, spaceId })
  log.info('observed leave via replication — revoked + tombstoned:', key.slice(0, 12) + '...', '→', spaceId)
}

// An owner's removal takes effect on this device: the peer leaves the roster even while connected,
// loses its serve grants and its connection, and stays refused at every gate (isRemoved). The
// roster and the connection are put right on every fold, since a peer admitted in the moment
// before a view's first fold is found only then; the Activity Log row and the stamp are written
// once. Our own vouch is left standing: the fold counts no approval of a removed peer, and a
// removal that a more senior owner's statement later undoes then heals by itself.
function applyRemovals(spaceId, entry, { removed, removals }) {
  const now = removed || EMPTY
  for (const key of entry.removalsApplied.keys()) {
    if (now.has(key)) continue
    entry.removalsApplied.delete(key)
    clearAppliedRemoval(spaceId, key).catch((err) => log.warn('applied-removal stamp not cleared:', spaceId, key.slice(0, 12), err.message))
  }
  const self = getLocalPublicKeyHex()
  const fresh = new Set()
  for (const key of now) {
    if (key === self || entry.removalsApplied.has(key)) continue
    const ts = Date.now()
    fresh.add(key)
    entry.removalsApplied.set(key, ts)
    persistAppliedRemoval(spaceId, key, ts).catch((err) => log.warn('applied-removal stamp not kept:', spaceId, key.slice(0, 12), err.message))
  }
  const others = [...now].filter((key) => key !== self)
  // Read here: the same fold may go on to record the owners it saw.
  const caughtUp = entry.seenOwners !== null
  if (others.length) enforceRemovals(spaceId, others, { fresh, removals, caughtUp }).catch((err) => log.warn('removals not applied:', spaceId, err.message))
}

// Until this device has read the space in full once, a removal it finds may be older than its own
// joining: it is applied all the same, and told only when it takes someone off the roster here.
async function enforceRemovals(spaceId, keys, { fresh, removals, caughtUp }) {
  // Read before the roster drops anyone: the Activity Log row keeps the name.
  const space = await getSpace(spaceId)
  let dropped = false
  for (const key of keys) {
    const held = rosterEntryOf(space, key)
    const first = fresh.has(key)
    if (!first && !held && !deps.isConnected(spaceId, key)) continue
    if (first) clearJoinRequest(spaceId, key)
    if (held && await removeMember(spaceId, key)) dropped = true
    membershipRevokedHook?.(spaceId, key)
    deps.memberRemoved(spaceId, key, { by: removals?.get(key)?.by ?? null, name: held?.displayName ?? null, news: first && (caughtUp || !!held) })
    log.info('removal applied:', key.slice(0, 12) + '...', '→', spaceId)
  }
  if (dropped) deps.emitMembersUpdated(spaceId)
}

// True iff an owner's removal of `key` stands in this space, by the last fold or, before a view's
// first fold, by the removals this device applied in an earlier session.
export function isRemoved(spaceId, key) {
  const entry = views.get(spaceId)
  if (!entry) return false
  return entry.roles?.removed ? entry.roles.removed.has(key) : entry.removalsApplied.has(key)
}

// A removal is named to others by its author and its place in that author's log, and no more.
function namedStanding(held) {
  return (held?.standing ?? []).map(({ by, seq }) => ({ by, seq }))
}

// Who removed `key`, and every removal of theirs that stands: what a refused peer is told, and what
// a readmission has to lift. `records` names the profiles in which the peer finds it. Null and none
// when the fold has not said.
export function removalOf(spaceId, key) {
  const roles = views.get(spaceId)?.roles
  const held = roles?.removals?.get(key)
  return { by: held?.by ?? null, removals: namedStanding(held), records: recordsToLend(held?.standing ?? [], roles?.seniority) }
}

// When this device first applied the removal of `key`, or null.
export function removalAppliedAt(spaceId, key) {
  return views.get(spaceId)?.removalsApplied.get(key) ?? null
}

// The removals of `key` that a readmission lifted, ours of a moment ago included.
export function liftedRemovalsOf(spaceId, key) {
  const entry = views.get(spaceId)
  return entry?.lifted.get(key) ?? entry?.roles?.lifted?.get(key) ?? []
}

// This device's own readmission, applied to the live entry in the same step as the durable write:
// the peer is let in by the grant that follows, before the fold has confirmed it.
export function applyLocalReadmission(spaceId, key, lifts) {
  const entry = views.get(spaceId)
  if (!entry) return
  entry.lifted.set(key, lifts)
  if (entry.roles?.removed) entry.roles = withLocalLifts(entry, entry.roles)
  if (entry.removalsApplied.delete(key)) {
    clearAppliedRemoval(spaceId, key).catch((err) => log.warn('applied-removal stamp not cleared:', spaceId, key.slice(0, 12), err.message))
  }
  entry.view?.recompute()
}

// A fold that was already running when this device lifted a removal still reports it. Such a result
// must not remove the peer again, so the removals we lifted are held out of it until a fold shows
// the readmission, or shows a removal we did not lift.
function withLocalLifts(entry, roles) {
  if (!entry.lifted.size) return roles
  const removed = new Set(roles.removed)
  for (const [key, lifts] of entry.lifted) {
    const standing = roles.removals?.get(key)?.standing
    if (standing && allLifted(standing, lifts)) removed.delete(key)
    else if (standing || roles.lifted?.has(key)) entry.lifted.delete(key)
  }
  return { ...roles, removed }
}

// True iff this device's own person is an owner of the space by the last fold.
function selfIsOwner(entry) {
  return !!entry.roles?.owners?.has(getLocalPublicKeyHex())
}

async function openMemberViewsForKnownSpaces() {
  for (const space of await listSpaces()) {
    try { await openMemberView(space.spaceId) } catch (err) { log.warn('open view failed:', space.spaceId, err.message) }
  }
}

/** @internal */
export async function closeAllMemberViews() {
  await Promise.allSettled([...views.keys()].map((spaceId) => closeMemberView(spaceId)))
  captureRefs.clear()
  captures.clear()
}

// True iff `key` is in the current derived member set for the space (the last fold result).
// Production reads the space.members projection instead; the fold tests probe the set directly.
/** @internal */
export function isMember(spaceId, key) {
  return views.get(spaceId)?.members.has(key) || false
}

// A role can change hands with the roster unmoved, so the roles are compared on their own.
function noteRoles(spaceId, entry, roles) {
  const keys = (set) => [...(set || [])].sort().join(',')
  const sig = keys(roles.owners) + '|' + keys(roles.removed) + '|' + keys(roles.enforcing) + '|' + (roles.seniority || []).join(',')
    + '|' + [...(roles.roleBy || [])].map(([k, by]) => k + ':' + by).sort().join(',')
    + '|' + [...(roles.steppedDown || [])].map(([k, seq]) => k + ':' + seq).sort().join(',')
  entry.roles = roles
  if (sig === entry.rolesSig) return
  // The first fold counts as a change: a screen that asked before it got no roles at all.
  entry.rolesSig = sig
  deps.emitRolesUpdated(spaceId)
}

// Told from a settled fold only: one that could not read every record names too few owners, and
// would tell a role taken that still stands. The owners last seen are kept across a restart, so a
// change made while the app was closed is told when it starts.
function noteRoleChanges(spaceId, entry, roles) {
  const owners = roles.owners || EMPTY
  const steppedDown = roles.steppedDown || new Map()
  const now = seenRolesOf(owners, steppedDown)
  if (sameRoles(entry.seenOwners, now)) return
  const changes = roleChangesFor({ before: entry.seenOwners, owners, roleBy: roles.roleBy || new Map(), steppedDown, members: entry.members, selfKey: getLocalPublicKeyHex() })
  entry.seenOwners = now
  persistSeenOwners(spaceId, now).catch((err) => log.warn('owners last seen not kept:', spaceId, err.message))
  for (const change of changes) deps.roleChanged(spaceId, change)
}

// The owners, removals and seniority the last fold settled, for whoever asks what an owner may do.
// Null until a view has folded once. `members` is the fold's own set, this device included.
/** @param {string} spaceId @returns {import('./membership/owner-actions.js').Standing & { removed: Set<string>, removals: Map<string, { by: string, standing: { by: string, seq: number | null, cut?: { length: number, fork: number | null } | null }[] }>, enforcing: Set<string>, joinings: Map<string, string | null>, outOfRole: Map<string, import('./membership/roles.js').OutOfRole> } | null} */
export function roleStanding(spaceId) {
  const entry = views.get(spaceId)
  const roles = entry?.roles
  if (!roles?.owners) return null
  return {
    owners: roles.owners,
    members: entry.members,
    seniority: roles.seniority || [],
    roleBy: roles.roleBy || new Map(),
    steppedDown: roles.steppedDown || new Map(),
    creatorKey: entry.creatorKey,
    removed: roles.removed || new Set(),
    removals: roles.removals || new Map(),
    enforcing: roles.enforcing || new Set(),
    joinings: roles.joinings || new Map(),
    outOfRole: roles.outOfRole || new Map(),
  }
}

// True iff the fold currently holds an approved/<S>/<key> receipt from some member. The
// receipt is durable and replicated even while the joiner's own member/<S> has not
// converged — exactly the state of a joiner approved while OFFLINE (its grant frame was
// undeliverable): approved on record, not yet a member, still knocking.
export function isApprovedJoiner(spaceId, key) {
  return views.get(spaceId)?.approved?.has(key) || false
}

// An approval stays with the person from one joining to the next: a peer this device accepts on the
// strength of a vouch is one the fold must admit too. When every standing vouch for `key` names
// another joining than the one the peer announces, this device vouches for the announced one, so
// the gate and the fold agree. A peer nobody vouches for gets nothing here.
export async function keepVouchOnJoining(spaceId, key, joining) {
  if (typeof joining !== 'string' || profileWritesPaused()) return false
  const named = views.get(spaceId)?.vouchedJoinings?.get(key)
  if (!named || !named.size || named.has(null) || named.has(joining)) return false
  await markApproval(spaceId, key, joining)
  named.add(joining)
  log.info('vouch moved to the peer\'s current joining:', key.slice(0, 12) + '...', '→', spaceId)
  return true
}

// True iff the fold holds a denial for `key` that no fresher request supersedes — the
// LWW rule already resurfaces a genuinely newer knock as pending, which this excludes,
// so a re-sent deny can never swallow a real re-request.
export function isDeniedJoiner(spaceId, key) {
  const entry = views.get(spaceId)
  return !!entry?.denied?.has(key) && !entry.pending?.has(key)
}

// The peer's own deny/approve, applied to the live entry in the same step as the durable write.
// The fold confirms it later; until then a knock arriving inside the derive debounce would read
// the pre-write cache, answer 'review', and record a receipt that outranks the tombstone for good.
export function applyLocalDenial(spaceId, key, ts) {
  const entry = views.get(spaceId)
  if (!entry) return
  if (!entry.denied) entry.denied = new Map()
  entry.denied.set(key, ts)
  forgetPending(spaceId, entry, key)
}

export function applyLocalApproval(spaceId, key) {
  const entry = views.get(spaceId)
  if (!entry) return
  entry.ownApprovals.set(key, Date.now())
  entry.approved = new Set([...(entry.approved || EMPTY), key])
  forgetPending(spaceId, entry, key)
}

// Our own revoke, applied after the durable del. Fails closed: the key leaves the cached approved
// set at once, and the re-fold puts it back only if another member's vouch still stands.
export function applyLocalRevocation(spaceId, key) {
  const entry = views.get(spaceId)
  entry?.ownApprovals.delete(key)
  if (!entry?.approved?.has(key)) return
  entry.approved = new Set([...entry.approved].filter((k) => k !== key))
  entry.view?.recompute()
}

// A fold that started before one of our own approvals was written read our bee without it, so it
// does not take that approval back. The first fold that started after it has read it, and decides.
function withOwnApprovals(entry, approved, foldStartedAt) {
  const kept = []
  for (const [key, at] of entry.ownApprovals) {
    if (at >= foldStartedAt) kept.push(key)
    else entry.ownApprovals.delete(key)
  }
  return kept.length ? new Set([...(approved || EMPTY), ...kept]) : approved
}

function forgetPending(spaceId, entry, key) {
  if (!entry.pending?.delete(key)) return
  setDerivedRequests(spaceId, entry.pending)
}

// Reconcile the derived set into space.members. ADD what the fold holds and we do not; REMOVE a held
// member only on positive evidence of leaving (their bee was considered AND says not-a-member AND no
// live handshake contradicts it) — mere absence never removes anyone, so no flicker. Identity
// (displayName/avatar/loose-catalog key) is hydrated from the replicated profile bee as well as live
// swarm meta, so a member we have no live handshake with still shows their real name and photo.
async function reconcile(spaceId, members, considered, settled, removed = EMPTY) {
  // space.members is the OTHER members (the renderer shows self separately; every consumer
  // — isApprovedByPeers among them — skips self). The fold's
  // set includes self, so exclude self throughout.
  const self = getLocalPublicKeyHex()

  // Read identity from each member's replicated bee (the same bees the fold just walked). Bounded +
  // parallel; a not-yet-replicated bee resolves to null and we keep our placeholder until its
  // append re-folds us.
  const want = [...members].filter((k) => k !== self)
  const profiles = new Map()
  await Promise.all(want.map(async (key) => {
    const p = await deps.profileFor(spaceId, key)
    if (p) profiles.set(key, p)
  }))

  const changed = await mutateMembers(spaceId, (current) => {
    const next = []
    let dirty = false

    for (const m of current) {
      if (!members.has(m.publicKey)) {
        // The fold never considers an unverified invite seed; a settled fold that does not hold it
        // is the positive evidence that it is not a member.
        const determined = m.unverified ? settled : considered.has(m.publicKey)
        // A removed member is dropped whatever its connection says: an owner's statement is the evidence.
        const kept = !removed.has(m.publicKey) && (!determined || deps.isConnected(spaceId, m.publicKey))
        if (kept) { next.push(m); continue }                                                 // keep
        dirty = true; continue                                                                // left → drop
      }
      const { entry, changed: chg } = mergeMemberIdentity({
        publicKey: m.publicKey,
        meta: deps.metaFor(spaceId, m.publicKey),
        profile: profiles.get(m.publicKey),
        held: m,
      })
      // The fold holding the key is what verifies a seed: the merged entry is built without the flag.
      next.push(chg || m.unverified ? entry : m)
      if (chg || m.unverified) dirty = true
    }

    const present = new Set(next.map((m) => m.publicKey))
    for (const key of members) {
      if (key === self || present.has(key)) continue
      const { entry } = mergeMemberIdentity({
        publicKey: key,
        meta: deps.metaFor(spaceId, key),
        profile: profiles.get(key),
        held: null,
      })
      next.push(entry)
      dirty = true
    }

    return dirty ? next : null
  })

  if (changed) deps.emitMembersUpdated(spaceId)

  // Any member the fold vouches for that we have a live socket with but no admitted handshake for
  // this space → ask the swarm to (re)admit so presence + meta establish. Runs AFTER the write
  // above, so the swarm's gate sees them as known and admits (including the creator, approved by
  // nobody). Self-limiting: once admitted, isConnected is true so they stop being passed here.
  const unconnected = want.filter((k) => !deps.isConnected(spaceId, k))
  if (unconnected.length) deps.readmitConnected(spaceId, unconnected)
}

const EMPTY = new Set()

// The records show these joiners resolved (joined / approved / left / dismissed); drop any stale live
// cache entry so listJoinRequests (which merges live) can't resurface them. No-op if already absent.
// A converging member the fold holds keeps its entry: it is never listed, it holds the handshake the
// readmit replays, and admission clears it.
function clearResolvedRequests(spaceId, { members, approved, lefts, denied }) {
  for (const k of [...(members || EMPTY), ...(approved || EMPTY)]) {
    if (!getConvergingMember(spaceId, k)) clearJoinRequest(spaceId, k)
  }
  for (const k of [...(lefts ? lefts.keys() : []), ...(denied ? denied.keys() : [])]) clearJoinRequest(spaceId, k)
}

// Reconcile the derived PENDING-request set into the read model — the mirror of reconcile() for
// the member set. Pending is now a derived, replicated fact (foldPendingSet over members'
// receipts + dismissals), so a co-member sees the same "X wants to join" as the member that
// heard X, it survives restart, and it doesn't need X online. Writes the converged set into
// space.js (listJoinRequests / pendingCount read it) and emits the existing renderer events: a
// per-joiner member-join-request for each NEWLY-appeared request (drives the sticky toast — the
// renderer dedups by (spaceId, publicKey)), and one join-requests-updated whenever the set
// changed (refreshes banner + list pill + modal). Idempotent: no churn when nothing changed.
function reconcilePending(spaceId, entry, { requests, denied, members, approved, lefts }) {
  const pending = foldPendingSet({ requests, denied, members, approved, lefts })
  // A removed peer's request to come back is an owner's to answer, so only an owner is shown it,
  // and only one made since the removal: an older receipt is from the joining they were removed from.
  for (const [k, meta] of [...pending]) {
    if (!isRemoved(spaceId, k)) continue
    if (!selfIsOwner(entry) || !asksToComeBack(meta, entry.roles?.outJoinings?.get(k), entry.removalsApplied.get(k))) pending.delete(k)
  }

  // Retain the fold's approval receipts and denial tombstones on the live entry: the
  // join-request gate consults them (isApprovedJoiner / isDeniedJoiner) to converge a
  // joiner whose approve/deny happened while it was offline.
  entry.approved = approved || EMPTY
  entry.denied = denied || null

  // A tombstoned peer that surfaced as pending sent a fresh re-request (its receipt is newer than
  // our leave stamp) — lift the tombstone so the member-set fold and the handshake gate stop
  // suppressing it, and it goes through the normal fresh-approval flow.
  if (lefts && lefts.size) for (const k of pending.keys()) if (lefts.has(k)) dropTombstone(spaceId, k)

  clearResolvedRequests(spaceId, { members, approved, lefts, denied })

  const prev = entry.pending || new Map()
  entry.pending = pending
  setDerivedRequests(spaceId, pending)

  let changed = pending.size !== prev.size
  for (const [k, meta] of pending) {
    if (prev.has(k)) continue
    changed = true
    deps.emitJoinRequest(spaceId, { publicKey: k, displayName: meta.displayName, avatar: meta.avatar })
  }
  if (!changed) { for (const k of prev.keys()) if (!pending.has(k)) { changed = true; break } }
  if (changed) deps.emitJoinRequestsUpdated(spaceId)
}

export class MemberViews extends Subsystem {
  constructor(name, deps) {
    super(name, deps)
    this.require('overlayBackend', 'metaFor', 'isConnected', 'profileFor', 'readmitConnected', 'emitMembersUpdated')
  }

  async _open() {
    const { overlayBackend, ...registry } = this.deps
    configureMemberRegistry(registry)
    membershipRevokedHook = (spaceId, profileKey) => overlayBackend.revokeServesForSpace(spaceId, profileKey)
    await openMemberViewsForKnownSpaces()
  }

  async _close() {
    await closeAllMemberViews()
    membershipRevokedHook = null
    // A second boot in one process must not inherit the first boot's closures.
    deps = { ...DEFAULT_DEPS }
  }

  // One unit per open view, keyed by space. Only the worker log ever sees the id.
  supervise({ now = Date.now() } = {}) {
    if (this.closed || this.stopping) return []
    const rows = []
    for (const [spaceId, entry] of views) {
      if (!entry.view?.foldHealth) continue
      const verdict = entry.view.foldHealth({ now })
      rows.push({ key: spaceId, ok: verdict.ok, detail: verdict.detail, label: spaceId })
    }
    return rows
  }

  // Re-arms the fold and nothing else. Deliberately NOT closeMemberView + openMemberView: that
  // path drops the leave tombstones and the prior-membership belief, releases the roster captures,
  // and awaits a fold that is not settling. Re-seeding the tombstones reads only the DURABLE ones,
  // so a leave frame whose persist failed would be forgotten and the leaver would come back.
  async recover(spaceId) {
    if (this.stopping) return
    views.get(spaceId)?.view?.restartFold?.()
  }
}
