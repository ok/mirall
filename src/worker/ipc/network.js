// @ts-check
// The network status and relay surface. applyRelayConfig is injected because it belongs to the
// boot root: setting a relay mode has to re-apply it to the live swarm, not just persist it.

/** @import { WorkerIpc } from '../../shared/core/ipc.js' */
/** @import { WorkerRoot } from '../boot.js' */
/** @import { RequestArgs } from '../../shared/contract/request-args.js' */
import { setRelayConfig, getRelayConfig, getUpgradeKey } from '../../shared/core/runtime-config.js'
import { assertUnlocked, isLocked, setOrgRelayTest } from '../../shared/core/managed-overlay.js'
import { getSwarmStatus } from '../../shared/network/network-status.js'
import { followRelayConfig } from '../../shared/network/relay-follow.js'
import { reconnectAll } from '../../shared/network/space-topics.js'
import { probeCanary } from '../../shared/network/canary-probe.js'
import { setBrowserOnlineHint } from '../../shared/network/connectivity.js'
import { checkLivenessNow } from '../../shared/network/link-liveness.js'
import { isRelayIdentityPinned, relayRestartOwed, testRelayReachable } from '../../shared/network/relay-install.js'
import { transfersMoving } from '../../shared/transfer/transfer-activity.js'
import { record } from '../../shared/audit/audit-log.js'
import { relayConfigRow } from '../../shared/audit/relay-config-change.js'
import { getSettings, updateSettings } from '../../shared/core/settings-store.js'
import { normalizeRelayMode, sanitizeRelay, sanitizeLastTest } from '../../shared/network/relay-slot.js'
import { Scope } from '../../shared/contract/scope.js'
import { settingsView } from './settings.js'
import b4a from 'b4a'
import { parseRelayInput } from '../../shared/network/relay-ticket.js'
import { storeRelaySeed, clearRelaySeed } from '../../shared/network/relay-seed-vault.js'
import { AppError } from '../../shared/core/errors.js'
import { CODES } from '../../shared/contract/errors.js'

/**
 * @param {Pick<RequestArgs<'network:set-relay'>, 'mode' | 'relay'>} next
 * @param {ReturnType<typeof getRelayConfig>} current
 * @param {string} channel
 */
function assertRelayUnlocked({ mode, relay }, current, channel) {
  assertUnlocked('network.relayMode', mode === undefined ? undefined : normalizeRelayMode(mode), current.mode, channel)
  assertUnlocked('network.relayKey', relay, current.relay, channel)
}

// What a save stores as the person's own. A value the organization locks may be re-sent but never
// changed, and is not stored as theirs; the organization's relay keeps its probe verdict in memory.
/**
 * @param {Pick<RequestArgs<'network:set-relay'>, 'mode' | 'relay' | 'lastTest'>} msg
 * @param {ReturnType<typeof getRelayConfig>} before
 */
function ownRelay(msg, before) {
  assertRelayUnlocked(msg, before, 'network:set-relay')
  const stored = getSettings().network
  const mode = msg.mode === undefined || isLocked('network.relayMode') ? stored.relayMode : normalizeRelayMode(msg.mode)
  const orgRelay = isLocked('network.relayKey')
  let relay = msg.relay === undefined || orgRelay ? stored.relay : sanitizeRelay(msg.relay)
  // A slot that does not decode is refused, never stored as "no relay": the stored slot and the
  // vaulted seed stay as they were.
  if (msg.relay && !orgRelay && relay === null) throw new AppError(CODES.INVALID_ARGUMENT, 'network:set-relay: not a relay key')
  if (orgRelay && msg.lastTest !== undefined) setOrgRelayTest(sanitizeLastTest(msg.lastTest))
  else if (relay && msg.lastTest !== undefined) relay = { ...relay, lastTest: sanitizeLastTest(msg.lastTest) }
  return { mode, relay }
}

/** @param {WorkerIpc} ipc @param {{ applyRelayConfig: WorkerRoot['applyRelayConfig'], storagePath: string, identityKEK: () => string | null | undefined }} deps */
export function registerNetwork(ipc, { applyRelayConfig, storagePath, identityKEK }) {
  ipc.handle('network:status:get', async () => getSwarmStatus())
  ipc.handle('network:reconnect', async () => await reconnectAll())

  // Applying the mode is not the same as applying it to the connections that already exist, and the
  // difference is invisible from here: the setting is live either way. When nothing is moving the
  // reconnect is cheap and the user gets what they asked for at once; while a transfer is in flight
  // it is theirs to trigger, so the verdict goes back for the renderer to explain. A slot write that
  // changes the identity marks it pending, and deferApply keeps it marked while one is waiting on a
  // restart — no reconnect can apply that, and the worker holds the relay back until it has
  // (installableRelay). Only that restart or a removal clears it: a renderer reloaded in the
  // meantime has forgotten, but this node still presents the old identity.
  //
  // The slot is persisted here, after sanitizing, and before it is applied: the Activity Log row
  // diffed below records a saved change and never a refused one. An omitted mode or relay keeps the
  // stored one, a null relay clears it, and lastTest patches the stored slot with a probe verdict.
  // Only a pinned identity coming or going needs the DHT node rebuilt, which the renderer does by
  // restarting the worker once the seed vault and this slot agree. A removal never does: the member
  // identity is presented to its relay alone, so with no relay to dial it is idle until the next
  // start, and any restart an earlier change was waiting on is moot. An open relay added to a node
  // still presenting a member identity asks for the restart, as a private-to-open replace does, and
  // is not installed until it (installableRelay).
  /** @param {Pick<RequestArgs<'network:set-relay'>, 'mode' | 'relay' | 'lastTest' | 'deferApply'>} msg */
  async function changeRelay(msg) {
    const before = getRelayConfig()
    const { mode, relay } = ownRelay({ mode: msg.mode, relay: msg.relay, lastTest: msg.lastTest }, before)
    await updateSettings((s) => { s.network.relayMode = mode; s.network.relay = relay; return s })
    const removal = msg.relay === null && relay === null
    // Only a slot write can pin or unpin an identity; a mode change or a probe verdict never does.
    const identityChanged = msg.relay !== undefined && !removal &&
      (before.relay?.kind === 'private' || relay?.kind === 'private' || isRelayIdentityPinned())
    const identityPending = !removal && (before.identityPending || msg.deferApply === true || identityChanged)
    setRelayConfig(mode, relay, { identityPending })
    const applied = applyRelayConfig()
    const after = getRelayConfig()
    const change = relayConfigRow(before, after)
    if (change) record(change.kind, change.row)
    ipc.emit('event:reconcile', { scope: Scope.settings() })
    const verdict = { ok: /** @type {const} */ (true), ...applied, identityChanged, network: settingsView().network }
    return { ...verdict, ...await followRelayConfig() }
  }

  ipc.handle('network:set-relay', async (msg) => {
    if (msg.mode === undefined && msg.relay === undefined && msg.lastTest === undefined) {
      throw new AppError(CODES.INVALID_ARGUMENT, 'network:set-relay: nothing to change')
    }
    return await changeRelay({ mode: msg.mode, relay: msg.relay, lastTest: msg.lastTest, deferApply: msg.deferApply })
  })

  ipc.handle('network:check-relay-ticket', async (msg) => {
    const parsed = parseRelayInput(msg.input)
    return parsed.ok ? { ok: true, kind: parsed.kind, publicKey: parsed.publicKey } : { ok: false, code: parsed.code }
  })

  // The seed first, so a slot that names a seed can always find it, then the slot. An organization's
  // locks, the mode's too, are checked before either: a refused change leaves the stored seed as it was.
  ipc.handle('network:set-relay-ticket', async (msg) => {
    const mode = msg.mode ?? undefined
    const deferApply = msg.deferApply ?? undefined
    if (msg.input == null) {
      assertRelayUnlocked({ mode, relay: null }, getRelayConfig(), 'network:set-relay-ticket')
      clearRelaySeed(storagePath)
      return await changeRelay({ mode, relay: null, deferApply })
    }
    const parsed = parseRelayInput(msg.input)
    if (!parsed.ok) return { ok: /** @type {const} */ (false), code: parsed.code }
    const relay = { publicKey: parsed.publicKey, kind: parsed.kind, label: msg.label ?? '' }
    assertRelayUnlocked({ mode, relay }, getRelayConfig(), 'network:set-relay-ticket')
    if (parsed.kind === 'private') await storeRelaySeed(storagePath, b4a.toString(parsed.seed, 'hex'), identityKEK())
    else clearRelaySeed(storagePath)
    return await changeRelay({ mode, relay, deferApply })
  })

  // A change of relay that needs a new identity and that the person did not make here, such as an
  // organization's lock arriving or leaving. The client restarts the worker once nothing is moving,
  // since a restart drops every connection.
  ipc.handle('network:relay-restart:get', async () => {
    const owed = relayRestartOwed()
    return { owed, transfersMoving: owed && await transfersMoving() }
  })

  ipc.handle('network:test-relay', async (msg) => await testRelayReachable(msg?.publicKey))

  ipc.handle('network:probe-canary', async (msg) =>
    await probeCanary(getUpgradeKey(), { force: !!msg?.force }))

  // The renderer owns navigator.onLine; the worker cannot see it. Without this a pulled
  // cable would be classified as a NAT problem.
  ipc.handle('network:online-hint', async (msg) => {
    setBrowserOnlineHint(msg?.online !== false)
    return { ok: true }
  })

  ipc.handle('network:check-liveness', async () => await checkLivenessNow())
}
