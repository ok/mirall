import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { freshPeer, rebootPeer } from '../helpers/store.js'
import { waitFor } from '../helpers/bare-poll.js'
import { startManagedConsole } from '../helpers/managed-console.js'
import { signer, organization, sealBundle } from '../helpers/managed-seal.js'
import { registerManaged } from '../../src/worker/ipc/managed.js'
import { registerNetwork } from '../../src/worker/ipc/network.js'
import { registerAudit } from '../../src/worker/ipc/audit.js'
import { registerSettings } from '../../src/worker/ipc/settings.js'
import { getRuntimeConfig, setRuntimeConfig, getRelayConfig } from '../../src/shared/core/runtime-config.js'
import { flushAudit, getAuditConfig, getStoredAuditConfig } from '../../src/shared/audit/audit-log.js'
import { purgeAudit } from '../../src/shared/audit/audit-reclaim.js'
import { getManagedOverlay } from '../../src/shared/core/managed-overlay.js'
import { setAsideLockedData } from '../../src/shared/core/identity-set-aside.js'
import { queryAudit } from '../../src/shared/audit/audit-query.js'
import { socketOf } from '../helpers/relayed-socket.js'
import { trackConnection, resetRelayedConnections } from '../../src/shared/network/relayed-connections.js'
import { socketMsgHandlers } from '../../src/shared/network/swarm-registries.js'

const SIGNER = signer()
const ACME = { name: 'Acme Test GmbH', supportEmail: 'it@acme.example' }
const LOCKS = { 'network.relayMode': 'always', 'audit.enabled': true, 'audit.retentionDays': 90 }

function wire(peer) {
  const { ipc } = peer.fake
  registerManaged(ipc, { service: peer.root.managed })
  registerNetwork(ipc, { applyRelayConfig: peer.root.applyRelayConfig })
  registerAudit(ipc)
  registerSettings(ipc, { mounts: peer.root.mounts, publishRevealRoots: () => {} })
  setRuntimeConfig({ ...getRuntimeConfig(), managedTestSigningKey: SIGNER.publicHex, managedAllowHttpLoopback: true, managedPreviewTimeoutMs: 1500, managedHttpsPollMs: 1000 })
}

async function setup(t) {
  const peer = await freshPeer(t)
  wire(peer)
  const api = await startManagedConsole(t)
  const org = organization({ apiUrl: api.apiUrl })
  const serve = (settings, { issuedAt, organization: o = ACME, consoleUrl } = {}) => api.set({
    bundles: [{ profileId: 'p1', bytes: sealBundle({ signer: SIGNER, driveKey: org.driveKey, recipients: [org.bundlePublicKey], organization: o, apiUrl: api.apiUrl, consoleUrl, settings, issuedAt }) }],
  })
  // Key files live inside the store and the managed store beside it: either place counts.
  const exists = (name) => [peer.storage, path.dirname(peer.storage)].some((dir) => fs.existsSync(path.join(dir, name)))
  return { ...peer, api, org, serve, exists }
}

test('an install without a license holds nothing and answers null', async (t) => {
  const p = await setup(t)
  t.is(await p.fake.call('managed:get', {}), null)
  t.alike(p.root.managed.health().detail, { state: 'unmanaged', lastFailure: null, lastRefusal: null })
  t.is(p.root.managed.timers.size, 0, 'no timer armed')
  t.absent(p.exists('managed-store'))
  t.alike(getAuditConfig(), getStoredAuditConfig(), 'the effective audit config is the stored one')
  t.is(p.api.requests.length, 0, 'nothing sent')
})

test('a preview writes nothing: an invalid code, and a drive with nothing for this key', async (t) => {
  const p = await setup(t)
  t.alike(await p.fake.call('managed:preview', { code: 'not-a-code' }), { kind: 'invalid' })
  p.api.set({ bundles: [] })
  t.alike(await p.fake.call('managed:preview', { code: p.org.code }), { kind: 'no-configuration' })
  p.api.set({ status: 404 })
  t.alike(await p.fake.call('managed:preview', { code: p.org.code }), { kind: 'no-configuration' })
  t.absent(p.exists('managed.enc'))
  t.absent(p.exists('managed-store'))
  t.is(p.root.managed.timers.size, 0)
  t.is(await p.fake.call('managed:get', {}), null)
})

test('a preview of an unreachable organization says so', async (t) => {
  const p = await setup(t)
  await p.api.close()
  t.alike(await p.fake.call('managed:preview', { code: p.org.code }), { kind: 'unreachable' })
})

test('a bundle signed by an unpinned key is not offered', async (t) => {
  const p = await setup(t)
  p.api.set({ bundles: [{ profileId: 'p1', bytes: sealBundle({ signer: signer(), driveKey: p.org.driveKey, recipients: [p.org.bundlePublicKey], organization: ACME, apiUrl: p.api.apiUrl, settings: LOCKS }) }] })
  t.alike(await p.fake.call('managed:preview', { code: p.org.code }), { kind: 'invalid' })
})

test('connect applies the locked values on top of the person\'s own, which stay as stored', async (t) => {
  const p = await setup(t)
  await p.fake.call('audit:configure', { enabled: false, retentionDays: 30 })
  p.serve(LOCKS)
  const preview = await p.fake.call('managed:preview', { code: p.org.code })
  t.is(preview.kind, 'ready')
  t.is(preview.organization.name, ACME.name)
  t.is(preview.organization.supportEmail, ACME.supportEmail)
  t.is(preview.alreadyConnected, false)
  const view = await p.fake.call('managed:accept', { code: p.org.code })
  t.is(view.organization.name, ACME.name)
  t.alike([...view.locked].sort(), Object.keys(LOCKS).sort())
  t.alike(view.values, { relayMode: 'always', retentionDays: 90 }, 'the locked values the Organization page names')
  t.ok(p.exists('managed.enc'))
  t.is(getRelayConfig().mode, 'always', 'the live relay mode is the organization\'s')
  t.is((await p.fake.call('settings:get', {})).network.relayMode, 'always', 'and so is the view')
  t.alike({ enabled: getAuditConfig().enabled, retentionDays: getAuditConfig().retentionDays }, { enabled: true, retentionDays: 90 })
  t.alike({ enabled: getStoredAuditConfig().enabled, retentionDays: getStoredAuditConfig().retentionDays }, { enabled: false, retentionDays: 30 }, 'the person\'s config is untouched')
  const reconciles = p.fake.emitted('event:reconcile').map((e) => e.payload.scope.kind)
  t.ok(reconciles.includes('managed'))
  t.ok(p.fake.emitted('event:audit-updated').length > 0)
  t.is((await p.fake.call('managed:preview', { code: p.org.code })).alreadyConnected, true)
})

test('the view carries the Console address a configuration names, and null when it names none', async (t) => {
  const p = await setup(t)
  const now = Math.floor(Date.now() / 1000)
  p.serve(LOCKS, { issuedAt: now })
  t.is((await p.fake.call('managed:accept', { code: p.org.code })).consoleUrl, null, 'none named')
  p.serve(LOCKS, { issuedAt: now + 1, consoleUrl: 'https://console.acme.example/mirall/' })
  await waitFor(async () => (await p.fake.call('managed:get', {})).consoleUrl !== null, 8000, { label: 'the re-signed configuration' })
  const view = await p.fake.call('managed:get', {})
  t.is(view.consoleUrl, 'https://console.acme.example/mirall/', 'a re-signed configuration brings it to a connected install')
  t.alike([...view.locked].sort(), Object.keys(LOCKS).sort(), 'and nothing else changes')
})

test('a Console address that breaks the rule is dropped and the configuration still applies', async (t) => {
  const p = await setup(t)
  for (const consoleUrl of ['http://console.acme.example', 'https://admin:secret@console.acme.example', 'https://console.acme.example/?next=x', 'https://Console.Acme.example', 'javascript:alert(1)']) {
    p.serve(LOCKS, { consoleUrl })
    const preview = await p.fake.call('managed:preview', { code: p.org.code })
    t.is(preview.kind, 'ready', consoleUrl)
  }
  const view = await p.fake.call('managed:accept', { code: p.org.code })
  t.is(view.consoleUrl, null)
  t.alike(view.values, { relayMode: 'always', retentionDays: 90 })
})

test('a locked setter refuses a change and accepts the effective value', async (t) => {
  const p = await setup(t)
  p.serve(LOCKS)
  await p.fake.call('managed:accept', { code: p.org.code })
  await t.exception(p.fake.call('network:set-relay', { mode: 'off' }), /set by your organization/)
  const echoed = await p.fake.call('network:set-relay', { mode: 'always', lastTest: { at: 1, ok: true } })
  t.is(echoed.ok, true, 'the Test path re-sends the effective mode and passes')
  await t.exception(p.fake.call('audit:configure', { enabled: false }), /set by your organization/)
  await t.exception(p.fake.call('audit:configure', { retentionDays: 365 }), /set by your organization/)
  const allowed = await p.fake.call('audit:configure', { enabled: true, maxEntries: 300_000 })
  t.is(allowed.maxEntries, 300_000, 'a key outside the catalog stays the person\'s, raised')
  t.is(JSON.parse(fs.readFileSync(path.join(path.dirname(p.storage), 'settings.json'), 'utf8')).network.relayMode, 'off', 'the organization\'s mode is never written as the person\'s')
})

test('the organization\'s relay is open, labelled with its name, and its Test result stays in memory', async (t) => {
  const p = await setup(t)
  const relayKey = 'yryyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyo'
  p.serve({ ...LOCKS, 'network.relayKey': relayKey })
  await p.fake.call('managed:accept', { code: p.org.code })
  const relay = (await p.fake.call('settings:get', {})).network.relay
  t.is(relay.publicKey, relayKey)
  t.is(relay.kind, 'open')
  t.is(relay.label, ACME.name)
  await p.fake.call('network:set-relay', { lastTest: { at: 5, ok: true } })
  t.alike((await p.fake.call('settings:get', {})).network.relay.lastTest, { at: 5, ok: true })
  t.is(JSON.parse(fs.readFileSync(path.join(path.dirname(p.storage), 'settings.json'), 'utf8')).network.relay, null, 'nothing stored as the person\'s slot')
})

test('a newer bundle over HTTPS updates the overlay; an older one is refused', async (t) => {
  const p = await setup(t)
  const now = Math.floor(Date.now() / 1000)
  p.serve(LOCKS, { issuedAt: now })
  await p.fake.call('managed:accept', { code: p.org.code })
  p.serve({ ...LOCKS, 'audit.retentionDays': 365 }, { issuedAt: now + 10 })
  await waitFor(() => getAuditConfig().retentionDays === 365, 8000, { label: 'the newer retention' })
  await waitFor(async () => (await queryAudit({ kinds: ['managed.changed'], limit: 1 })).entries.length === 1, 5000, { label: 'a managed.changed row' })
  p.serve({ ...LOCKS, 'audit.retentionDays': 30 }, { issuedAt: now + 5 })
  const before = p.api.requests.length
  await waitFor(() => p.api.requests.length > before + 1, 8000, { label: 'two more polls' })
  t.is(getAuditConfig().retentionDays, 365, 'a bundle older than the last applied is never applied')
})

test('leave returns the install to its own settings and removes everything', async (t) => {
  const p = await setup(t)
  await p.fake.call('audit:configure', { enabled: false })
  p.serve(LOCKS)
  await p.fake.call('managed:accept', { code: p.org.code })
  const left = await p.fake.call('managed:leave', {})
  t.alike(left, { left: ACME.name })
  t.is(getManagedOverlay(), null)
  t.is(getRelayConfig().mode, 'off')
  t.is(getAuditConfig().enabled, false)
  t.absent(p.exists('managed.enc'))
  t.absent(p.exists('managed-store'))
  t.is(await p.fake.call('managed:get', {}), null)
  t.alike(p.root.managed.health().detail.state, 'unmanaged')
  t.is(p.root.managed.timers.size, 0, 'no poll left armed')
})

test('a restart applies the stored configuration at boot, offline', async (t) => {
  const p = await setup(t)
  p.serve(LOCKS)
  await p.fake.call('managed:accept', { code: p.org.code })
  await p.api.close()
  const again = await rebootPeer(t, p)
  wire(again)
  t.is(getRelayConfig().mode, 'always', 'the overlay is applied before any request')
  t.is(getAuditConfig().retentionDays, 90)
  t.is((await again.fake.call('managed:get', {})).organization.name, ACME.name)
})

test('purging the Activity Log keeps the person\'s own config, never the organization\'s', async (t) => {
  const p = await setup(t)
  await p.fake.call('audit:configure', { enabled: false, retentionDays: 30 })
  p.serve({ 'audit.retentionDays': 90 })
  await p.fake.call('managed:accept', { code: p.org.code })
  await p.fake.call('audit:purge', {})
  t.alike({ enabled: getStoredAuditConfig().enabled, retentionDays: getStoredAuditConfig().retentionDays }, { enabled: false, retentionDays: 30 })
})

test('a second organization replaces the first', async (t) => {
  const p = await setup(t)
  p.serve(LOCKS)
  await p.fake.call('managed:accept', { code: p.org.code })
  const other = organization({ apiUrl: p.api.apiUrl })
  p.api.set({ bundles: [{ profileId: 'p2', bytes: sealBundle({ signer: SIGNER, driveKey: other.driveKey, recipients: [other.bundlePublicKey], organization: { name: 'Beta AG' }, apiUrl: p.api.apiUrl, settings: { 'network.relayMode': 'auto' } }) }] })
  const preview = await p.fake.call('managed:preview', { code: other.code })
  t.is(preview.replaces, ACME.name)
  const view = await p.fake.call('managed:accept', { code: other.code })
  t.is(view.organization.name, 'Beta AG')
  t.is(getRelayConfig().mode, 'auto')
  t.is(getAuditConfig().enabled, getStoredAuditConfig().enabled, 'the first organization\'s locks are gone')
})

test('setting the identity aside moves the organization with it, and the next boot is unmanaged', async (t) => {
  const p = await setup(t)
  p.serve(LOCKS)
  await p.fake.call('managed:accept', { code: p.org.code })
  await p.root.close()
  const folder = setAsideLockedData(p.storage)
  t.ok(fs.existsSync(path.join(folder, 'managed.enc')), 'managed.enc moved with the identity files')
  t.absent(p.exists('managed.enc'))
})

test('REGRESSION (FIX-2: replace leaves no trace): replacing an organization records that the first was left', async (t) => {
  const p = await setup(t)
  await p.fake.call('audit:configure', { enabled: true })
  p.serve(LOCKS)
  await p.fake.call('managed:accept', { code: p.org.code })
  const other = organization({ apiUrl: p.api.apiUrl })
  p.api.set({ bundles: [{ profileId: 'p2', bytes: sealBundle({ signer: SIGNER, driveKey: other.driveKey, recipients: [other.bundlePublicKey], organization: { name: 'Beta AG' }, apiUrl: p.api.apiUrl, settings: { 'network.relayMode': 'auto' } }) }] })
  await p.fake.call('managed:accept', { code: other.code })
  const kinds = async () => (await queryAudit({ kinds: ['managed.joined', 'managed.left'], limit: 10 })).entries.map((e) => e.kind).sort()
  await waitFor(async () => (await kinds()).length >= 3, 5000, { label: 'three rows' }).catch(() => {})
  t.alike(await kinds(), ['managed.joined', 'managed.joined', 'managed.left'])
})

test('REGRESSION (FIX-3: rollback floor): accepting the same drive again never applies an older configuration', async (t) => {
  const p = await setup(t)
  const now = Math.floor(Date.now() / 1000)
  p.serve({ ...LOCKS, 'audit.retentionDays': 365 }, { issuedAt: now + 10 })
  await p.fake.call('managed:accept', { code: p.org.code })
  p.serve(LOCKS, { issuedAt: now })
  await p.fake.call('managed:accept', { code: p.org.code })
  t.is(getAuditConfig().retentionDays, 365, 'the newer configuration stays applied')
})

test('REGRESSION (FIX-4: purge under a recording lock): the Activity Log cannot be deleted while the organization keeps recording on', async (t) => {
  const p = await setup(t)
  await p.fake.call('audit:configure', { enabled: true })
  p.serve(LOCKS)
  await p.fake.call('managed:accept', { code: p.org.code })
  await waitFor(async () => (await p.fake.call('audit:stats', {})).count > 0, 5000, { label: 'a recorded row' })
  await flushAudit()
  const before = (await p.fake.call('audit:stats', {})).count
  await t.exception(p.fake.call('audit:purge', {}), /set by your organization/)
  await t.exception(purgeAudit(), /set by your organization/, 'the data layer refuses it too, at the moment of the wipe')
  await flushAudit()
  t.is((await p.fake.call('audit:stats', {})).count, before, 'every row is kept')
  await p.fake.call('managed:leave', {})
  t.ok((await p.fake.call('audit:purge', {})).purged > 0, 'leaving the organization allows it again')
})

// REGRESSION (FIX-PURGE-FORWARDED: with only forwarding locked on, the log could be deleted; its rows
// were then numbered from 0 again and the organization dropped them as ones it already held)
test('the Activity Log cannot be deleted while the organization has its activity sent to it', async (t) => {
  const p = await setup(t)
  await p.fake.call('audit:configure', { enabled: true })
  p.serve({ 'audit.forwardingEnabled': true })
  await p.fake.call('managed:accept', { code: p.org.code })
  const locked = (await p.fake.call('managed:get', {})).locked
  t.ok(locked.includes('audit.forwardingEnabled') && !locked.includes('audit.enabled'), 'precondition: forwarding alone is locked')
  await waitFor(async () => (await p.fake.call('audit:stats', {})).count > 0, 5000, { label: 'a recorded row' })
  await flushAudit()
  const before = (await p.fake.call('audit:stats', {})).count
  t.ok((await p.fake.call('audit:get-config', {})).deleteLocked, 'the view says the log cannot be deleted')
  await t.exception(p.fake.call('audit:purge', {}), /set by your organization/)
  await t.exception(purgeAudit(), /set by your organization/, 'the data layer refuses it too')
  await flushAudit()
  t.is((await p.fake.call('audit:stats', {})).count, before, 'every row is kept')
  await p.fake.call('managed:leave', {})
  t.ok((await p.fake.call('audit:purge', {})).purged > 0, 'leaving the organization allows it again')
})

test('an organization cannot lock recording off, so the Activity Log stays the person\'s to delete', async (t) => {
  const p = await setup(t)
  await p.fake.call('audit:configure', { enabled: true })
  p.serve({ 'audit.enabled': false })
  await p.fake.call('managed:accept', { code: p.org.code })
  t.absent((await p.fake.call('managed:get', {})).locked.includes('audit.enabled'), 'the value is refused, not locked')
  await waitFor(async () => (await p.fake.call('audit:stats', {})).count > 0, 5000, { label: 'a recorded row' })
  t.ok((await p.fake.call('audit:purge', {})).purged > 0)
})

test('REGRESSION (FIX-6: row cap under a recording lock): the cap cannot be lowered while the organization keeps recording on', async (t) => {
  const p = await setup(t)
  p.serve(LOCKS)
  await p.fake.call('managed:accept', { code: p.org.code })
  const { maxEntries, deleteLocked } = await p.fake.call('audit:get-config', {})
  t.ok(deleteLocked, 'the view says the log cannot be deleted')
  await t.exception(p.fake.call('audit:configure', { maxEntries: 1 }), /set by your organization/)
  t.is(getAuditConfig().maxEntries, maxEntries, 'the cap is unchanged')
  t.is((await p.fake.call('audit:configure', { maxEntries: maxEntries + 1 })).maxEntries, maxEntries + 1, 'a higher cap keeps more and is allowed')
})

test('REGRESSION (FIX-7: leave during a refresh): a refresh still answering when Leave starts writes nothing back', async (t) => {
  const p = await setup(t)
  const now = Math.floor(Date.now() / 1000)
  p.serve(LOCKS, { issuedAt: now })
  await p.fake.call('managed:accept', { code: p.org.code })
  p.serve({ ...LOCKS, 'audit.retentionDays': 365 }, { issuedAt: now + 10 })
  p.api.delay(1500)
  const refresh = p.root.managed.refreshHttps()
  await waitFor(() => p.api.requests.length > 0 && p.api.inFlight() > 0, 3000, { label: 'the refresh in flight' })
  await p.fake.call('managed:leave', {})
  await refresh
  await p.root.managed.queue
  t.absent(p.exists('managed.enc'), 'the install stays left')
  t.is(getManagedOverlay(), null)
})

test('REGRESSION (FIX-8: another license on the same drive): its own configuration applies, not the previous license\'s', async (t) => {
  const p = await setup(t)
  const now = Math.floor(Date.now() / 1000)
  p.serve({ ...LOCKS, 'audit.retentionDays': 365 }, { issuedAt: now + 10 })
  await p.fake.call('managed:accept', { code: p.org.code })
  const second = organization({ apiUrl: p.api.apiUrl, driveKey: p.org.driveKey })
  p.api.set({ bundles: [{ profileId: 'p2', bytes: sealBundle({ signer: SIGNER, driveKey: second.driveKey, recipients: [second.bundlePublicKey], organization: ACME, apiUrl: p.api.apiUrl, settings: LOCKS, issuedAt: now }) }] })
  await p.fake.call('managed:accept', { code: second.code })
  t.is(getAuditConfig().retentionDays, 90, 'the second license\'s profile is applied')
})

test('REGRESSION (FIX-9: same link twice): accepting the organization already connected changes nothing', async (t) => {
  const p = await setup(t)
  await p.fake.call('audit:configure', { enabled: true })
  p.serve(LOCKS)
  await p.fake.call('managed:accept', { code: p.org.code })
  await p.fake.call('managed:accept', { code: p.org.code })
  await flushAudit()
  t.is((await queryAudit({ kinds: ['managed.joined'], limit: 10 })).entries.length, 1, 'one connection, recorded once')
})

test('REGRESSION (FIX-10: silent refusal): a bundle that verifies nowhere is said in health', async (t) => {
  const p = await setup(t)
  p.serve(LOCKS)
  await p.fake.call('managed:accept', { code: p.org.code })
  p.api.set({ bundles: [{ profileId: 'p1', bytes: sealBundle({ signer: signer(), driveKey: p.org.driveKey, recipients: [p.org.bundlePublicKey], organization: ACME, apiUrl: p.api.apiUrl, settings: LOCKS, issuedAt: Math.floor(Date.now() / 1000) + 10 }) }] })
  await p.root.managed.refreshHttps()
  t.is(p.root.managed.health().detail.lastRefusal, 'unknown_signing_key')
})

test('REGRESSION (FIX-MANAGED-2: poll re-armed across a Connect): a poll still answering when another organization connects never writes the first one back', async (t) => {
  const p = await setup(t)
  const now = Math.floor(Date.now() / 1000)
  const other = organization({ apiUrl: p.api.apiUrl })
  const BETA = { name: 'Beta Test AG' }
  const bundleOf = (target, o, settings, issuedAt) => ({ profileId: o.name, bytes: sealBundle({ signer: SIGNER, driveKey: target.driveKey, recipients: [target.bundlePublicKey], organization: o, apiUrl: p.api.apiUrl, settings, issuedAt }) })
  p.api.set({ bundles: [bundleOf(p.org, ACME, LOCKS, now), bundleOf(other, BETA, LOCKS, now)] })
  await p.fake.call('managed:accept', { code: p.org.code })
  t.is((await p.fake.call('managed:preview', { code: other.code })).kind, 'ready')
  // The first organization publishes a newer configuration, its poll answers slowly, and the
  // Connect stays between stopping its sources and starting the next one's while `left` answers.
  p.api.set({ bundles: [bundleOf(p.org, ACME, { ...LOCKS, 'audit.retentionDays': 365 }, now + 10), bundleOf(other, BETA, LOCKS, now)] })
  p.api.delay(300)
  p.api.answer((entry) => ({ status: 200, body: {}, delayMs: entry.body.state === 'left' ? 3000 : 0 }))
  await waitFor(() => p.api.inFlight() > 0, 3000, { label: 'a poll in flight' })
  t.is((await p.fake.call('managed:accept', { code: other.code })).organization.name, BETA.name)
  await p.root.managed.queue
  await p.api.close()
  const again = await rebootPeer(t, p)
  wire(again)
  t.is((await again.fake.call('managed:get', {})).organization.name, BETA.name, 'the stored organization is the one connected')
})

// A direct control connection, registered the way a real one is, which unregisters itself on close.
function openDirectConnection(t) {
  const socket = socketOf()
  trackConnection(socket, { plane: 'control', memberOf: () => null })
  socketMsgHandlers.set(socket, {})
  socket.once('close', () => socketMsgHandlers.delete(socket))
  t.teardown(() => { socketMsgHandlers.clear(); resetRelayedConnections() })
}

test('the organization\'s relay mode reaches the live connections; a change that leaves it as it was reconnects nothing', async (t) => {
  const p = await setup(t)
  const now = Math.floor(Date.now() / 1000)
  p.serve({ ...LOCKS, 'network.relayMode': 'auto' }, { issuedAt: now })
  await p.fake.call('managed:accept', { code: p.org.code })
  openDirectConnection(t)
  p.serve({ ...LOCKS, 'network.relayMode': 'auto', 'audit.retentionDays': 365 }, { issuedAt: now + 10 })
  await p.root.managed.refreshHttps()
  t.is(getAuditConfig().retentionDays, 365, 'the update is applied')
  t.is(socketMsgHandlers.size, 1, 'and the connection is kept')
  p.serve({ ...LOCKS, 'network.relayMode': 'always' }, { issuedAt: now + 20 })
  await p.root.managed.refreshHttps()
  t.is(getRelayConfig().mode, 'always')
  await waitFor(() => socketMsgHandlers.size === 0, 5000, { label: 'the direct connection dropped' })
  t.pass('a direct connection the new mode forbids is reconnected')
})

// The test arms each poll itself and records the delay the module asked for, so a sequence of
// backoffs that would take an hour runs at once.
function stepPolls(t, managed) {
  const delays = []
  const arm = managed.scheduleHttps.bind(managed)
  managed.scheduleHttps = (ms) => { delays.push(ms) }
  const random = Math.random
  t.teardown(() => { Math.random = random })
  return {
    delays,
    async next({ draw = 0.5 } = {}) {
      const seen = delays.length
      Math.random = () => draw
      arm(0)
      await waitFor(() => delays.length > seen, 5000, { label: 'the next poll armed' })
      Math.random = random
      return delays.at(-1)
    },
  }
}

test('the poll backs off while the Console fails, resets once it answers, and its jitter stays within 10%', async (t) => {
  const p = await setup(t)
  const POLL = 600_000
  setRuntimeConfig({ ...getRuntimeConfig(), managedHttpsPollMs: POLL })
  const polls = stepPolls(t, p.root.managed)
  p.serve(LOCKS)
  await p.fake.call('managed:accept', { code: p.org.code })
  t.alike(polls.delays, [POLL], 'a new connection polls next after the interval')
  t.is(await polls.next(), POLL, 'an answer waits the interval')
  p.api.set({ status: 500 })
  for (const ms of [60_000, 120_000, 240_000, 480_000, POLL, POLL]) t.is(await polls.next(), ms, `a failure waits ${ms} ms, doubling up to the interval`)
  p.serve(LOCKS)
  t.is(await polls.next(), POLL, 'an answer resets the backoff')
  p.api.set({ status: 500 })
  t.is(await polls.next(), 60_000, 'so the next failure starts over')
  t.is(await polls.next({ draw: 0 }), 108_000, 'the earliest a poll is moved is 10% sooner')
  t.is(await polls.next({ draw: 1 - Number.EPSILON }), 264_000, 'and the latest 10% later')
})

test('REGRESSION (FIX-AUDIT-1: shorter retention under a recording lock): the organization\'s record is not pruned earlier by a shorter retention', async (t) => {
  const p = await setup(t)
  await p.fake.call('audit:configure', { enabled: true, retentionDays: 365 })
  p.serve({ 'audit.enabled': true })
  await p.fake.call('managed:accept', { code: p.org.code })
  await t.exception(p.fake.call('audit:configure', { retentionDays: 30 }), /set by your organization/)
  t.is(getAuditConfig().retentionDays, 365, 'the shorter retention was not stored')
  t.is((await p.fake.call('audit:configure', { retentionDays: 365 })).retentionDays, 365, 'the same retention is accepted')
  t.is((await p.fake.call('audit:configure', { retentionDays: 1000 })).retentionDays, 1000, 'a longer one is accepted')
  await p.fake.call('managed:leave', {})
  t.is((await p.fake.call('audit:configure', { retentionDays: 30 })).retentionDays, 30, 'leaving the organization allows it again')
})
