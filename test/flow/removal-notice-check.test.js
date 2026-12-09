import test from 'brittle'
import crypto from 'crypto'
import path from 'path'
import Corestore from 'corestore'
import hcrypto from 'hypercore-crypto'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer } from '../helpers/peer.js'
import { rawPeer } from '../helpers/raw-peer.js'
import { mkTmpDir } from '../helpers/fixtures.js'
import { scaled } from '../helpers/timing.js'
import { joinAsMember, memberIdentity, topicFor } from '../helpers/raw-member.js'

// A removed member's app takes the space off only when the owners' own records show the removal.
// A member that refuses it lends those records on the refused socket; what a member merely says
// changes nothing.

const idStore = (t) => path.join(mkTmpDir(t), 'app-storage')
const seatOf = (t, bootstrap, displayName) => {
  const opts = { bootstrap, displayName, storage: idStore(t), downloads: mkTmpDir(t), flags: { identityKEK: crypto.randomBytes(32).toString('hex') } }
  return { launch: () => launchPeer(t, opts) }
}
const holds = (key) => (members) => members.some((m) => m.publicKey === key)
const listsSpace = (spaceId) => (spaces) => spaces.some((s) => s.spaceId === spaceId)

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

// REGRESSION (FIX-71: a member's word alone does not put us out of a space)
test('REGRESSION (FIX-71: a member that says an owner removed us is not believed without the owner\'s record)', { timeout: scaled(420000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const A = await seatOf(t, bootstrap, 'Alice').launch()
  const B = await seatOf(t, bootstrap, 'Bob').launch()
  const aKey = (await A.request('profile:get')).personKey
  const { spaceId } = await A.request('space:create', { name: 'Vault' })
  const bKey = await joinApproved(A, B, spaceId, await A.request('space:invite', { spaceId }))

  // A member of the space, hand-built so that it can say what no app would.
  const topic = await topicFor(A, spaceId)
  const store = new Corestore(mkTmpDir(t))
  t.teardown(() => store.close())
  const noise = hcrypto.keyPair()
  const me = await memberIdentity(store, noise.publicKey, spaceId)
  const liar = await rawPeer(t, { bootstrap, topicHex: topic, keyPair: noise, store })
  await liar.waitConnections(2)
  const topicRef = liar.nameSpace(topic)
  await joinAsMember(A, liar, me, spaceId, { type: 'handshake', profileKey: me.key, displayName: 'Mallory', topicRef, ...me.binding })
  for (const peer of [A, B]) await peer.until('space:member-roles', { spaceId }, (r) => [bKey, me.key].every((key) => holds(key)(r?.members ?? [])), { ms: 90000 })
  t.pass('control: Bob holds the liar as a member of the space')

  const put = B.waitFor('event:membership-removed', (m) => m.spaceId === spaceId, 15000)
  liar.send({ type: 'membership:removed', topicRef, profileKey: me.key, ...me.binding, by: aKey, removals: [{ by: aKey, seq: 3 }] })
  await t.exception(put, 'Bob\'s app does not take the space off')
  t.ok(listsSpace(spaceId)(await B.request('spaces:list')), 'Bob still has the space')
  t.alike(await B.request('spaces:removed'), [], 'and holds no notice of a removal')
  t.ok(holds(bKey)(await A.request('space:members', { spaceId })), 'Alice, who removed nobody, still holds Bob')
})

test('a member removed while away learns it from a member who did not remove them, with the owner offline', { timeout: scaled(420000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const seats = { A: seatOf(t, bootstrap, 'Alice'), B: seatOf(t, bootstrap, 'Bob'), C: seatOf(t, bootstrap, 'Carol') }
  const [A, B, C] = [await seats.A.launch(), await seats.B.launch(), await seats.C.launch()]
  const aKey = (await A.request('profile:get')).personKey
  const { spaceId } = await A.request('space:create', { name: 'Vault' })
  const invite = await A.request('space:invite', { spaceId })
  const bKey = await joinApproved(A, B, spaceId, invite)
  await joinApproved(A, C, spaceId, invite)
  for (const peer of [A, B, C]) await peer.until('space:member-roles', { spaceId }, (r) => r?.members.length === 3, { ms: 60000 })

  B.kill()
  await A.request('space:remove-member', { spaceId, publicKey: bKey })
  for (const peer of [A, C]) await peer.until('space:members', { spaceId }, (members) => !holds(bKey)(members), { ms: 60000 })
  // The owner who removed Bob is gone: only Carol, who holds a copy of Alice's record, is there.
  A.kill()

  const B2 = await seats.B.launch()
  await B2.until('spaces:removed', {}, (list) => list.some((n) => n.spaceId === spaceId), { ms: 120000 })
  await B2.until('spaces:list', {}, (spaces) => !listsSpace(spaceId)(spaces), { ms: 60000 })
  const [notice] = await B2.request('spaces:removed')
  t.is(notice.removedBy?.publicKey, aKey, 'Bob\'s app found Alice\'s removal in her record, which Carol lent it')
  t.absent(holds(bKey)(await C.request('space:members', { spaceId })), 'and his return put him on nobody\'s roster')
})
