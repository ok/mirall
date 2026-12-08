import test from 'brittle'
import Ajv2020 from 'ajv/dist/2020.js'
import schema from '../fixtures/managed/upward-v1.schema.json' with { type: 'json' }
import { freshPeer, rebootPeer } from '../helpers/store.js'
import { waitFor } from '../helpers/bare-poll.js'
import { scaled } from '../helpers/bare-timing.js'
import { startManagedConsole } from '../helpers/managed-console.js'
import { signer, organization, sealBundle } from '../helpers/managed-seal.js'
import { registerManaged } from '../../src/worker/ipc/managed.js'
import { getRuntimeConfig, setRuntimeConfig } from '../../src/shared/core/runtime-config.js'
import { flushAudit, newestSeq, record } from '../../src/shared/audit/audit-log.js'
import { pruneAudit } from '../../src/shared/audit/audit-reclaim.js'
import { readForwardPosition, readRecordsFrom } from '../../src/shared/audit/audit-forward-state.js'
import { peerActor, targetRef } from '../../src/shared/audit/audit-record.js'

const SIGNER = signer()
const ACME = { name: 'Acme Test GmbH' }
const LOCKS = { 'network.relayMode': 'always', 'audit.enabled': true }
const FORWARDING = { ...LOCKS, 'audit.forwardingEnabled': true }
const OK = { status: 200, body: { stored: 1, duplicates: 0, skipped: 0 } }
const DAY_MS = 24 * 60 * 60_000

const ajv = new Ajv2020({ allErrors: true, strict: false })
ajv.addSchema(schema, 'upward')
const validBody = ajv.getSchema('upward#/$defs/audit-ingest')

const NAMES = {
  peerKey: 'a1'.repeat(32),
  peerName: 'Pat Example',
  spaceId: 'b2'.repeat(32),
  spaceName: 'Quarterly Board Pack',
  shareId: 'c3'.repeat(32),
  shareName: 'Contracts Folder',
  path: '/Users/pat/Secret Plans/budget.xlsx',
}

const quiet = (ms) => new Promise((resolve) => setTimeout(resolve, scaled(ms)))

function wire(peer) {
  registerManaged(peer.fake.ipc, { service: peer.root.managed })
  setRuntimeConfig({ ...getRuntimeConfig(), managedTestSigningKey: SIGNER.publicHex, managedAllowHttpLoopback: true, managedPreviewTimeoutMs: 1500, managedHttpsPollMs: 60_000, managedReportDelayMs: 0, managedForwardDelayMs: 0 })
}

async function setup(t) {
  const peer = await freshPeer(t)
  wire(peer)
  const api = await startManagedConsole(t)
  const org = organization({ apiUrl: api.apiUrl })
  let issuedAt = Math.floor(Date.now() / 1000)
  const serve = (settings) => api.set({
    bundles: [{ profileId: 'p1', bytes: sealBundle({ signer: SIGNER, driveKey: org.driveKey, recipients: [org.bundlePublicKey], organization: ACME, apiUrl: api.apiUrl, settings, issuedAt: issuedAt++ }) }],
  })
  const p = { ...peer, api, org, serve, report: () => OK, ingest: () => OK }
  // Each answer is kept on its request, so a test can tell an accepted report from a refused one.
  api.answer((entry) => {
    const res = entry.call === 'audit-ingest' ? p.ingest(entry) : p.report(entry)
    entry.status = res.status
    return res
  })
  p.ingests = () => api.upward.filter((u) => u.call === 'audit-ingest')
  p.sentSeqs = () => p.ingests().flatMap((u) => u.body.events.map((e) => e.seq))
  p.apply = async (settings) => {
    serve(settings)
    await p.root.managed.refreshHttps()
  }
  return p
}

function recordNamed() {
  record('file.shared', {
    actor: peerActor(NAMES.peerKey, NAMES.peerName),
    space: { id: NAMES.spaceId, name: NAMES.spaceName },
    target: targetRef('share', NAMES.shareId, NAMES.shareName),
    subject: { path: NAMES.path, name: 'budget.xlsx' },
  })
}

async function rows() {
  await flushAudit()
  return readRecordsFrom(0, 10_000)
}

const lastOfKind = async (kind) => (await rows()).filter((r) => r.kind === kind).at(-1)

function assertClean(t, p) {
  for (const sent of p.ingests()) {
    t.ok(sent.signed, 'signed with the instance key')
    t.ok(validBody(sent.body), JSON.stringify(validBody.errors))
    const text = JSON.stringify(sent.body)
    for (const [name, value] of Object.entries(NAMES)) t.absent(text.includes(value), `${name} never sent`)
    t.absent(text.includes(ACME.name), 'the organization\'s name never sent')
  }
}

async function acceptForwarding(t, p) {
  p.serve(FORWARDING)
  await p.fake.call('managed:accept', { code: p.org.code })
  await waitFor(() => p.ingests().length >= 1, 5000, { label: 'the first batch' })
}

test('forwarding starts at the row that records the lock: nothing recorded before it is sent', async (t) => {
  const p = await setup(t)
  p.serve(LOCKS)
  await p.fake.call('managed:accept', { code: p.org.code })
  await waitFor(() => p.api.upward.length >= 1, 5000, { label: 'the enrollment' })
  recordNamed()
  recordNamed()
  const before = await rows()
  await p.apply(FORWARDING)
  await waitFor(() => p.ingests().length >= 1, 5000, { label: 'the first batch' })
  const lock = await lastOfKind('managed.changed')
  const [first] = p.ingests()[0].body.events
  t.is(first.seq, lock.seq, 'the lock\'s own row is the first event')
  t.is(first.kind, 'managed.changed')
  for (const row of before) t.absent(p.sentSeqs().includes(row.seq), `row ${row.seq} recorded before the lock is not sent`)

  recordNamed()
  const after = (await rows()).at(-1)
  await waitFor(() => p.sentSeqs().includes(after.seq), 5000, { label: 'the next row forwarded' })
  assertClean(t, p)
})

test('a join that locks forwarding sends its own row first', async (t) => {
  const p = await setup(t)
  recordNamed()
  await acceptForwarding(t, p)
  const joined = await lastOfKind('managed.joined')
  t.is(p.ingests()[0].body.events[0].seq, joined.seq)
  t.ok(p.sentSeqs().every((seq) => seq >= joined.seq), 'nothing from before the join')
  assertClean(t, p)
})

test('nothing is sent before the report naming the applied configuration is accepted', async (t) => {
  const p = await setup(t)
  p.serve(LOCKS)
  await p.fake.call('managed:accept', { code: p.org.code })
  await waitFor(() => p.api.upward.length >= 1, 5000, { label: 'the enrollment' })
  p.report = () => ({ status: 503, body: { error: 'unavailable' } })
  await p.apply(FORWARDING)
  await waitFor(() => p.api.upward.some((u) => u.call === 'instance-report' && u.status === 503), 8000, { label: 'the refused report' })
  recordNamed()
  await quiet(1500)
  t.is(p.ingests().length, 0, 'nothing while the Console still holds the previous configuration')

  p.report = () => OK
  p.root.managed.reporter.changed()
  await waitFor(() => p.ingests().length >= 1, 8000, { label: 'the first batch' })
  const accepted = p.api.upward.findIndex((u) => u.call === 'instance-report' && u.status === 200)
  t.ok(accepted >= 0 && accepted < p.api.upward.indexOf(p.ingests()[0]), 'the batch follows the accepted report')
})

test('a batch the Console fails is sent again; a refused batch is passed over and the next one goes', async (t) => {
  const p = await setup(t)
  const warnings = []
  p.root.managed.forwarder.log = { ...p.root.managed.forwarder.log, warn: (...args) => warnings.push(args.join(' ')) }
  let n = 0
  p.ingest = () => {
    n += 1
    if (n === 1) return { status: 503, body: { error: 'unavailable' }, headers: { 'retry-after': '1' } }
    if (n === 2) return { status: 422, body: { error: 'field_not_allowed', detail: 'path' } }
    return OK
  }
  recordNamed()
  await acceptForwarding(t, p)
  await waitFor(() => p.ingests().length >= 2, 8000, { label: 'the retry' })
  const [failed, refused] = p.ingests().map((u) => u.body.events.map((e) => e.seq))
  t.alike(refused, failed, 'the same events again after a 503')

  recordNamed()
  const next = (await rows()).at(-1)
  await waitFor(() => p.ingests().length >= 3, 5000, { label: 'the batch after the refusal' })
  const third = p.ingests()[2].body.events.map((e) => e.seq)
  t.ok(third.includes(next.seq), 'the new row is sent')
  t.ok(third.every((seq) => seq > Math.max(...refused)), 'the refused batch is not sent again')

  const refusal = warnings.find((w) => w.includes('422'))
  t.ok(refusal, 'the refusal is logged')
  t.ok(refusal.includes('field_not_allowed') && refusal.includes('path'), 'with the error and the field named')
  for (const w of warnings) {
    for (const value of [...Object.values(NAMES), 'managed.joined', 'file.shared', ACME.name]) t.absent(w.includes(value), 'no event contents in the log')
  }
  assertClean(t, p)
})

// REGRESSION (FIX-FORWARD-4XX: a 4xx from a gateway in between was taken for the Console's refusal,
// and the backlog was passed over batch by batch)
test('a 4xx that does not name the Console\'s error is tried again, not passed over', async (t) => {
  const p = await setup(t)
  let n = 0
  p.ingest = () => {
    n += 1
    if (n === 1) return { status: 403, body: {}, headers: { 'retry-after': '1' } }
    return OK
  }
  recordNamed()
  await acceptForwarding(t, p)
  await waitFor(() => p.ingests().length >= 2, 8000, { label: 'the retry' })
  const [blocked, again] = p.ingests().map((u) => u.body.events.map((e) => e.seq))
  t.alike(again, blocked, 'the same events are sent again')
  assertClean(t, p)
})

test('forwarding_off waits for the next accepted report', async (t) => {
  const p = await setup(t)
  p.ingest = () => ({ status: 403, body: { error: 'forwarding_off' } })
  await acceptForwarding(t, p)
  const refused = p.ingests()[0].body.events.map((e) => e.seq)
  recordNamed()
  await quiet(1500)
  t.is(p.ingests().length, 1, 'nothing more while the Console says forwarding is off')

  p.ingest = () => OK
  await p.apply({ ...FORWARDING, 'network.relayMode': 'auto' })
  await waitFor(() => p.ingests().length >= 2, 8000, { label: 'forwarding resumed' })
  t.is(p.ingests()[1].body.events[0].seq, refused[0], 'resumed where it stopped')
})

test('a 404 stops forwarding until a configuration is newly applied, while reports go on', async (t) => {
  const p = await setup(t)
  p.ingest = () => ({ status: 404, body: { error: 'not_found' } })
  await acceptForwarding(t, p)
  recordNamed()
  const reports = p.api.upward.filter((u) => u.call !== 'audit-ingest').length
  p.root.managed.reporter.changed()
  await waitFor(() => p.api.upward.filter((u) => u.call !== 'audit-ingest' && u.status === 200).length > reports, 8000, { label: 'the next report' })
  await quiet(1500)
  t.is(p.ingests().length, 1, 'nothing more after a 404, an accepted report included')

  p.ingest = () => OK
  await p.apply({ ...FORWARDING, 'network.relayMode': 'auto' })
  await waitFor(() => p.ingests().length >= 2, 8000, { label: 'forwarding resumed' })
})

test('losing the lock drops the position: a later lock sends nothing recorded in between; Leave drops it too', async (t) => {
  const p = await setup(t)
  await acceptForwarding(t, p)
  await p.apply(LOCKS)
  await waitFor(async () => (await readForwardPosition()) === null, 5000, { label: 'the position dropped' })
  recordNamed()
  const between = (await rows()).at(-1)

  await p.apply(FORWARDING)
  const relock = await lastOfKind('managed.changed')
  await waitFor(() => p.sentSeqs().includes(relock.seq), 8000, { label: 'the relock forwarded' })
  t.absent(p.sentSeqs().includes(between.seq), 'a row from while forwarding was off is never sent')
  const firstAfter = p.ingests().find((u) => u.body.events.some((e) => e.seq === relock.seq))
  t.is(firstAfter.body.events[0].seq, relock.seq, 'the relock\'s row starts it anew')

  await p.fake.call('managed:leave', {})
  t.is(await readForwardPosition(), null, 'Leave drops the position')
  assertClean(t, p)
})

test('a restart resumes at the stored position', async (t) => {
  const p = await setup(t)
  await acceptForwarding(t, p)
  const sent = Math.max(...p.sentSeqs())
  await waitFor(async () => (await readForwardPosition()) === sent + 1, 5000, { label: 'the position stored' })
  p.ingest = () => ({ status: 500, body: { error: 'failed' } })
  recordNamed()
  recordNamed()
  await waitFor(() => p.ingests().length >= 2, 5000, { label: 'the failed batch' })
  const position = await readForwardPosition()
  t.is(position, sent + 1, 'a failed batch keeps the position')

  const again = await rebootPeer(t, p)
  wire(again)
  p.ingest = () => OK
  const before = p.ingests().length
  again.root.managed.reporter.changed()
  await waitFor(() => p.ingests().length > before, 8000, { label: 'a batch after the restart' })
  const resumed = p.ingests()[before].body.events.map((e) => e.seq)
  t.is(resumed[0], position, 'from the stored position')
  t.ok(resumed.length >= 2, 'the rows recorded before the restart are sent')
})

test('a log emptied under a stored position does not hand out a seq again after a restart', async (t) => {
  const p = await setup(t)
  await acceptForwarding(t, p)
  recordNamed()
  const last = (await rows()).at(-1)
  await waitFor(async () => (await readForwardPosition()) === last.seq + 1, 5000, { label: 'the position stored' })
  const position = last.seq + 1

  await pruneAudit({ now: Date.now() + 400 * DAY_MS })
  t.is(await newestSeq(), -1, 'retention emptied the log')
  t.is(await readForwardPosition(), position, 'the position stays')

  const again = await rebootPeer(t, p)
  wire(again)
  recordNamed()
  const next = (await rows()).at(-1)
  t.ok(next.seq >= position, `seq ${next.seq} is not below the position ${position}`)
  again.root.managed.reporter.changed()
  await waitFor(() => p.sentSeqs().includes(next.seq), 8000, { label: 'the new row forwarded' })
})
