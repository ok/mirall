import test from 'brittle'
import crypto from 'crypto'
import path from 'path'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer } from '../helpers/peer.js'
import { mkTmpDir } from '../helpers/fixtures.js'
import { scaled } from '../helpers/timing.js'

// Owners act: the commands an owner has, what each refuses, and that every member's app settles on
// the same roles. What an app then does about a removed member is member-removal.test.js.

const flags = () => ({ identityKEK: crypto.randomBytes(32).toString('hex') })
const idStore = (t) => path.join(mkTmpDir(t), 'app-storage')
const roleOf = (roles, key) => roles?.members.find((m) => m.publicKey === key)?.role ?? null
const entryOf = (roles, key) => roles?.members.find((m) => m.publicKey === key) ?? null
const roleTold = (peer, spaceId, match) => peer.waitFor('event:member-role-changed', (m) => m.spaceId === spaceId && match(m), 60000)
const logged = (peer, kind) => peer.until('audit:list', { limit: 50 }, (r) => r.entries.some((e) => e.kind === kind), { ms: 30000 })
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

async function trio(t, extra = {}) {
  const bootstrap = await localTestnet(t)
  const mk = (displayName) => launchPeer(t, { bootstrap, displayName, storage: idStore(t), downloads: mkTmpDir(t), flags: { ...flags(), ...extra } })
  const [A, B, C] = [await mk('Alice'), await mk('Bob'), await mk('Carol')]
  const { spaceId } = await A.request('space:create', { name: 'Roles' })
  const invite = await A.request('space:invite', { spaceId })
  const aKey = (await A.request('profile:get')).personKey
  const bKey = await joinApproved(A, B, spaceId, invite)
  const cKey = await joinApproved(A, C, spaceId, invite)
  const settled = (roles) => roles?.members.length === 3
  for (const peer of [A, B, C]) await peer.until('space:member-roles', { spaceId }, settled, { ms: 60000 })
  return { A, B, C, spaceId, aKey, bKey, cKey }
}

test('the creator is the owner, makes another, and every member settles on the same roles', { timeout: scaled(300000) }, async (t) => {
  const { A, B, C, spaceId, aKey, bKey, cKey } = await trio(t)

  const start = await A.request('space:member-roles', { spaceId })
  t.ok(start.viewerIsOwner, 'the creator is an owner with no record saying so')
  t.is(roleOf(start, bKey), 'member')
  t.alike(start.leave, { block: 'last-owner' }, 'and is told it cannot leave yet')
  t.alike(entryOf(start, aKey).roleChange, { block: 'last-owner' }, 'nor step down')
  t.alike(entryOf(start, bKey).removal, null, 'a member can be removed')

  const asMember = await B.request('space:member-roles', { spaceId })
  t.absent(asMember.viewerIsOwner)
  t.alike(entryOf(asMember, cKey).removal, { block: 'not-owner' })
  await refused(t, B.request('space:remove-member', { spaceId, publicKey: cKey }), 'NOT_AN_OWNER', 'a member removes nobody')
  await refused(t, B.request('space:set-member-role', { spaceId, publicKey: bKey, owner: true }), 'NOT_AN_OWNER', 'and does not make itself an owner')
  await refused(t, A.request('space:leave', { spaceId }), 'LAST_OWNER', 'the last owner cannot leave a space with other members')
  await refused(t, A.request('space:set-member-role', { spaceId, publicKey: aKey, owner: false }), 'LAST_OWNER', 'nor step down')

  const bobTold = roleTold(B, spaceId, (m) => m.self && m.owner)
  await A.request('space:set-member-role', { spaceId, publicKey: bKey, owner: true })
  for (const peer of [A, B, C]) {
    await peer.until('space:member-roles', { spaceId }, (r) => roleOf(r, bKey) === 'owner', { ms: 60000 })
  }
  t.pass('all three read Bob as an owner')
  const told = await bobTold
  t.is(told.changedBy, aKey, 'Bob is told who made him an owner')
  t.is(told.changedByName, 'Alice', 'by name')
  await logged(B, 'membership.owner_received')
  t.pass('and it is in his Activity Log')

  const asJunior = await B.request('space:member-roles', { spaceId })
  t.ok(asJunior.viewerIsOwner)
  t.alike(entryOf(asJunior, aKey).removal, { block: 'senior', by: aKey }, 'the creator is above every other owner')
  await refused(t, B.request('space:remove-member', { spaceId, publicKey: aKey }), 'MEMBER_SENIOR', 'a junior owner does not remove a senior one')
  await refused(t, B.request('space:set-member-role', { spaceId, publicKey: aKey, owner: false }), 'MEMBER_SENIOR', 'nor demote them')

  const kinds = new Set((await A.request('audit:list', { limit: 50 })).entries.map((e) => e.kind))
  t.ok(kinds.has('membership.owner_granted'), 'the grant is in the Activity Log')

  // With a second owner the creator may go, and the space keeps an owner.
  t.alike((await A.request('space:member-roles', { spaceId })).leave, null)
  await A.request('space:leave', { spaceId })
  await C.until('space:member-roles', { spaceId }, (r) => r?.members.length === 2 && roleOf(r, bKey) === 'owner', { ms: 60000 })
  t.pass('after the creator left, Bob is still the owner Carol reads')
})

test('an owner takes the role back, steps down, and removes a member', { timeout: scaled(300000) }, async (t) => {
  const { A, B, C, spaceId, aKey, bKey, cKey } = await trio(t)

  await A.request('space:set-member-role', { spaceId, publicKey: bKey, owner: true })
  await B.until('space:member-roles', { spaceId }, (r) => r?.viewerIsOwner, { ms: 60000 })

  // Bob owns the space now, so he is told what the creator does about Carol; Carol is told herself.
  let bobTold = roleTold(B, spaceId, (m) => m.publicKey === cKey && m.owner)
  let carolTold = roleTold(C, spaceId, (m) => m.self && m.owner)
  await A.request('space:set-member-role', { spaceId, publicKey: cKey, owner: true })
  await C.until('space:member-roles', { spaceId }, (r) => r?.viewerIsOwner, { ms: 60000 })
  t.alike([(await bobTold).self, (await bobTold).changedBy, (await bobTold).displayName], [false, aKey, 'Carol'], 'the other owner is told who was made an owner, and by whom')
  t.is((await carolTold).changedBy, aKey, 'Carol is told she is an owner')
  bobTold = roleTold(B, spaceId, (m) => m.publicKey === cKey && !m.owner)
  carolTold = roleTold(C, spaceId, (m) => m.self && !m.owner)
  await A.request('space:set-member-role', { spaceId, publicKey: cKey, owner: false })
  await C.until('space:member-roles', { spaceId }, (r) => r && !r.viewerIsOwner, { ms: 60000 })
  t.is((await bobTold).changedBy, aKey, 'the other owner is told the role was taken back')
  t.is((await carolTold).changedBy, aKey, 'and so is Carol')
  t.pass('the creator took Carol\'s role back')
  for (const kind of ['member.owner_granted', 'member.owner_withdrawn']) await logged(B, kind)
  for (const kind of ['membership.owner_received', 'membership.owner_lost']) await logged(C, kind)
  t.pass('each of them has both changes in the Activity Log')

  const aliceTold = roleTold(A, spaceId, (m) => m.publicKey === bKey && !m.owner)
  await B.request('space:set-member-role', { spaceId, publicKey: bKey, owner: false })
  for (const peer of [A, C]) await peer.until('space:member-roles', { spaceId }, (r) => roleOf(r, bKey) === 'member', { ms: 60000 })
  t.pass('Bob stepped down, and the others read it')
  t.is((await aliceTold).changedBy, bKey, 'the creator is told Bob stepped down himself')
  await logged(A, 'member.stepped_down')

  await A.request('space:remove-member', { spaceId, publicKey: bKey })
  for (const peer of [A, C]) {
    await peer.until('space:member-roles', { spaceId }, (r) => r && !entryOf(r, bKey) && r.members.length === 2, { ms: 60000 })
  }
  t.pass('the creator and Carol no longer count Bob as a member')
  await refused(t, A.request('space:remove-member', { spaceId, publicKey: 'f'.repeat(64) }), 'NOT_A_MEMBER', 'a key that is no member is not removed')
  await refused(t, A.request('space:remove-member', { spaceId, publicKey: aKey }), 'INVALID_ARGUMENT', 'and an owner does not remove itself')

  const kinds = new Set((await A.request('audit:list', { limit: 50 })).entries.map((e) => e.kind))
  for (const kind of ['membership.owner_granted', 'membership.owner_withdrawn', 'membership.removed']) t.ok(kinds.has(kind), kind)
  const own = new Set((await B.request('audit:list', { limit: 50 })).entries.map((e) => e.kind))
  t.ok(own.has('membership.stepped_down'), 'membership.stepped_down')
})

test('a creator who comes back keeps what the members who stood in as owners did', { timeout: scaled(300000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const mk = (displayName, extra = {}) => launchPeer(t, { bootstrap, displayName, storage: idStore(t), downloads: mkTmpDir(t), flags: { ...flags(), ...extra } })
  // The creator leaves as a release that predates owners would: as the last owner, with members in the space.
  const [A, B, D] = [await mk('Alice', { testLegacyOwnerLeave: true }), await mk('Bob'), await mk('Dave')]
  const { spaceId } = await A.request('space:create', { name: 'Handover' })
  const aKey = (await A.request('profile:get')).personKey
  const bKey = await joinApproved(A, B, spaceId, await A.request('space:invite', { spaceId }))
  await A.request('space:leave', { spaceId })
  await B.until('space:member-roles', { spaceId }, (r) => r?.viewerIsOwner && r.members.length === 1, { ms: 60000 })
  t.pass('with the creator gone, Bob stands in as the owner')

  const dKey = await joinApproved(B, D, spaceId, await B.request('space:invite', { spaceId }))
  await B.until('space:member-roles', { spaceId }, (r) => r?.members.length === 2, { ms: 60000 })
  await B.request('space:remove-member', { spaceId, publicKey: dKey })
  await B.until('space:member-roles', { spaceId }, (r) => r?.members.length === 1, { ms: 60000 })
  t.pass('and removes Dave')

  await joinApproved(B, A, spaceId, await B.request('space:invite', { spaceId }))
  const kept = (r) => r?.viewerIsOwner && roleOf(r, bKey) === 'owner' && roleOf(r, aKey) === 'owner' && !entryOf(r, dKey) && r.members.length === 2
  await A.until('space:member-roles', { spaceId }, kept, { ms: 90000 })
  t.pass('back, the creator reads Bob as an owner and Dave as removed')
  await B.until('space:member-roles', { spaceId }, kept, { ms: 90000 })
  t.pass('and so does Bob')
})

// REGRESSION (FIX-794: demoting an owner who once stepped down dropped what they did as an owner since)
test('a removal by an owner who came back after stepping down stands when the role is taken and given again', { timeout: scaled(300000) }, async (t) => {
  const { A, B, spaceId, bKey, cKey } = await trio(t)
  const bobIs = (role) => (r) => roleOf(r, bKey) === role
  const setBob = (peer, owner) => peer.request('space:set-member-role', { spaceId, publicKey: bKey, owner })

  await setBob(A, true)
  await B.until('space:member-roles', { spaceId }, (r) => r?.viewerIsOwner, { ms: 60000 })
  await setBob(B, false)
  await A.until('space:member-roles', { spaceId }, bobIs('member'), { ms: 60000 })
  await setBob(A, true)
  await B.until('space:member-roles', { spaceId }, (r) => r?.viewerIsOwner, { ms: 60000 })
  t.pass('Bob stepped down and the creator made him an owner again')

  await B.request('space:remove-member', { spaceId, publicKey: cKey })
  for (const peer of [A, B]) await peer.until('space:member-roles', { spaceId }, (r) => r && !entryOf(r, cKey), { ms: 60000 })
  t.pass('Bob removed Carol')

  await setBob(A, false)
  for (const peer of [B, A]) {
    const roles = await peer.until('space:member-roles', { spaceId }, bobIs('member'), { ms: 60000 })
    t.absent(entryOf(roles, cKey), 'Carol stays removed when Bob is made a member')
  }
  await setBob(A, true)
  for (const peer of [B, A]) {
    const roles = await peer.until('space:member-roles', { spaceId }, bobIs('owner'), { ms: 60000 })
    t.absent(entryOf(roles, cKey), 'and when he is made an owner once more')
  }
})

test('REGRESSION (FIX-OWNER-RETURN): an owner who leaves and comes back has the old role withdrawn by the owner who gave it', { timeout: scaled(300000) }, async (t) => {
  const { A, B, C, spaceId, bKey, cKey } = await trio(t, { verbose: true })
  const setBob = (owner) => A.request('space:set-member-role', { spaceId, publicKey: bKey, owner })
  await setBob(true)
  await B.until('space:member-roles', { spaceId }, (r) => r?.viewerIsOwner, { ms: 60000 })
  await B.request('space:leave', { spaceId })
  await A.until('space:member-roles', { spaceId }, (r) => r && !entryOf(r, bKey), { ms: 60000 })

  await joinApproved(A, B, spaceId, await A.request('space:invite', { spaceId }))
  for (const peer of [A, B, C]) await peer.until('space:member-roles', { spaceId }, (r) => roleOf(r, bKey) === 'member', { ms: 60000 })
  await A.until('diagnostics:log-lines', {}, (r) => JSON.stringify(r).includes('old owner role withdrawn'), { ms: 60000 })
  t.pass('the creator\'s app withdraws the role by itself')

  await setBob(true)
  await B.until('space:member-roles', { spaceId }, (r) => r?.viewerIsOwner, { ms: 60000 })
  await B.request('space:remove-member', { spaceId, publicKey: cKey })
  await A.until('space:member-roles', { spaceId }, (r) => r && !entryOf(r, cKey), { ms: 60000 })
  t.pass('made an owner again, what he decides counts')
})
