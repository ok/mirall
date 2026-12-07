import test from 'brittle'
import b4a from 'b4a'
import Ajv2020 from 'ajv/dist/2020.js'
import vectors from '../fixtures/managed/upward-v1.json' with { type: 'json' }
import schema from '../fixtures/managed/upward-v1.schema.json' with { type: 'json' }
import { AUDIT_BATCH_MAX, CALL, auditIngestBody, forwardedEvent } from '../../src/shared/managed/upward.js'
import { buildRecord, peerActor, targetRef } from '../../src/shared/audit/audit-record.js'
import { ACTOR_TYPES, CATEGORIES, KINDS, OUTCOMES, TARGET_KIND, TARGET_KINDS } from '../../src/shared/contract/audit-kinds.js'

const ajv = new Ajv2020({ allErrors: true, strict: false })
ajv.addSchema(schema, 'upward')
const validBody = ajv.getSchema(`upward#/$defs/${CALL.AUDIT}`)
const validEvent = (event) => validBody({ events: [event] })
const FIELDS = ['seq', 'at', 'tzOffset', 'kind', 'category', 'tier', 'outcome', 'code', 'actorType', 'targetKind']

const NAMES = {
  actorKey: 'a1'.repeat(32),
  actorName: 'Pat Example',
  spaceId: 'b2'.repeat(32),
  spaceName: 'Quarterly Board Pack',
  targetId: 'c3'.repeat(32),
  targetName: 'Contracts Folder',
  path: '/Users/pat/Secret Plans/budget.xlsx',
  installId: '0e8f5c1a-7d1b-4a55-9b1e-2f3c4d5e6f70',
}

const fullRecord = () => buildRecord({
  seq: 41,
  ts: 1792252800123,
  tzOffset: 120,
  kind: 'file.shared',
  actor: peerActor(NAMES.actorKey, NAMES.actorName),
  space: { id: NAMES.spaceId, name: NAMES.spaceName },
  target: targetRef(TARGET_KIND.SHARE, NAMES.targetId, NAMES.targetName),
  subject: { path: NAMES.path, name: 'budget.xlsx', size: 4096 },
  outcome: 'error',
  code: 'ENOENT',
  installId: NAMES.installId,
})

test('a forwarded event carries no names: exactly the ten contract fields, none of the row\'s values', (t) => {
  const rec = fullRecord()
  t.ok(rec.search.length > 0, 'the row holds search text')
  const event = forwardedEvent(rec)
  t.alike(Object.keys(event).sort(), [...FIELDS].sort())
  t.alike(event, { seq: 41, at: 1792252800123, tzOffset: 120, kind: 'file.shared', category: 'files', tier: 'A', outcome: 'error', code: 'ENOENT', actorType: 'peer', targetKind: 'share' })
  const sent = JSON.stringify(auditIngestBody([rec]))
  for (const [name, value] of Object.entries(NAMES)) t.absent(sent.includes(value), `${name} is not sent`)
  t.absent(sent.includes(rec.search), 'the search text is not sent')
  t.absent(sent.includes('budget'), 'nothing of the subject is sent')
  t.ok(validBody(JSON.parse(sent)), JSON.stringify(validBody.errors))
})

test('a forwarded transfer carries none of its timing', (t) => {
  const timing = { startedAt: 1792252000000, endedAt: 1792252800000, activeMs: 654321, bytes: 98765432, pauses: 3, peakRate: 4567890, curve: { rates: [1234567], gaps: [] } }
  const rec = buildRecord({ seq: 7, ts: 1792252800123, kind: 'transfer.completed', subject: { bytes: 98765432 }, timing })
  t.ok(rec.timing, 'the row holds it')
  const event = forwardedEvent(rec)
  t.alike(Object.keys(event).sort(), [...FIELDS].sort())
  const sent = JSON.stringify(auditIngestBody([rec]))
  for (const value of [timing.startedAt, timing.activeMs, timing.bytes, timing.peakRate, 1234567]) t.absent(sent.includes(String(value)), `${value} is not sent`)
})

test('a code outside the contract\'s spelling is sent as null; a contract-shaped one passes through', (t) => {
  const codes = vectors.bodies.invalid.filter((v) => v.call === CALL.AUDIT && /^audit, a code with/.test(v.name)).map((v) => v.body.events[0].code)
  t.is(codes.length, 3, 'the vectors\' space, slash and @ codes')
  for (const code of codes) {
    const event = forwardedEvent(buildRecord({ seq: 1, ts: 1792252800000, kind: 'file.shared', outcome: 'error', code }))
    t.is(event.code, null, JSON.stringify(code))
    t.ok(validEvent(event))
  }
  for (const code of ['ENOENT', 'peer.timeout', 'x-1_a.b', 'A'.repeat(64)]) t.is(forwardedEvent({ ...fullRecord(), code }).code, code)
  t.is(forwardedEvent({ ...fullRecord(), code: null }).code, null)
  t.is(forwardedEvent({ ...fullRecord(), code: 'A'.repeat(65) }).code, null)
})

test('every kind, category, outcome, actor type and target kind the app records passes the schema', (t) => {
  const base = { seq: 0, ts: 1792252800000, tzOffset: -840 }
  for (const kind of Object.keys(KINDS)) t.ok(validEvent(forwardedEvent(buildRecord({ ...base, kind }))), kind)
  const kinds = Object.keys(KINDS)
  for (const category of CATEGORIES) t.ok(kinds.some((k) => KINDS[k].category === category), `${category} is reached by a kind`)
  for (const outcome of OUTCOMES) t.ok(validEvent(forwardedEvent(buildRecord({ ...base, kind: kinds[0], outcome }))), outcome)
  for (const type of [...ACTOR_TYPES, null]) {
    const actor = type ? { type, key: null, name: null } : null
    t.ok(validEvent(forwardedEvent(buildRecord({ ...base, kind: kinds[0], actor }))), `actor ${type}`)
  }
  for (const kind of [...TARGET_KINDS, null]) {
    const target = kind ? targetRef(kind, null, null) : null
    t.ok(validEvent(forwardedEvent(buildRecord({ ...base, kind: kinds[0], target }))), `target ${kind}`)
  }
})

// A full batch of the largest events the contract allows fits under the call's cap, so a batch is
// never split.
test('a full batch of the largest events fits under the call\'s byte cap', (t) => {
  const event = schema.$defs[CALL.AUDIT].properties.events
  t.is(AUDIT_BATCH_MAX, event.maxItems, 'the batch is the contract\'s most events')
  const largest = (max) => 'a'.repeat(max)
  const largestEvent = {
    seq: Number.MAX_SAFE_INTEGER,
    at: Number.MAX_SAFE_INTEGER,
    tzOffset: -840,
    kind: 'a.' + largest(62),
    category: largest(32),
    tier: 'A',
    outcome: largest(32),
    code: largest(64),
    actorType: largest(32),
    targetKind: largest(32),
  }
  const body = { events: Array.from({ length: AUDIT_BATCH_MAX }, (_, i) => ({ ...largestEvent, seq: largestEvent.seq - i })) }
  t.ok(validBody(body), JSON.stringify(validBody.errors?.slice(0, 2)))
  const bytes = b4a.byteLength(JSON.stringify(body))
  t.ok(bytes <= vectors.calls[CALL.AUDIT].maxBytes, `${bytes} bytes within ${vectors.calls[CALL.AUDIT].maxBytes}`)
})
