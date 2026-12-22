import test from 'brittle'
import crypto from 'crypto'
import path from 'path'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer } from '../helpers/peer.js'
import { mkTmpDir } from '../helpers/fixtures.js'
import { scaled } from '../helpers/timing.js'

// A removal takes effect: on every other member's app, on the removed member's own, and it holds
// until an owner lets them back in. What an owner may do is member-roles.test.js.

const idStore = (t) => path.join(mkTmpDir(t), 'app-storage')
const keysOf = (members) => members.map((m) => m.publicKey).sort()
const kindsOf = async (peer) => new Set((await peer.request('audit:list', { limit: 100 })).entries.map((e) => e.kind))
const refused = async (t, promise, code, why) => {
  try { await promise; t.fail(why + ' — was not refused') } catch (err) { t.is(err.code, code, why) }
}

async function joinApproved(approver, joiner, spaceId, inviteCode) {
  const joinerKey = (await joiner.request('profile:get')).personKey
  const seen = approver.waitFor('event:member-join-request', (m) => m.spaceId === spaceId && m.publicKey === joinerKey)
  await joiner.request('space:join', { inviteCode })
  await seen
  const granted = joiner.waitFor('event:membership-granted', (m) => m.spaceId === spaceId, 120000)
  await approver.request('space:approve-member', { spaceId, publicKey: joinerKey })
  await granted
  return joinerKey
}

async function trio(t) {
  const bootstrap = await localTestnet(t)
  const seat = (displayName) => {
    const opts = { bootstrap, displayName, storage: idStore(t), downloads: mkTmpDir(t), flags: { identityKEK: crypto.randomBytes(32).toString('hex') } }
    return { launch: () => launchPeer(t, opts) }
  }
  const seats = { A: seat('Alice'), B: seat('Bob'), C: seat('Carol'), D: seat('Dave') }
  const [A, B, C] = [await seats.A.launch(), await seats.B.launch(), await seats.C.launch()]
  const { spaceId } = await A.request('space:create', { name: 'Vault' })
  const invite = await A.request('space:invite', { spaceId })
  const aKey = (await A.request('profile:get')).personKey
  const bKey = await joinApproved(A, B, spaceId, invite)
  const cKey = await joinApproved(A, C, spaceId, invite)
  for (const peer of [A, B, C]) await peer.until('space:member-roles', { spaceId }, (r) => r?.members.length === 3, { ms: 60000 })
  return { A, B, C, seats, bootstrap, spaceId, invite, aKey, bKey, cKey }
}

const without = (key) => (members) => !members.some((m) => m.publicKey === key)
const listsSpace = (spaceId) => (spaces) => spaces.some((s) => s.spaceId === spaceId)

test('a removed member is out on every app at once, and comes back only by an owner', { timeout: scaled(420000) }, async (t) => {
  const { A, B, C, spaceId, invite, aKey, bKey, cKey } = await trio(t)

  const toldB = B.waitFor('event:membership-removed', (m) => m.spaceId === spaceId, 60000)
  const toldC = C.waitFor('event:member-removed', (m) => m.spaceId === spaceId && m.publicKey === bKey, 60000)
  await A.request('space:remove-member', { spaceId, publicKey: bKey })

  // --- the other members ---------------------------------------------------------------------
  for (const peer of [A, C]) await peer.until('space:members', { spaceId }, without(bKey), { ms: 60000 })
  t.alike(keysOf(await C.request('space:members', { spaceId })), [aKey, cKey].sort(), 'Carol holds Alice and herself, while Bob was still connected')
  t.is((await toldC).removedBy, aKey, 'and is told who removed him')
  const online = await A.request('members:online', { spaceId })
  t.absent(JSON.stringify(online).includes(bKey), 'Bob is not online in the space for Alice')
  t.ok((await kindsOf(A)).has('membership.removed'), 'Alice\'s log has her own removal')
  await C.until('audit:list', { limit: 100 }, (p) => p.entries.some((e) => e.kind === 'member.removed'), { ms: 30000 })
  t.pass('Carol\'s log names Alice as the one who removed Bob')

  // --- the removed member ----------------------------------------------------------------------
  await toldB
  await B.until('spaces:list', {}, (spaces) => !listsSpace(spaceId)(spaces), { ms: 60000 })
  const [notice] = await B.request('spaces:removed')
  t.is(notice?.spaceId, spaceId, 'Bob keeps a notice of the space')
  t.is(notice?.name, 'Vault')
  t.is(notice?.removedBy?.publicKey, aKey, 'that names who removed him')
  t.ok((await kindsOf(B)).has('space.removed_from'), 'and his log says so')
  t.absent((await kindsOf(B)).has('space.left'), 'he did not leave')

  // --- coming back -----------------------------------------------------------------------------
  // The link that let him in the first time is still good, and still asks.
  const asked = A.waitFor('event:member-join-request', (m) => m.spaceId === spaceId && m.publicKey === bKey, 60000)
  await B.request('space:join', { inviteCode: invite })
  await asked
  t.alike(await B.request('spaces:removed'), [], 'asking again answers the notice')
  const forOwner = await A.until('space:pending-requests', { spaceId }, (reqs) => reqs.some((r) => r.publicKey === bKey), { ms: 30000 })
  t.is(forOwner.find((r) => r.publicKey === bKey).removedBy?.publicKey, aKey, 'the owner is shown the request, and who removed him')
  t.alike(await C.request('space:pending-requests', { spaceId }), [], 'a member who is not an owner is shown nothing')
  await refused(t, C.request('space:approve-member', { spaceId, publicKey: bKey }), 'NOT_AN_OWNER', 'and cannot let him back in')
  await refused(t, C.request('space:deny-member', { spaceId, publicKey: bKey }), 'NOT_AN_OWNER', 'nor turn him down')
  t.is((await B.request('spaces:list')).find((s) => s.spaceId === spaceId)?.status, 'pending', 'Bob is still waiting')

  const granted = B.waitFor('event:membership-granted', (m) => m.spaceId === spaceId, 120000)
  await A.request('space:approve-member', { spaceId, publicKey: bKey })
  await granted
  for (const peer of [A, B, C]) await peer.until('space:member-roles', { spaceId }, (r) => r?.members.length === 3, { ms: 90000 })
  t.pass('after the owner\'s approval all three hold Bob as a member again')
  // Carol read the readmission later than Bob reached her; her word must not put him out again.
  await new Promise((resolve) => setTimeout(resolve, scaled(3000)))
  t.ok(listsSpace(spaceId)(await B.request('spaces:list')), 'and Bob still has the space')
  t.alike(await B.request('spaces:removed'), [])
})

test('REGRESSION (a new member was told of every past removal): one from before they joined is no news', { timeout: scaled(420000) }, async (t) => {
  const { A, B, C, seats, spaceId, invite, bKey, cKey } = await trio(t)
  await A.request('space:remove-member', { spaceId, publicKey: bKey })
  for (const peer of [A, C]) await peer.until('space:members', { spaceId }, without(bKey), { ms: 60000 })
  B.kill()

  const D = await seats.D.launch()
  const told = []
  for (const key of [bKey, cKey]) {
    D.waitFor('event:member-removed', (m) => m.spaceId === spaceId && m.publicKey === key, 300000).then(() => told.push(key), () => {})
  }
  await joinApproved(A, D, spaceId, invite)
  await D.until('space:members', { spaceId }, (members) => members.some((m) => m.publicKey === cKey), { ms: 60000 })

  // Carol's removal is applied after Bob's, so once it is told Bob's would have been too.
  await A.request('space:remove-member', { spaceId, publicKey: cKey })
  await D.until('audit:list', { limit: 100 }, (p) => p.entries.some((e) => e.kind === 'member.removed' && e.target?.id === cKey), { ms: 60000 })
  const rows = (await D.request('audit:list', { limit: 100 })).entries.filter((e) => e.kind === 'member.removed')
  t.alike(rows.map((e) => e.target?.id), [cKey], 'the log holds only the removal made since Dave joined')
  t.alike(told, [cKey], 'and only that one was announced')
})

test('a member removed while offline is told on return, and it holds across restarts', { timeout: scaled(420000) }, async (t) => {
  const { A, B, C, seats, spaceId, aKey, bKey } = await trio(t)

  B.kill()
  await A.request('space:remove-member', { spaceId, publicKey: bKey })
  for (const peer of [A, C]) await peer.until('space:members', { spaceId }, without(bKey), { ms: 60000 })
  t.pass('Alice and Carol dropped Bob while he was away')

  // Alice restarts: what she applied is still applied before her records are read again.
  A.kill()
  const A2 = await seats.A.launch()
  await A2.until('space:member-roles', { spaceId }, (r) => r?.members.length === 2, { ms: 90000 })
  t.ok(without(bKey)(await A2.request('space:members', { spaceId })), 'Bob is not back on Alice\'s roster after her restart')

  // Bob returns knowing nothing: his own records still say he is a member.
  const B2 = await seats.B.launch()
  await B2.until('spaces:removed', {}, (list) => list.some((n) => n.spaceId === spaceId), { ms: 120000 })
  await B2.until('spaces:list', {}, (spaces) => !listsSpace(spaceId)(spaces), { ms: 60000 })
  const [notice] = await B2.request('spaces:removed')
  t.is(notice.removedBy?.publicKey, aKey, 'a member that refused him said who removed him')
  t.ok(without(bKey)(await C.request('space:members', { spaceId })), 'and his return put him on nobody\'s roster')

  // The notice outlives a restart, until he has seen it.
  B2.kill()
  const B3 = await seats.B.launch()
  t.is((await B3.request('spaces:removed'))[0]?.spaceId, spaceId, 'the notice is still there after Bob restarts')
  t.absent(listsSpace(spaceId)(await B3.request('spaces:list')), 'and the space is not rejoined')
  await B3.request('space:dismiss-removed', { spaceId })
  t.alike(await B3.request('spaces:removed'), [], 'once seen, it is gone')
})

test('REGRESSION (a removed member waited for the record of someone let in since): they are told on return', { timeout: scaled(420000) }, async (t) => {
  const { A, B, C, seats, bootstrap, spaceId, invite, bKey, cKey } = await trio(t)
  B.kill()
  const D = await launchPeer(t, { bootstrap, displayName: 'Dana', storage: idStore(t), downloads: mkTmpDir(t), flags: { identityKEK: crypto.randomBytes(32).toString('hex') } })
  await joinApproved(A, D, spaceId, invite)
  await A.request('space:set-member-role', { spaceId, publicKey: cKey, owner: true })
  await C.until('space:member-roles', { spaceId }, (r) => r?.members.filter((m) => m.role === 'owner').length === 2, { ms: 60000 })
  await C.request('space:remove-member', { spaceId, publicKey: bKey })
  for (const peer of [A, C, D]) await peer.until('space:members', { spaceId }, without(bKey), { ms: 60000 })
  // The remover goes too: what they decided while an owner stands.
  await A.request('space:remove-member', { spaceId, publicKey: cKey })
  for (const peer of [A, D]) await peer.until('space:members', { spaceId }, without(cKey), { ms: 60000 })

  const B2 = await seats.B.launch()
  await B2.until('spaces:removed', {}, (list) => list.some((n) => n.spaceId === spaceId), { ms: 90000 })
  await B2.until('spaces:list', {}, (spaces) => !listsSpace(spaceId)(spaces), { ms: 60000 })
  t.is((await B2.request('spaces:removed'))[0].removedBy?.publicKey, cKey)
})

// REGRESSION (FIX-3: a member removed twice could not be let back in by the same owner)
test('a member removed by one owner, let back in, and removed by the other comes back again', { timeout: scaled(600000) }, async (t) => {
  const { A, B, C, spaceId, invite, bKey, cKey } = await trio(t)
  const owners = (n) => (r) => r?.members.filter((m) => m.role === 'owner').length === n
  const out = async () => {
    for (const peer of [A, C]) await peer.until('space:members', { spaceId }, without(bKey), { ms: 60000 })
    await B.until('spaces:list', {}, (spaces) => !listsSpace(spaceId)(spaces), { ms: 60000 })
  }
  const backBy = async (owner) => {
    const asked = owner.waitFor('event:member-join-request', (m) => m.spaceId === spaceId && m.publicKey === bKey, 60000)
    await B.request('space:join', { inviteCode: invite })
    await asked
    const granted = B.waitFor('event:membership-granted', (m) => m.spaceId === spaceId, 120000)
    await owner.request('space:approve-member', { spaceId, publicKey: bKey })
    await granted
    for (const peer of [A, B, C]) await peer.until('space:member-roles', { spaceId }, (r) => r?.members.length === 3, { ms: 90000 })
  }

  await A.request('space:set-member-role', { spaceId, publicKey: cKey, owner: true })
  for (const peer of [A, C]) await peer.until('space:member-roles', { spaceId }, owners(2), { ms: 60000 })

  await C.request('space:remove-member', { spaceId, publicKey: bKey })
  await out()
  await backBy(A)
  t.pass('Carol removed Bob and Alice let him back in')

  await A.request('space:remove-member', { spaceId, publicKey: bKey })
  await out()
  await backBy(A)
  t.pass('Alice removed him herself and let him back in again')

  // Each app has read the second readmission by now; Carol's first removal must stay lifted.
  await new Promise((resolve) => setTimeout(resolve, scaled(5000)))
  for (const peer of [A, C]) t.ok((await peer.request('space:members', { spaceId })).some((m) => m.publicKey === bKey), 'the owners still hold Bob as a member')
  t.ok(listsSpace(spaceId)(await B.request('spaces:list')), 'and Bob still has the space')
  t.alike(await B.request('spaces:removed'), [])
})
