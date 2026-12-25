// The slow level-triggered re-drive: one global pass that re-sends identity frames whose implicit
// ack never arrived, re-folds rosters whose considered records haven't replicated, re-pokes listings
// that gave up on a peer catalog, re-drives downloads whose user-blocked fault has cleared while the
// owner stayed connected, and rescues transfers whose owner the swarm has quietly stopped dialing —
// the standing answer to "restart the app and it fixes itself".
//
// A converged, quiet swarm does no work in this module at all: each arm is gated on an observable
// deficit, and the escalation to a discovery refresh is throttled and budgeted per space on top.
import { getSpace } from '../spaces/space.js'
import { liveHandle } from '../core/timers.js'
import { createPassLiveness } from '../core/pass-liveness.js'
import { getConvergenceConfig, getConvergenceStallWindowMs } from '../core/runtime-config.js'
import { escalationDue, announceStatus } from './announce-ledger.js'
import { refreshContentDiscoveries, contentPlaneHasPeer, getContentPlaneStatus } from './content-swarm.js'
import { takeIncompleteListSpaces } from '../transfer/list-deficits.js'
import { rosterDeficits, recomputeMemberView, scheduleCapture, captureDeficits } from '../spaces/member-registry.js'
import { isSpaceLeaving } from './leave-protocol.js'
import { connectedPeers, socketToPeers, spaceTopics, spaceDiscoveries, socketMsgHandlers, announceLedger } from './swarm-registries.js'
import { sendSingleHandshake } from './identity-frames.js'
import { createLogger } from '../core/logger.js'

let log = createLogger('convergence-tick')
// The stalled-owner probe is filled from the Swarm subsystem's constructor deps, read at call
// time — a nullable slot with a setter would be a silent no-op when nobody sets it.
let getStalledOwners = () => null
// The unblocked-transfer re-drive, read the same way; the backend judges its own rows.
let getRedriveUnblocked = () => null
// Read at call time, not captured: the Swarm subsystem reassigns both handles.
let getSwarm = () => null
let getIpc = () => null

export function initConvergenceTick(deps) {
  if (deps.log) log = deps.log
  getStalledOwners = deps.getStalledOwners
  getRedriveUnblocked = deps.getRedriveUnblocked
  getSwarm = deps.getSwarm
  getIpc = deps.getIpc
}

// The owning subsystem's timer set, handed in when the tick starts. Same reason as the presence
// heartbeat: a periodic interval outlives every call that could clear it.
let timers = null
let convergenceTimer = null
let convergenceTicking = false          // re-entrancy guard: the tick is async, setInterval isn't
// The tick is one pass, process-wide, so its liveness needs one key.
const TICK = 'convergence'
const liveness = createPassLiveness()
// Bumped by a restart, so a tick abandoned by one cannot clear the flag of the tick that replaced
// it — which would let two run at once and double-send every re-announce.
let tickGen = 0
const deficitTicks = new Map()          // spaceId → consecutive ticks with a roster deficit
const lastRefreshAt = new Map()         // spaceId → last escalation (discovery.refresh) time
const escalationsSpent = new Map()      // spaceId → discovery.refreshes spent on the current deficit

// Re-send identity frames whose implicit ack never arrived. Settled means: for a member
// space, some identity on that socket is admitted to it (their reciprocal proved the round
// trip); for a pending space, the grant/deny flipped the status. A space that is leaving,
// left, or only held as a pending-leave replay topic (no record) has nothing to announce.
async function drainAnnounceLedger(beat) {
  if (socketMsgHandlers.size === 0) return
  // Resolve per-space status only for the spaces actually in the ledger — a converged client
  // with an empty ledger does no bee reads at all.
  const pending = announceLedger.spaceIds()
  if (pending.size === 0) return
  const cfg = getConvergenceConfig()
  const status = new Map()
  for (const spaceId of pending) {
    if (!spaceTopics.has(spaceId) || isSpaceLeaving(spaceId)) continue
    // announceStatus distinguishes "present but statusless" (owner-created / v1 → 'active',
    // a real member space) from "gone" (null → settled). Conflating them killed the owner's heal.
    status.set(spaceId, announceStatus(await getSpace(spaceId)))
    beat()
  }
  const isSettled = (socket, spaceId, kind) => {
    const st = status.get(spaceId)
    if (!st) return true
    if (kind === 'request') return st !== 'pending'
    for (const k of socketToPeers.get(socket) || []) {
      if (connectedPeers.get(k)?.spaces.has(spaceId)) return true
    }
    return false
  }
  const due = announceLedger.due({
    now: Date.now(),
    baseMs: cfg.announceBaseMs,
    capMs: cfg.announceCapMs,
    maxAttempts: cfg.announceMaxAttempts,
    isSettled,
  })
  for (const { socketId: socket, spaceId } of due) {
    const handler = socketMsgHandlers.get(socket)
    // A dead socket (disconnected during a prior await) leaves zombie ledger entries the pure
    // due() can't see socketMsgHandlers to prune — forget it here so its bucket evaporates.
    if (!handler) { announceLedger.forgetSocket(socket); continue }
    if (!spaceTopics.has(spaceId)) continue
    log.debug('re-announcing space', spaceId)
    await sendSingleHandshake(socket, handler, spaceId)
    beat()
  }
}

// The pass itself — see the header. Escalation: a persistent roster deficit becomes a throttled
// discovery refresh, because fresh connections mean fresh replication streams.
async function runConvergenceTick(pass) {
  // Every phase beats, including the two that await the network: a per-space bee read for each
  // pending announce, and a discovery refresh per space on both planes inside the rescue. A window
  // spanning a phase that reports nothing condemns a tick that is merely slow — and the recovery
  // for a "wedged" tick re-announces every unacked identity frame again.
  const beat = () => liveness.progress(TICK, pass)
  await drainAnnounceLedger(beat)
  beat()
  const cfg = getConvergenceConfig()
  const deficits = rosterDeficits()
  for (const spaceId of spaceTopics.keys()) {
    beat()
    if (!deficits.has(spaceId) || isSpaceLeaving(spaceId)) {
      // Deficit cleared: reset all per-space escalation state so a LATER deficit (a new member
      // not yet replicated) gets a fresh escalation budget.
      forgetSpaceConvergence(spaceId)
      continue
    }
    const ticks = (deficitTicks.get(spaceId) || 0) + 1
    deficitTicks.set(spaceId, ticks)
    recomputeMemberView(spaceId)
    const spent = escalationsSpent.get(spaceId) || 0
    const due = spent < cfg.convergenceMaxEscalations && escalationDue({
      ticks,
      escalateTicks: cfg.convergenceEscalateTicks,
      lastRefreshAt: lastRefreshAt.get(spaceId) || 0,
      minMs: cfg.convergenceRefreshMinMs,
      now: Date.now(),
    })
    if (due) {
      lastRefreshAt.set(spaceId, Date.now())
      escalationsSpent.set(spaceId, spent + 1)
      log.info('convergence refresh — roster deficit persisted', ticks, 'ticks for', spaceId)
      const discovery = spaceDiscoveries.get(spaceId)
      if (discovery) {
        try {
          discovery.refresh({ client: true, server: true }).catch((err) => log.debug('convergence refresh failed:', spaceId, err.message))
        } catch (err) {
          log.debug('convergence refresh failed:', spaceId, err.message)
        }
      }
    }
  }
  for (const spaceId of takeIncompleteListSpaces()) {
    if (spaceTopics.has(spaceId) && !isSpaceLeaving(spaceId)) getIpc()?.emit('event:files-updated', { spaceId })
  }
  beat()
  // Re-attempt incomplete peer-bee captures: a capture that raced a starved or
  // short-lived session heals here on a later one. Throttled per key inside the
  // scheduler; retired keys (complete or past the sweep cap) never come back.
  for (const key of await captureDeficits()) scheduleCapture(key)
  beat()
  let owners
  try { owners = await redriveUnblockedTransfers({ beat }) } catch (err) { log.debug('unblocked-transfer re-drive failed:', err.message) }
  beat()
  try { await rescueStalledTransfers({ beat, owners }) } catch (err) { log.debug('stalled-transfer rescue failed:', err.message) }
}

// The tick's cleanup only visits current spaceTopics, so a space we just left would dangle here
// (and mistime escalation on a same-space rejoin) — leaveSpaceTopic calls this on the way out.
export function forgetSpaceConvergence(spaceId) {
  deficitTicks.delete(spaceId)
  lastRefreshAt.delete(spaceId)
  escalationsSpent.delete(spaceId)
}

// A fault only the user could clear — a download folder that refused writes — is re-driven by the
// reconcile, and the reconcile runs on an owner reconnect or a catalog append. An owner that stayed
// connected produces neither, so this arm is the cadence that re-drives those rows; which rows, and
// whether their owner is present, is the backend's judgement. Resolves with the owners the same scan
// found the remaining rows waiting on, so the rescue behind it does not read every row again.
export async function redriveUnblockedTransfers({ beat = () => {} } = {}) {
  const redrive = getRedriveUnblocked()
  if (!getSwarm() || !redrive) return undefined
  return await redrive({ beat })
}

// Hyperswarm stops re-dialing a peer whose connections keep dying young (a close inside the
// prove-yourself window never resets the attempt counter; after the fourth the retry timer is gone
// and the next dial is a topic re-lookup ten minutes out). The roster-deficit escalation above
// cannot save a fully replicated two-peer space, so a download can sit dead while the swarm
// believes it is converged. A pending download whose owner we hold no socket for is exactly that,
// and a discovery refresh on BOTH planes is the lever (rediscovery resets attempts; the control
// plane carries the presence lease the resume gate reads). Eager at first, then backed off per
// fruitless attempt up to a quiet ceiling — an offline owner must not be re-announced forever —
// and reset by any attempt that finds every owner reachable. `owners` are the awaited ones when the
// caller already knows them; without it the rows are scanned.
const STALL_RESCUE_MIN_MS = 10_000
const STALL_RESCUE_MAX_MS = 300_000
let lastStallRescueAt = 0
let stallRescueBackoffMs = STALL_RESCUE_MIN_MS
let stallRescueInFlight = false

// The planes on which at least one of these owners holds no connection to us.
function planesWithout(owners) {
  const contentActive = getContentPlaneStatus().active
  let controlDown = false
  let contentDown = false
  for (const ownerKey of owners) {
    if (!connectedPeers.has(ownerKey)) controlDown = true
    if (contentActive && !contentPlaneHasPeer(ownerKey)) contentDown = true
  }
  return { controlDown, contentDown }
}

export async function rescueStalledTransfers({ beat = () => {}, owners = undefined } = {}) {
  const stalledOwners = getStalledOwners()
  if (!getSwarm() || !stalledOwners || stallRescueInFlight) return false

  stallRescueInFlight = true
  try {
    beat()
    const awaited = owners ?? await stalledOwners()
    // The scan cedes, so the swarm can have closed under it.
    if (!getSwarm()) return false
    const { controlDown, contentDown } = planesWithout(awaited)
    beat()
    if (!controlDown && !contentDown) {
      stallRescueBackoffMs = STALL_RESCUE_MIN_MS // everyone we are waiting on is reachable
      return false
    }
    if (Date.now() - lastStallRescueAt < stallRescueBackoffMs) return false

    lastStallRescueAt = Date.now()
    stallRescueBackoffMs = Math.min(stallRescueBackoffMs * 2, STALL_RESCUE_MAX_MS)
    log.info('stalled transfer — refreshing discovery:', controlDown ? 'control' : '', contentDown ? 'content' : '')
    if (controlDown) {
      for (const [spaceId, discovery] of spaceDiscoveries) {
        try { await discovery.refresh({ client: true, server: true }) } catch (err) { log.debug('stall refresh failed for', spaceId, err.message) }
        beat()
      }
    }
    if (contentDown) await refreshContentDiscoveries()
    return true
  } finally {
    stallRescueInFlight = false
  }
}

export function startConvergenceTick(owner = null) {
  // See startPresenceHeartbeat: a handle from a closed set reads as "already armed" and would
  // latch off stall rescue, roster-deficit escalation and every other arm of the re-drive.
  convergenceTimer = liveHandle(timers, convergenceTimer)
  if (convergenceTimer) return
  timers = owner ?? timers
  if (!timers || timers.closed) return
  const { convergenceTickMs } = getConvergenceConfig()
  if (!convergenceTickMs) return
  convergenceTimer = timers.setInterval(() => {
    // The tick is async and setInterval doesn't await it — skip a fire that lands while the
    // previous run is still in flight, so overlapping runs can't double-send or double-count.
    if (convergenceTicking) return
    convergenceTicking = true
    const mine = tickGen
    const pass = liveness.started(TICK)
    runConvergenceTick(pass)
      .catch((err) => log.debug('convergence tick failed:', err.message))
      .finally(() => {
        // Identity-guarded: a tick abandoned by a recovery must not clear the flag of the tick
        // that replaced it, which would let two run at once and double-send every re-announce.
        if (mine !== tickGen) return
        convergenceTicking = false
        liveness.ended(TICK, pass)
      })
  }, convergenceTickMs)
}

// The unit the supervisor watches: one pass, process-wide. A tick that never settles permanently
// kills re-announcing unacked identity frames, roster-deficit escalation, listing re-pokes,
// peer-bee capture retries, the unblocked-transfer re-drive and the stalled-transfer rescue — every
// arm of the re-drive that exists so state converges without a restart.
export function convergenceHealth({ now = Date.now() } = {}) {
  const { convergenceTickMs } = getConvergenceConfig()
  if (!convergenceTimer || !convergenceTickMs) return { ok: true, detail: null }
  return liveness.verdict(TICK, { now, windowMs: getConvergenceStallWindowMs() })
}

// Abandon the wedged pass and re-arm the cadence. The generation bump is what makes the abandoned
// pass inert; resetConvergenceTick drops the per-space escalation budgets with it, which is correct
// — a tick that stopped ran none of them.
export function restartConvergenceTick() {
  const owner = timers
  stopConvergenceTick()
  startConvergenceTick(owner)
}

// The tick's own machinery and nothing else. Deliberately narrower than resetConvergenceTick: a
// restart-in-place must not reset the refresh throttle or the per-space escalation budgets, or a
// wedged tick turns every recovery into a fresh licence to re-announce and re-refresh — a storm
// driven by the very mechanism meant to make things converge quietly.
function stopConvergenceTick() {
  // Bumped HERE rather than only in the restart: destroySwarm reaches this through the reset below,
  // and a tick still in flight across a destroy/init pair would otherwise pass the identity check
  // and clear the NEXT swarm's re-entrancy flag and heartbeat as if they were its own.
  tickGen += 1
  if (convergenceTimer) {
    timers?.clear(convergenceTimer)
    convergenceTimer = null
  }
  convergenceTicking = false
  // Dropped with the timer: a tick that was in flight must not leave its heartbeat behind for the
  // next one to be judged against.
  liveness.forget(TICK)
  // Cleared so the rescue arm cannot stay dead behind an abandoned tick that never returns to run
  // its own finally. Its throttle is deliberately NOT cleared here — that is what keeps a restart
  // from becoming a refresh storm.
  stallRescueInFlight = false
}

// What destroySwarm calls: stop the timer and drop every counter, so a restarted swarm escalates
// from a clean budget rather than inheriting the previous session's spent attempts.
export function resetConvergenceTick() {
  stopConvergenceTick()
  deficitTicks.clear()
  lastRefreshAt.clear()
  escalationsSpent.clear()
  lastStallRescueAt = 0
  stallRescueBackoffMs = STALL_RESCUE_MIN_MS
}
