import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { openProfileBee, readMembershipRecord, readPeerRequests, readPeerDenials, getLocalPublicKeyHex, CAP_MEMBERSHIP_MANIFEST, CAP_ROLES } from './profile.js'
import { foldMembership, standingApprovals } from './membership/fold.js'
import { mapLimit } from '../core/concurrency.js'
import { createDerivedView } from '../core/derived-view.js'
import { getDeriveDebounceMs } from '../core/runtime-config.js'
import { peerReadTimeoutMs } from '../core/with-timeout.js'
import { prefixRange } from '../core/bee-keys.js'
import { isPersonKey } from '../contract/principals.js'
import { createLogger } from '../core/logger.js'

const log = createLogger('membership')

// Transitive discovery + fold. Walks the approval graph FORWARD from the creator (the
// root of the OR-Set fold — see member-set.js) and self, reading each reachable peer's
// membership record, then folds them into the member set. Crucially it only opens the
// bees of *authorized* peers — a peer approved by nobody (a Sybil) is never fetched — so
// discovery is bounded by the real member tree, not by what strangers claim.
//
// `readRecord(key) => Promise<{ active, approvals } | null>` is injected so the discovery
// algorithm is unit-testable without a store; the live wiring (createMemberView) passes
// the bee-backed reader. A null record means "unknown / not replicated yet" — the peer
// (and anyone only it approved) stays out until its bee arrives, then a later fold heals.
// A removed member's record is read again as it stood at the removal's cut, and a demoted owner's
// statements as they stood at the demotion's. Reading at a cut can change what the fold settles for
// more junior members, so the two alternate until nothing moves. A cut once applied is only ever
// tightened within one walk, which is what makes the walk end at the same place on every replica;
// the round bound is a backstop.
const MAX_CUT_ROUNDS = 8

// Each read costs several round trips to a peer, so a live view reads this many of a round's records
// at once.
/** @internal */
export const ROSTER_READS_AT_ONCE = 16

const cutLength = (cut) => (cut ? cut.length : Infinity)

function tighterCuts(applied, cuts) {
  const pick = (scope) => (cutLength(cuts[scope]) < cutLength(applied?.[scope]) ? cuts[scope] : applied?.[scope])
  const next = { all: pick('all'), owner: pick('owner') }
  const moved = cutLength(next.all) !== cutLength(applied?.all) || cutLength(next.owner) !== cutLength(applied?.owner)
  return moved ? next : null
}

// `readsAtOnce` bounds the records of one round that are read together. The result, its order
// included, does not depend on it or on which read answers first.
/** @internal */
export async function deriveMemberSet({ creatorKey, selfKey, readRecord, readsAtOnce = 1 }) {
  const records = new Map()
  const fetched = new Set()
  const readAt = new Map()

  // A failed read fails the walk, but only once the reads beside it have settled: the caller releases
  // what they use as soon as the walk ends.
  const fetchAll = async (candidates) => {
    const keys = [...new Set(candidates)].filter((k) => k && !fetched.has(k))
    for (const k of keys) fetched.add(k)
    const failures = []
    const found = await mapLimit(keys, readsAtOnce, async (k) => {
      if (failures.length) return null
      try { return await readRecord(k, null) } catch (err) { failures.push(err); return null }
    })
    if (failures.length) throw failures[0]
    keys.forEach((k, i) => { if (found[i]) records.set(k, found[i]) })
    return keys.length > 0
  }

  // An unreadable record at a cut leaves the one read at the head in place: the fold already counts
  // nothing in it past the cut, so the result errs toward too little, and a later walk reads again.
  const rereadAtCuts = async (cuts) => {
    let moved = false
    for (const [k, found] of cuts) {
      const next = records.has(k) ? tighterCuts(readAt.get(k), found) : null
      if (!next) continue
      readAt.set(k, next)
      const rec = await readRecord(k, next)
      if (rec) records.set(k, rec)
      moved = true
    }
    return moved
  }

  await fetchAll([creatorKey])
  await fetchAll([selfKey])

  for (let cutRounds = 0; ;) {
    const { members, authorized, approved, vouchedJoinings, outJoinings, authors, owners, standIns, removed, removals, lifted, roleBy, steppedDown, outOfRole, cuts, lapsedGrants } = foldMembership(records, creatorKey)
    // Authorization is reachability from the root, so `authorized` already names every peer the
    // tree reaches — including the approvees of a departed member, whose bees must still be
    // opened or they could never heal. `authors` adds every owner, whose statements decide who is
    // removed whether or not anyone vouched for them.
    let grew = await fetchAll([...authorized, ...authors])
    if (!grew && cutRounds < MAX_CUT_ROUNDS && await rereadAtCuts(cuts)) {
      cutRounds++
      grew = true
    }
    if (!grew) {
      return {
        members, approved, vouchedJoinings, outJoinings, owners, standIns, removed, removals, lifted, roleBy, steppedDown, outOfRole, lapsedGrants, seniority: [...authors],
        ownerless: selfKey === creatorKey ? withoutCreator(records, creatorKey) : null,
        ...summarize(records, fetched, members),
      }
    }
  }
}

// The space as it stood while its creator was away: who owned it and whom they removed. Only the
// creator's own device asks, on coming back: the creator outranks every stand-in, so once back,
// nothing the stand-ins said counts unless the creator says it too.
function withoutCreator(records, creatorKey) {
  const own = records.get(creatorKey)
  if (!own?.active) return null
  const away = new Map(records).set(creatorKey, { ...own, active: false })
  const { owners, cuts, removed } = foldMembership(away, creatorKey)
  const removals = new Map()
  for (const key of removed) removals.set(key, cuts.get(key).all)
  return { owners, removals }
}

function summarize(records, fetched, members) {
  const memberTs = new Map()
  // Positive-evidence leave signal: a record we actually READ that says not-a-member (the
  // peer's own replicated departure). Never a null/unreplicated peer — so the observer can
  // safely revoke on it.
  const inactive = new Set()
  // The stamp each departure carries, 0 when it carries none: what tells a departure already
  // acted on from a new one.
  const departedTs = new Map()
  for (const [k, rec] of records) {
    if (rec && rec.active === false) {
      inactive.add(k)
      departedTs.set(k, rec.memberTs || 0)
    }
  }
  // The roster deficit: considered but no readable record yet (a replication gap, never
  // positive evidence — disjoint from inactive by construction). The convergence tick
  // keys its re-fold + escalation on this.
  const unread = new Set()
  for (const k of fetched) {
    if (!records.has(k)) unread.add(k)
  }
  // memberTs stays keyed on the LIVE set: its consumers compare a member's own monotonic
  // clock against a leave stamp, which is meaningless for a peer not asserting membership.
  for (const m of members) {
    const ts = records.get(m)?.memberTs
    if (ts != null) memberTs.set(m, ts)
  }
  // The members whose build applies removals and roles: what an owner counts before removing.
  const enforcing = new Set()
  for (const m of members) if (records.get(m)?.enforces) enforcing.add(m)
  // The joining each member is in: what an owner grant names.
  const joinings = new Map()
  for (const m of members) joinings.set(m, records.get(m)?.joining ?? null)
  return { considered: fetched, memberTs, inactive, unread, departedTs, enforcing, joinings }
}

// Whether the member set rooted at `creatorKey` holds `key`, from one bounded pass over the
// replicated records: for a peer with no live view yet (a pending joiner vetting its granter). An
// unreadable root holds nobody, so the answer fails closed. `readRecord` replaces the plain read
// for a caller that has to route each record's core first. Read one at a time: the records may come
// from a peer nobody has admitted, who could name keys without end and set the pace of the walk.
/**
 * @param {{ spaceId: string, creatorKey: string, key: string, readRecord?: (key: string, cuts: object | null) => Promise<object | null> }} args
 * @returns {Promise<boolean>}
 */
export async function foldHoldsMember({ spaceId, creatorKey, key, readRecord = (k, cuts) => readMembershipRecord(k, spaceId, { cuts }) }) {
  const { members } = await deriveMemberSet({
    creatorKey,
    selfKey: getLocalPublicKeyHex(),
    readRecord,
  })
  return members.has(key)
}

// The shortest chain of standing vouches from the creator to an active `key`, or null past
// `maxLength` keys. The fold only ever adds reachability as records arrive, so the records on this
// chain alone already place `key` in the member set: a reader handed just these cores reaches the
// same verdict as a full walk.
/**
 * @param {{ creatorKey: string, key: string, maxLength: number, readRecord: (key: string) => Promise<object | null> }} args
 * @returns {Promise<string[] | null>}
 */
export async function approvalPath({ creatorKey, key, maxLength, readRecord }) {
  const parent = new Map([[creatorKey, null]])
  const depth = new Map([[creatorKey, 1]])
  const queue = [creatorKey]
  while (queue.length && !parent.has(key)) {
    const k = queue.shift()
    if (depth.get(k) >= maxLength) continue
    for (const j of standingApprovals(await readRecord(k))) {
      if (parent.has(j)) continue
      parent.set(j, k)
      depth.set(j, depth.get(k) + 1)
      queue.push(j)
    }
  }
  if (!parent.has(key) || !(await readRecord(key))?.active) return null
  const path = []
  for (let k = key; k !== null; k = parent.get(k)) path.unshift(k)
  return path
}

// Order-independent digest of a derived view's membership-relevant output (member +
// approved key-sets, and the request/denied maps keyed by joiner + write-ts). The watcher
// fires on EVERY append to a roster bee, including ones that don't change membership
// (avatar/displayName/drive writes share the same bee); an identical signature means the
// fold produced the same view, so the downstream reconcile + IPC emit can be skipped.
export function viewSignature({ members, approved, requests, denied, memberTs, inactive, unread, departedTs, owners, removed, removals, lifted, enforcing, vouchedJoinings, outJoinings, roleBy, steppedDown, outOfRole, seniority, standIns }) {
  const keys = (set) => [...(set || [])].sort().join(',')
  const stamped = (map) => [...(map || [])].map(([k, v]) => k + ':' + (typeof v === 'number' ? v : (v?.ts ?? 0) + (v?.joining ? '/' + v.joining : ''))).sort().join(',')
  // memberTs is folded in so a rejoin (a strictly-later member/<S> ts, without any member-set change)
  // still re-emits and lets the durable leave-tombstone self-clear via tombstoneActive. inactive is
  // folded in so a leave that changes no other set (a re-observed leave) still reaches the observer,
  // and departedTs so a newer departure of a peer already read as departed does too.
  // unread is folded in so a deficit that heals without changing any other set still re-emits —
  // otherwise the registry's stored deficit goes stale and the tick escalates a healed space.
  // owners and removed are folded in because a role can change hands with the member set unmoved,
  // and the joinings vouched for because a vouch can move to a new joining of the same peer. Who
  // removed whom is folded in because a removal can pass to another owner's with the set unmoved,
  // and who applies removals because a member updating changes nothing else. Whose word on a role
  // stands, the order of seniority and who stepped down decide what an owner may do next, and the
  // stretches a member held no role in are what the next word about them carries.
  const said = [...(roleBy || [])].map(([k, by]) => k + ':' + by).sort().join(',') + '|' + (seniority || []).join(',')
    + '|' + [...(steppedDown || [])].map(([k, seq]) => k + ':' + seq).sort().join(',')
    + '|' + [...(outOfRole || [])].map(([k, out]) => k + ':' + out.gaps.map((gap) => gap.cut.length + '-' + gap.resume.length).join('+') + '@' + (out.cut?.length ?? '')).sort().join(',')
  const removers = [...(removals || [])].map(([k, r]) => k + ':' + r.standing.map((s) => s.by + '@' + s.seq).sort().join('+')).sort().join(',')
    + '|' + [...(lifted || [])].map(([k, lifts]) => k + ':' + lifts.map((s) => s.by + '@' + s.seq).sort().join('+')).sort().join(',')
  const named = (map) => [...(map || [])].map(([k, set]) => k + ':' + [...set].map(String).sort().join('+')).sort().join(',')
  const joinings = named(vouchedJoinings) + '|' + named(outJoinings)
  const canon = keys(members) + '|' + keys(approved) + '|' + stamped(requests) + '|' + stamped(denied) + '|' + stamped(memberTs) + '|' + keys(inactive) + '|' + keys(unread) + '|' + stamped(departedTs) + '|' + keys(owners) + '|' + keys(removed) + '|' + joinings + '|' + removers + '|' + keys(enforcing) + '|' + !!standIns + '|' + said
  return b4a.toString(crypto.hash(b4a.from(canon)), 'hex')
}

// Twenty per-peer read budgets. Each roster read is bounded on its own, so a fold that has not
// completed ONE of them in that span is not slow, it is stalled.
const FOLD_STALL_FACTOR = 20

// Live member-set view for a space: re-derives whenever any roster peer's bee changes —
// locally OR via replication — and reports the current member set via onMembers. Built on
// createDerivedView (bursts coalesced, folds serialized). Seeds from creator + self; the
// fold discovers the rest transitively and the view watches every bee it reads, so a newly
// approved member's record re-derives the set on its own once it replicates — no gossip.
// Call trackKey(key) to fold in a roster key learned out-of-band.
export function createMemberView({ spaceId, creatorKey, selfKey, onMembers, onError, onFollow }) {
  const self = selfKey ?? getLocalPublicKeyHex()
  // One bee per roster key, kept so close() can release them. A derived view stores the WATCHER,
  // not the bee, and corestore tracks a session per open until it is closed — an unclosed one is
  // still replicating to every socket long after the view is gone.
  const bees = new Map()
  const beeFor = (key) => {
    let bee = bees.get(key)
    if (!bee) bees.set(key, bee = openProfileBee(b4a.from(key, 'hex')))
    return bee
  }
  // Every read is individually bounded, but only so many run at once, so a large space whose members
  // are all unreachable spends many read budgets before it settles. The heartbeat is what separates
  // that legitimately slow fold from one that has stopped advancing.
  const readRecord = async (key, cuts) => {
    try { return await readMembershipRecord(key, spaceId, { cuts }) } finally { view.noteProgress() }
  }

  // Active follow: an open live download per roster bee so a co-member's approval AND the joiner's
  // own membership record reach us even when that peer never sends us a frame directly (it reached
  // another member, or is offline). end:-1 is a live range, so it pulls existing blocks, follows
  // future appends, and stays open until fulfilled — giving eventual, transitive convergence (pulled
  // via any connected member). Without it, watch() never fires because nothing downloads the blocks.
  const follows = new Map()
  // The fold's read set as watch ranges — one per read deriveMemberSet issues. Watching the WHOLE
  // bee instead would wake a full roster re-fold (one network-bounded read per member) on
  // every profile write a peer makes. This range set IS the membership convergence guarantee: a key
  // family the fold reads but this set omits yields a view that is correct at fold time and then
  // silently never re-folds. The prefix bounds come from the same prefixRange() profile.js's read
  // streams use, so the two can never drift. member/<spaceId> is an exact key, not a prefix:
  // member/<other> is another space's membership. caps/membership-manifest is exact and almost
  // never fires, but a peer publishing its manifest after we first folded it must re-fold us.
  const foldRanges = [
    { gte: CAP_MEMBERSHIP_MANIFEST, lte: CAP_MEMBERSHIP_MANIFEST },
    { gte: 'member/' + spaceId, lte: 'member/' + spaceId },
    prefixRange('approved/' + spaceId + '/'),
    prefixRange('owner/' + spaceId + '/'),
    prefixRange('removed/' + spaceId + '/'),
    prefixRange('readmitted/' + spaceId + '/'),
    { gte: CAP_ROLES, lte: CAP_ROLES },
    prefixRange('request/' + spaceId + '/'),
    prefixRange('denied/' + spaceId + '/'),
  ]
  let closed = false
  const follow = (key, bee) => {
    if (closed || key === self || follows.has(key)) return
    follows.set(key, null)
    bee.ready().then(() => {
      if (closed) return   // view closed before ready resolved — don't orphan a live download
      follows.set(key, bee.core.download({ start: 0, end: -1 }))
      // The range download alone is not durable: a wedged replication session serves
      // announces but starves ranges. onFollow lets the registry back it with an
      // explicit-get capture while the peer is reachable, and names the member to whoever else
      // reads this profile as it arrives.
      if (onFollow) { try { onFollow(key) } catch {} }
    }).catch(() => {})
  }

  // A roster key that is not a person key, or whose bee will not open, is left untracked instead of
  // failing the fold: one bad record must not freeze every co-member's roster. Said once per key,
  // since every fold offers it again.
  const skipped = new Set()
  const watchKey = (key) => {
    let bee = null
    let reason = 'not a person key'
    try { if (isPersonKey(key)) bee = beeFor(key) } catch (err) { reason = err.message }
    if (bee) {
      view.track(key, bee)
      follow(key, bee)
    } else if (!skipped.has(key)) {
      skipped.add(key)
      log.warn('roster key skipped:', key.slice(0, 12), reason)
    }
  }

  // Skip the reconcile/IPC emit when a fold reproduces the last view byte-for-byte (an
  // append that didn't touch membership). The fold itself still runs and re-reads, so a
  // real change is never missed; only redundant downstream work is dropped.
  let lastSig = null
  const emit = (result) => {
    const sig = viewSignature(result)
    if (sig === lastSig) return
    lastSig = sig
    onMembers(result)
  }

  const view = createDerivedView({
    fold: async () => {
      const foldStartedAt = Date.now()
      const result = await deriveMemberSet({ creatorKey, selfKey: self, readRecord, readsAtOnce: ROSTER_READS_AT_ONCE })
      // Watch + actively follow every bee we touched so a later change to it (an approval, a leave, a
      // request receipt) re-folds — pulled to us even with no direct connection to its author.
      for (const key of result.considered) {
        if (!view.tracking(key)) watchKey(key)
      }
      // Pending requests + dismissals authored by CURRENT members (only their bees replicate to
      // us; a pending joiner's own bee is never opened). Union across members, max-ts wins.
      const requests = new Map()
      const denied = new Map()
      await Promise.all([...result.members].map(async (m) => {
        for (const r of await readPeerRequests(m, spaceId)) {
          const prev = requests.get(r.joiner)
          if (!prev || r.ts > prev.ts) requests.set(r.joiner, { displayName: r.displayName, avatar: r.avatar, ts: r.ts, joining: r.joining ?? null })
        }
        for (const d of await readPeerDenials(m, spaceId)) {
          const prev = denied.get(d.joiner)
          if (prev == null || d.ts > prev) denied.set(d.joiner, d.ts)
        }
      }))
      return { ...result, requests, denied, foldStartedAt }
    },
    onChange: emit,   // receives { members, considered, approved, requests, denied, foldStartedAt }
    onError,
    ranges: foldRanges,
    debounceMs: getDeriveDebounceMs(),
  })

  // Fold in a key learned out-of-band that discovery wouldn't reach on its own.
  const trackKey = (key) => {
    if (!key || view.tracking(key)) return
    watchKey(key)
    view.recompute()
  }

  const close = async () => {
    closed = true
    for (const dl of follows.values()) { try { dl?.destroy?.(null) } catch {} }
    follows.clear()
    // After the view: its close awaits the fold, which is what is still reading these bees.
    await view.close()
    for (const bee of bees.values()) { try { await bee.close() } catch {} }
    bees.clear()
  }

  if (creatorKey) trackKey(creatorKey)
  if (self && self !== creatorKey) trackKey(self)
  view.recompute()   // initial derive

  return {
    recompute: view.recompute,
    trackKey,
    close,
    foldHealth: ({ now = Date.now() } = {}) => view.health({ now, windowMs: peerReadTimeoutMs() * FOLD_STALL_FACTOR }),
    // Abandon the fold in flight and start a fresh one. Everything else about the view — the bees,
    // the follows, the watchers — is left alone: the fold is what stalled, not the subscriptions.
    restartFold: () => { view.abandon(); view.recompute() },
  }
}
