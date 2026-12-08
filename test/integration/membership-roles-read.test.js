import test from 'brittle'
import { freshPeer } from '../helpers/store.js'
import { makePeer, replicate, waitFor } from '../helpers/peer-bee.js'
import { getStore } from '../../src/shared/core/store.js'
import {
  getLocalPublicKeyHex, getProfileBee, markOwnMembership, clearOwnMembership, markApproval, readMembershipRecord,
} from '../../src/shared/spaces/profile.js'
import { deriveMemberSet } from '../../src/shared/spaces/member-view.js'

const sorted = (set) => [...set].sort()

// A peer whose profile holds a member record, replicated into the local store.
async function memberPeer(t, spaceId) {
  const peer = await makePeer(t)
  await peer.bee.put('member/' + spaceId, { active: true, ts: 1 })
  replicate(getStore(), peer.store, t)
  return peer
}

// A read pulls the head, so the newest write showing up means the log reached us that far.
const vouchArrived = (peer, spaceId, joiner) =>
  waitFor(async () => (await readMembershipRecord(peer.key, spaceId))?.approvals.includes(joiner))

test('the reader returns owner statements with the positions they were written at', async (t) => {
  await freshPeer(t)
  const S = 'space-roles-read'
  const me = getLocalPublicKeyHex()
  const target = 'a'.repeat(64)
  await markOwnMembership(S)
  await getProfileBee().put('owner/' + S + '/' + target, { role: 'owner', joining: 'j1', ts: 1 })
  await getProfileBee().put('removed/' + S + '/' + target, { cut: { length: 7, fork: 0 }, ts: 2 })
  await getProfileBee().put('owner/' + S + '/not-a-key', { role: 'owner' })
  await getProfileBee().put('owner/other-space/' + target, { role: 'owner' })

  const rec = await readMembershipRecord(me, S)
  t.alike([...rec.roles.keys()], [target], 'this space only, and only well-formed keys')
  t.is(rec.roles.get(target).role, 'owner')
  t.is(rec.roles.get(target).joining, 'j1')
  t.alike(rec.removals.get(target).cut, { length: 7, fork: 0 })
  t.ok(rec.removals.get(target).seq > rec.roles.get(target).seq, 'each statement keeps its place in the log')
  t.is(rec.fork, 0)
})

test('a record read at a cut holds nothing written, changed or deleted after it', async (t) => {
  await freshPeer(t)
  const S = 'space-cut-read'
  const early = '1'.repeat(64)
  const late = '2'.repeat(64)
  const B = await memberPeer(t, S)
  await B.bee.put('approved/' + S + '/' + early, { ts: 1 })
  const length = B.bee.core.length
  await B.bee.del('approved/' + S + '/' + early)
  await B.bee.put('member/' + S, { active: false, ts: 3 })
  await B.bee.put('approved/' + S + '/' + late, { ts: 2 })
  t.ok(await vouchArrived(B, S, late), 'the whole log replicated')

  const head = await readMembershipRecord(B.key, S)
  t.alike(head.approvals, [late])
  t.is(head.active, false)

  const atCut = await readMembershipRecord(B.key, S, { cuts: { all: { length } } })
  t.alike(atCut.approvals, [early], 'the vouch deleted after the cut is back, the later one is gone')
  t.is(atCut.active, true, 'and so is the member record as it stood')
  t.ok(atCut.approvalSeqs.get(early) < length)
})

test('an owner cut reads only the owner statements at the cut', async (t) => {
  await freshPeer(t)
  const S = 'space-owner-cut'
  const target = '3'.repeat(64)
  const joiner = '4'.repeat(64)
  const B = await memberPeer(t, S)
  const length = B.bee.core.length
  await B.bee.put('removed/' + S + '/' + target, { cut: { length: 1, fork: 0 } })
  await B.bee.put('approved/' + S + '/' + joiner, { ts: 1 })
  t.ok(await vouchArrived(B, S, joiner), 'the whole log replicated')

  const rec = await readMembershipRecord(B.key, S, { cuts: { owner: { length } } })
  t.is(rec.removals.size, 0, 'the removal written after the demotion is not read')
  t.alike(rec.approvals, [joiner], 'a demoted owner still vouches as a member')
})

test('the walk over real profiles drops a removed member and what they vouched for past the cut', async (t) => {
  await freshPeer(t)
  const S = 'space-removal-walk'
  const me = getLocalPublicKeyHex()
  await markOwnMembership(S)

  const B = await memberPeer(t, S)
  const early = await memberPeer(t, S)
  const late = await memberPeer(t, S)
  await B.bee.put('approved/' + S + '/' + early.key, { ts: 1 })
  const length = B.bee.core.length
  await B.bee.del('approved/' + S + '/' + early.key)
  await B.bee.put('approved/' + S + '/' + late.key, { ts: 2 })
  await markApproval(S, B.key)
  await getProfileBee().put('removed/' + S + '/' + B.key, { cut: { length, fork: 0 }, ts: 3 })
  t.ok(await vouchArrived(B, S, late.key), 'the removed member’s log replicated')
  t.ok(await waitFor(async () => (await readMembershipRecord(early.key, S))?.active), 'and the earlier joiner’s')

  const { members, removed, considered } = await deriveMemberSet({
    creatorKey: me,
    selfKey: me,
    readRecord: (key, cuts) => readMembershipRecord(key, S, { cuts }),
  })
  t.alike(sorted(removed), [B.key])
  t.alike(sorted(members), [early.key, me].sort(), 'the member vouched for before the cut stays')
  t.absent(considered.has(late.key), 'the one vouched for after it is never fetched')
})

test('the walk over real profiles brings a readmitted member back, and counts who applies removals', async (t) => {
  await freshPeer(t)
  const S = 'space-readmission-walk'
  const me = getLocalPublicKeyHex()
  await markOwnMembership(S)

  const B = await memberPeer(t, S)
  const during = await memberPeer(t, S)
  await markApproval(S, B.key)
  const length = B.bee.core.length
  await getProfileBee().put('removed/' + S + '/' + B.key, { cut: { length, fork: 0 }, ts: 3 })
  const removalSeq = (await getProfileBee().get('removed/' + S + '/' + B.key)).seq
  await B.bee.put('approved/' + S + '/' + during.key, { ts: 2 })
  await B.bee.put('caps/roles-v1', true)
  t.ok(await vouchArrived(B, S, during.key), 'the removed member’s log replicated')
  const walk = () => deriveMemberSet({ creatorKey: me, selfKey: me, readRecord: (key, cuts) => readMembershipRecord(key, S, { cuts }) })

  const out = await walk()
  t.alike(sorted(out.removed), [B.key])
  t.alike(out.removals.get(B.key), { by: me, standing: [{ by: me, seq: removalSeq }] }, 'the walk names the removal to lift')
  t.absent(out.approved.has(B.key))

  await getProfileBee().put('readmitted/' + S + '/' + B.key, { lifts: [{ by: me, seq: removalSeq }], resume: { length: B.bee.core.length, fork: 0 }, ts: 4 })
  const back = await walk()
  t.alike(sorted(back.removed), [])
  t.alike(sorted(back.members), [B.key, me].sort(), 'back, without the peer vouched for while removed')
  t.ok(back.enforcing.has(B.key), 'B published the capability, so it counts as applying removals')
})

test('the walk over real profiles makes every member an owner once the creator has left', async (t) => {
  await freshPeer(t)
  const S = 'space-ownerless-walk'
  const me = getLocalPublicKeyHex()
  await markOwnMembership(S)
  const B = await memberPeer(t, S)
  const E = await memberPeer(t, S)
  await B.bee.put('approved/' + S + '/' + E.key, { ts: 1 })
  await markApproval(S, B.key)
  t.ok(await vouchArrived(B, S, E.key), 'the member’s log replicated')
  t.ok(await waitFor(async () => (await readMembershipRecord(E.key, S))?.active), 'and the one they let in')
  const walk = () => deriveMemberSet({
    creatorKey: me,
    selfKey: me,
    readRecord: (key, cuts) => readMembershipRecord(key, S, { cuts }),
  })

  t.alike(sorted((await walk()).owners), [me], 'the creator alone while they are in the space')

  await clearOwnMembership(S)
  const { members, owners } = await walk()
  t.alike(sorted(members), [B.key, E.key].sort())
  t.alike(sorted(owners), [B.key, E.key].sort())
})
