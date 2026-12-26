import test from 'brittle'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { freshPeer } from '../helpers/store.js'
import { makePeer, replicate } from '../helpers/peer-bee.js'
import { getStore } from '../../src/shared/core/store.js'
import { setRuntimeConfig, getRuntimeConfig } from '../../src/shared/core/runtime-config.js'
import { createAdmissionGates } from '../../src/shared/network/admission-gates.js'
import { getSpace, mutateMembers } from '../../src/shared/spaces/space.js'
import { createSpace } from '../../src/shared/spaces/space-lifecycle.js'
import { UNREAD_INVITE } from '../../src/shared/spaces/invites.js'
import { readPeerInvite } from '../../src/shared/spaces/profile.js'

// The approval gate asks the fold first, then every other member's bee concurrently under ONE
// admission budget: an offline member costs at most that budget once, never once per member.

const SPACE = 'space-admission'
const hex = () => b4a.toString(crypto.randomBytes(32), 'hex')
const quiet = { debug() {}, info() {}, warn() {}, error() {} }
const delay = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms))

function withConfig(t, patch) {
  const prev = getRuntimeConfig()
  setRuntimeConfig({ ...prev, ...patch })
  t.teardown(() => setRuntimeConfig(prev))
}

function gates(overrides = {}) {
  return createAdmissionGates({ connectedPeers: new Map(), log: quiet, getIpc: () => null, ...overrides })
}

// Discovery still running: a read of a member no peer serves waits out its whole budget, which is
// what an offline member costs in production.
function lookingForPeers(t) {
  const done = getStore().findingPeers()
  t.teardown(done)
}

const spaceOf = (memberKeys) => ({ spaceId: SPACE, members: memberKeys.map((publicKey) => ({ publicKey })) })

// A stub approval reader that records concurrency, call order and the budget each read was given.
// `ms` is how long a miss takes; a function of the budget models an offline member that holds its
// read for the whole budget it was given.
function recordingReader({ approves = () => false, ms = 50 } = {}) {
  const rec = { calls: [], inFlight: 0, maxInFlight: 0, budgets: [] }
  rec.read = async (approverKey, _spaceId, _joinerKey, { timeoutMs }) => {
    rec.calls.push(approverKey)
    rec.budgets.push(timeoutMs)
    rec.inFlight++
    rec.maxInFlight = Math.max(rec.maxInFlight, rec.inFlight)
    const verdict = approves(approverKey)
    await delay(verdict ? 10 : (typeof ms === 'function' ? ms(approverKey, timeoutMs) : ms))
    rec.inFlight--
    return verdict
  }
  return rec
}

test('REGRESSION (FIX-377: admission waited one peer-read timeout per offline member, serially)', async (t) => {
  await freshPeer(t)
  // absolute: the budgets are passed INTO the gate; the assertion is that it answers inside one.
  withConfig(t, { peerReadTimeoutMs: 3000, admissionReadTimeoutMs: 1000 })
  const joiner = hex()
  const approver = await makePeer(t)
  await approver.bee.put('approved/' + SPACE + '/' + joiner, { ts: 1 })
  replicate(getStore(), approver.store, t)
  lookingForPeers(t)

  const t0 = Date.now()
  const admitted = await gates().isApprovedByPeers(spaceOf([hex(), hex(), hex(), approver.key]), joiner)
  const dt = Date.now() - t0

  t.ok(admitted, 'the reachable approver admits the joiner')
  t.ok(dt < 3000, 'inside one peer-read budget, not one per offline member (' + dt + 'ms)')
})

test('with every other member offline the gate says no within one admission budget', async (t) => {
  await freshPeer(t)
  // absolute: the budgets are passed INTO the gate; the assertion is that it answers inside one.
  withConfig(t, { peerReadTimeoutMs: 5000, admissionReadTimeoutMs: 600 })
  lookingForPeers(t)

  const t0 = Date.now()
  const admitted = await gates().isApprovedByPeers(spaceOf([hex(), hex(), hex()]), hex())
  const dt = Date.now() - t0

  t.absent(admitted, 'no member vouches')
  t.ok(dt >= 500, 'the offline members were given the budget (' + dt + 'ms)')
  t.ok(dt < 3000, 'answered on the admission budget, not the peer-read budget')
})

test('a joiner the fold already approved is admitted with no peer read', async (t) => {
  await freshPeer(t)
  withConfig(t, { peerReadTimeoutMs: 300 })
  const reader = recordingReader()
  const joiner = hex()

  const admitted = await gates({
    readApproval: reader.read,
    isFoldApproved: (spaceId, key) => spaceId === SPACE && key === joiner,
  }).isApprovedByPeers(spaceOf([hex(), hex()]), joiner)

  t.ok(admitted, 'the fold vouches')
  t.is(reader.calls.length, 0, 'no member bee was read')
})

test('never more than eight approval reads are in flight', async (t) => {
  await freshPeer(t)
  withConfig(t, { peerReadTimeoutMs: 300, admissionReadTimeoutMs: 4000 })
  const reader = recordingReader({ ms: 30 })
  const members = Array.from({ length: 20 }, hex)

  const admitted = await gates({ readApproval: reader.read, isFoldApproved: () => false })
    .isApprovedByPeers(spaceOf(members), hex())

  t.absent(admitted, 'no member vouches')
  t.is(reader.calls.length, 20, 'every member was asked')
  t.is(reader.maxInFlight, 8, 'at most eight at a time')
  const [first, queued] = [reader.budgets.slice(0, 8), reader.budgets.slice(8)]
  t.ok(Math.min(...first) - Math.max(...queued) >= 20, 'a queued read gets only what is left of the budget (' + first[0] + ' then ' + queued[0] + ')')
})

test('no read starts after the first approval', async (t) => {
  await freshPeer(t)
  withConfig(t, { peerReadTimeoutMs: 300, admissionReadTimeoutMs: 4000 })
  const members = Array.from({ length: 20 }, hex)
  const reader = recordingReader({ approves: (key) => key === members[1], ms: 200 })

  const admitted = await gates({ readApproval: reader.read, isFoldApproved: () => false })
    .isApprovedByPeers(spaceOf(members), hex())
  await delay(300)

  t.ok(admitted, 'the approving member admits the joiner')
  t.is(reader.calls.length, 8, 'only the first window of reads ever started')
})

test('the joiner and this peer are never asked', async (t) => {
  await freshPeer(t)
  withConfig(t, { peerReadTimeoutMs: 300, admissionReadTimeoutMs: 4000 })
  const { getLocalPublicKeyHex } = await import('../../src/shared/spaces/profile.js')
  const reader = recordingReader({ ms: 5 })
  const joiner = hex()
  const other = hex()

  await gates({ readApproval: reader.read, isFoldApproved: () => false })
    .isApprovedByPeers(spaceOf([getLocalPublicKeyHex(), joiner, other]), joiner)

  t.alike(reader.calls, [other], 'only the other member')
})

const connectedIn = (...keys) => new Map(keys.map((key) => [key, { spaces: new Set([SPACE]) }]))

test('offline members listed first cannot hold every slot from a connected approver', async (t) => {
  await freshPeer(t)
  withConfig(t, { peerReadTimeoutMs: 300, admissionReadTimeoutMs: 4000 })
  const members = Array.from({ length: 12 }, hex)
  const offline = new Set(members.slice(0, 8))
  const reader = recordingReader({
    approves: (key) => key === members[10],
    ms: (key, timeoutMs) => (offline.has(key) ? timeoutMs : 20),
  })

  const t0 = Date.now()
  const admitted = await gates({ connectedPeers: connectedIn(members[10]), readApproval: reader.read, isFoldApproved: () => false })
    .isApprovedByPeers(spaceOf(members), hex())
  const dt = Date.now() - t0

  t.ok(admitted, 'the connected approver admits the joiner')
  t.is(reader.calls[0], members[10], 'the connected member is asked first')
  t.ok(dt < 1000, 'well inside the admission budget (' + dt + 'ms)')
})

test('an unconnected approver queued behind misses is still read once a slot frees', async (t) => {
  await freshPeer(t)
  withConfig(t, { peerReadTimeoutMs: 300, admissionReadTimeoutMs: 4000 })
  const members = Array.from({ length: 12 }, hex)
  const reader = recordingReader({ approves: (key) => key === members[10], ms: 150 })

  const t0 = Date.now()
  const admitted = await gates({ readApproval: reader.read, isFoldApproved: () => false })
    .isApprovedByPeers(spaceOf(members), hex())
  const dt = Date.now() - t0

  t.ok(admitted, 'the approver is reached before the deadline')
  t.ok(dt < 1000, 'after one round of misses, not the whole budget (' + dt + 'ms)')
})

test('no approval read starts after the admission deadline', async (t) => {
  await freshPeer(t)
  withConfig(t, { peerReadTimeoutMs: 300, admissionReadTimeoutMs: 200 })
  const reader = recordingReader({ ms: (_key, timeoutMs) => timeoutMs })
  const members = Array.from({ length: 20 }, hex)

  const t0 = Date.now()
  const admitted = await gates({ readApproval: reader.read, isFoldApproved: () => false })
    .isApprovedByPeers(spaceOf(members), hex())
  const dt = Date.now() - t0
  await delay(300)

  t.absent(admitted, 'no member vouches in time')
  t.ok(dt < 1000, 'answered at the deadline (' + dt + 'ms)')
  t.is(reader.calls.length, 8, 'only the reads started before the deadline ever ran')
  t.ok(reader.budgets.every((ms) => ms >= 1), 'no read was handed a budget under 1 ms')
})

// The inviter a bearer invite names is held on the roster flagged unverified. Nothing it claims —
// its own approvals, its invite records, its handshake — may admit anyone, and the serve gate must
// not treat it as a member.
async function seededSpace(entry) {
  const { spaceId } = await createSpace('Seeded')
  await mutateMembers(spaceId, () => [entry])
  return await getSpace(spaceId)
}

test('REGRESSION (MIR-44: an unverified invite seed carried admission and serve authority)', async (t) => {
  await freshPeer(t)
  withConfig(t, { peerReadTimeoutMs: 300, admissionReadTimeoutMs: 1000 })
  const M = hex()
  const space = await seededSpace({ publicKey: M, displayName: 'Mallory', avatar: null, unverified: true })
  const reader = recordingReader({ approves: () => true, ms: 5 })
  const g = gates({ readApproval: reader.read, isFoldApproved: () => false })

  const served = await g.isApprovedMember(space.spaceId, M)
  const vouched = await g.isApprovedByPeers(space, hex())
  const admitted = await g.admitMember(space.spaceId, space, { profileKey: M, displayName: 'Mallory' })
  t.comment('observed: served=' + served + ' vouched=' + vouched + ' admitted=' + admitted + ' reads=' + reader.calls.length)
  t.absent(served, 'the serve gate refuses the seed')
  t.absent(vouched, 'its records admit nobody')
  t.absent(reader.calls.includes(M), 'its bee is never asked for an approval')
  t.absent(admitted, 'its handshake is not admitted')
})

test('a verified member on the same roster still vouches and is served', async (t) => {
  await freshPeer(t)
  withConfig(t, { peerReadTimeoutMs: 300, admissionReadTimeoutMs: 1000 })
  const M = hex()
  const space = await seededSpace({ publicKey: M, displayName: 'Mia', avatar: null })
  const reader = recordingReader({ approves: () => true, ms: 5 })
  const g = gates({ readApproval: reader.read, isFoldApproved: () => false })

  t.ok(await g.isApprovedMember(space.spaceId, M), 'served')
  t.ok(await g.isApprovedByPeers(space, hex()), 'its approval admits')
  t.alike(reader.calls, [M], 'read from its bee')
})

test('a member an owner removed is refused at every gate, whoever vouches for them', async (t) => {
  await freshPeer(t)
  withConfig(t, { peerReadTimeoutMs: 300, admissionReadTimeoutMs: 1000 })
  const R = hex()
  // Still on the roster: the removal is applied a fold later than the gate may be asked.
  const space = await seededSpace({ publicKey: R, displayName: 'Rae', avatar: null })
  const reader = recordingReader({ approves: () => true, ms: 5 })
  const told = []
  const g = gates({
    readApproval: reader.read,
    isFoldApproved: () => true,
    isRemovedMember: (spaceId, key) => spaceId === space.spaceId && key === R,
  })

  t.absent(await g.isApprovedMember(space.spaceId, R), 'not served')
  t.absent(await g.isApprovedByPeers(space, R), 'no vouch counts')
  t.absent(await g.admitMember(space.spaceId, space, { profileKey: R, displayName: 'Rae' }, { onRemoved: () => told.push(R) }), 'not admitted')
  t.alike(told, [R], 'and the caller is told, so it can say so to the peer')
  t.is(reader.calls.length, 0, 'no member bee was read for them')
  t.ok(await g.isApprovedByPeers(space, hex()), 'someone else is judged as before')
})

async function inviteFromPeer(t, entryFor) {
  await freshPeer(t)
  withConfig(t, { peerReadTimeoutMs: 3000 })
  const P = await makePeer(t)
  const { spaceId } = await createSpace('Invited')
  const id = 'inv-' + hex().slice(0, 8)
  await P.bee.put('invite/' + spaceId + '/' + id, { autoApprove: true })
  replicate(getStore(), P.store, t)
  await mutateMembers(spaceId, () => [entryFor(P.key)])
  const g = createAdmissionGates({ connectedPeers: new Map([[P.key, { spaces: new Set([spaceId]) }]]), log: quiet, getIpc: () => null })
  return await g.resolveInvite(await getSpace(spaceId), id)
}

test('REGRESSION (MIR-44: an unverified invite seed authored an auto-approve invite record)', async (t) => {
  const rec = await inviteFromPeer(t, (key) => ({ publicKey: key, displayName: 'Mallory', avatar: null, unverified: true }))
  t.comment('observed: ' + JSON.stringify(rec))
  t.is(rec, null, 'the seed\'s invite record resolves nothing')
})

test('a verified member\'s invite record resolves', async (t) => {
  const rec = await inviteFromPeer(t, (key) => ({ publicKey: key, displayName: 'Mia', avatar: null }))
  t.alike(rec, { autoApprove: true }, 'the fixture reaches the peer read')
})

async function linkSpaceWith(t, P, connected) {
  const { spaceId } = await createSpace('Linked')
  await mutateMembers(spaceId, () => [{ publicKey: P.key, displayName: 'Mia', avatar: null }])
  const connectedPeers = new Map(connected ? [[P.key, { spaces: new Set([spaceId]) }]] : [])
  return { g: gates({ connectedPeers }), space: await getSpace(spaceId) }
}

test('REGRESSION (unread link): a connected member that does not answer leaves the link unread', async (t) => {
  await freshPeer(t)
  withConfig(t, { peerReadTimeoutMs: 500 })
  lookingForPeers(t)
  const P = await makePeer(t)
  const { g, space } = await linkSpaceWith(t, P, true)
  t.is(await g.resolveInvite(space, 'inv-' + hex().slice(0, 8)), UNREAD_INVITE,
    'a read that timed out says nothing about the link')
})

// The sync inside a read and the timer around the whole read run out together, and either may fire
// first. The outer timer is the one armed while the read starts, so a late one lets the sync win.
function readWithSyncRunOut(start) {
  const armed = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...args) => armed(fn, ms + 1000, ...args)
  try { return start() } finally { globalThis.setTimeout = armed }
}

test('REGRESSION (FIX-UNSYNCED-INVITE: a sync that ran out counted as an answer): an empty copy does not say the link is gone', async (t) => {
  await freshPeer(t)
  withConfig(t, { peerReadTimeoutMs: 300 })
  lookingForPeers(t)
  const P = await makePeer(t)
  const read = await readWithSyncRunOut(() => readPeerInvite(P.key, SPACE, 'inv-1'))
  t.is(read, null, 'the member has not answered')
})

test('a link every member answers for without a record is absent, not unread', async (t) => {
  await freshPeer(t)
  withConfig(t, { peerReadTimeoutMs: 3000 })
  const P = await makePeer(t)
  replicate(getStore(), P.store, t)
  const { g, space } = await linkSpaceWith(t, P, true)
  t.is(await g.resolveInvite(space, 'inv-' + hex().slice(0, 8)), null)
})

test('REGRESSION (an offline member hid a join request): a link nobody reachable holds is absent while a member is offline', async (t) => {
  await freshPeer(t)
  withConfig(t, { peerReadTimeoutMs: 500 })
  lookingForPeers(t)
  const P = await makePeer(t)
  const { g, space } = await linkSpaceWith(t, P, false)
  t.is(await g.resolveInvite(space, 'inv-' + hex().slice(0, 8)), null,
    'the request goes to review instead of waiting for that member to return')
})
