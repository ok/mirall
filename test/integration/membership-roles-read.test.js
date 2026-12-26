import test from 'brittle'
import { freshPeer } from '../helpers/store.js'
import { makePeer, replicate, waitFor } from '../helpers/peer-bee.js'
import { getStore } from '../../src/shared/core/store.js'
import {
  getLocalPublicKeyHex, getProfileBee, markOwnMembership, clearOwnMembership, markApproval, markOwnerRole, markReadmission, peerBeeCut,
  capturePeerBee, heldLength, peerBeeLength, readMembershipRecord,
} from '../../src/shared/spaces/profile.js'
import { getRuntimeConfig, setRuntimeConfig } from '../../src/shared/core/runtime-config.js'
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

// The author's last write is announced and never delivered: what a member is left with when the author
// goes offline a moment too early.
test('REGRESSION (FIX-DENY-HELD): a record whose newest version is missing reads as far as it is held', async (t) => {
  await freshPeer(t)
  const prev = getRuntimeConfig()
  setRuntimeConfig({ ...prev, peerReadTimeoutMs: 500 })
  t.teardown(() => setRuntimeConfig(prev))
  const S = 'space-held-read'
  const joiner = '5'.repeat(64)
  const B = await memberPeer(t, S)
  await B.bee.put('approved/' + S + '/' + joiner, { ts: 1 })
  t.ok(await vouchArrived(B, S, joiner), 'the vouch replicated')
  t.ok((await capturePeerBee(B.key)).complete, 'and the log is here whole')
  const held = B.bee.core.length
  await B.bee.put('member/' + S, { active: false, ts: 2 })
  const local = getStore().get({ key: B.bee.core.key })
  t.teardown(() => local.close())
  await waitFor(async () => { await local.update({ wait: true }); return local.length === held + 1 })
  await B.store.close()
  await local.clear(held)
  t.is(heldLength(local), held, 'the last write is known of and not held')

  t.is(await readMembershipRecord(B.key, S), null, 'the newest version cannot be read')
  t.is(await readMembershipRecord(B.key, S, { sync: false }), null, 'nor can it locally')
  const rec = await readMembershipRecord(B.key, S, { sync: false, held: heldLength })
  t.alike(rec?.approvals, [joiner], 'the held part answers')
  t.is(rec.active, true, 'as the log stood there')
  const cut = await readMembershipRecord(B.key, S, { sync: false, held: heldLength, cuts: { all: { length: held + 1 } } })
  t.alike(cut?.approvals, [joiner], 'a cut past the held part does not reach outside it')
  t.is(await readMembershipRecord(B.key, S, { sync: false, held: () => 0 }), null, 'nothing held is no record')
})

test('the held part is not used while the newest version can be read', async (t) => {
  await freshPeer(t)
  const S = 'space-newest-read'
  const joiner = '6'.repeat(64)
  const B = await memberPeer(t, S)
  await B.bee.put('approved/' + S + '/' + joiner, { ts: 1 })
  t.ok(await vouchArrived(B, S, joiner))
  const rec = await readMembershipRecord(B.key, S, { held: () => 1 })
  t.alike(rec.approvals, [joiner])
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
  t.alike(out.removals.get(B.key), { by: me, standing: [{ by: me, seq: removalSeq, cut: { length: 3, fork: 0 } }] }, 'the walk names the removal to lift, with its cut')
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

// REGRESSION (FIX-3: letting a member back in a second time forgot the first removal it lifted)
test('a second readmission of a member carries what the first one lifted', async (t) => {
  await freshPeer(t)
  const S = 'space-readmit-twice'
  const me = getLocalPublicKeyHex()
  const member = 'a'.repeat(64)
  const other = 'b'.repeat(64)
  await markOwnMembership(S)
  await markReadmission(S, member, { lifts: [{ by: other, seq: 10, cut: { length: 5, fork: 0 } }], resume: { length: 25, fork: 0 } })
  const all = await markReadmission(S, member, { lifts: [{ by: me, seq: 40, cut: { length: 38, fork: 0 } }], resume: { length: 45, fork: 0 } })
  t.alike(all.map((l) => l.by + '@' + l.seq), [other + '@10', me + '@40'])

  const lifts = (await readMembershipRecord(me, S)).readmissions.get(member).lifts
  t.alike(lifts, [
    { by: other, seq: 10, cut: { length: 5, fork: 0 }, resume: { length: 25, fork: 0 } },
    { by: me, seq: 40, cut: { length: 38, fork: 0 }, resume: { length: 45, fork: 0 } },
  ], 'each with the stretch the member was out that time')
})

// REGRESSION (FIX-794: demoting an owner who once stepped down dropped what they did as an owner since)
test('a word on a role is written and read with the stretches it carries', async (t) => {
  await freshPeer(t)
  const S = 'space-role-stretches'
  const me = getLocalPublicKeyHex()
  const member = 'a'.repeat(64)
  const at = (length) => ({ length, fork: 0 })
  const gaps = [{ cut: at(8), resume: at(9) }, { cut: at(12), resume: at(14) }]
  await markOwnMembership(S)
  await markOwnerRole(S, member, 'owner', { over: 8, resume: at(14), gaps })
  const granted = (await getProfileBee().get('owner/' + S + '/' + member)).value
  t.alike([granted.over, granted.resume, granted.gaps], [8, at(14), gaps])
  await markOwnerRole(S, member, 'member', { cut: at(20), gaps })
  const word = (await readMembershipRecord(me, S)).roles.get(member)
  t.alike([word.role, word.cut, word.gaps], ['member', at(20), gaps], 'the demotion replaces the grant and still says them')
  await markOwnerRole(S, member, 'member', { cut: at(20) })
  t.absent('gaps' in (await getProfileBee().get('owner/' + S + '/' + member)).value, 'a word with nothing to carry names none')
})

// REGRESSION (FIX-8: a failed read of the member's log wrote a cut at length 0)
test('where a peer\'s log stands is measured or refused, never guessed', async (t) => {
  await freshPeer(t)
  const peer = await memberPeer(t, 'space-cut')
  await waitFor(async () => (await peerBeeCut(peer.key)).length > 0)
  t.is((await peerBeeCut(peer.key)).fork, 0)
  await t.exception(peerBeeCut('not a key'), 'a log that cannot be opened has no cut')
  t.is(await peerBeeLength('not a key'), 0, 'the length a scheduler polls still reads as none')
})
