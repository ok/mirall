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
import { waitFor } from '../helpers/poll.js'
import { blockAt, joinAsMember, memberIdentity, mirrorOf, sharedFolder, topicFor } from '../helpers/raw-member.js'

// A removal in a space that also holds a member on an older release. That member replicates its
// whole store on every socket, knows no removal frame and announces no roles, which the hand-built
// peer does as well. Removed itself while another space keeps its socket open, it is the last case
// of replication-gate.test.js.

const idStore = (t) => path.join(mkTmpDir(t), 'app-storage')
const worker = (t, bootstrap, displayName) => launchPeer(t, {
  bootstrap, displayName, storage: idStore(t), downloads: mkTmpDir(t), flags: { identityKEK: crypto.randomBytes(32).toString('hex') },
})

// The older member: its own store, its identity for the space, and its peer on the space's topic.
async function olderMember(t, bootstrap, A, spaceId) {
  const topic = await topicFor(A, spaceId)
  const store = new Corestore(mkTmpDir(t))
  t.teardown(() => store.close())
  const noise = hcrypto.keyPair()
  const me = await memberIdentity(store, noise.publicKey, spaceId)
  const peer = await rawPeer(t, { bootstrap, topicHex: topic, keyPair: noise, store })
  await peer.waitConnected()
  const handshake = () => ({ type: 'handshake', profileKey: me.key, displayName: 'Olga', topicRef: peer.nameSpace(topic), ...me.binding })
  await joinAsMember(A, peer, me, spaceId, handshake())
  return { store, me, peer, handshake }
}

const holds = (key) => (members) => members.some((m) => m.publicKey === key)

test('removing a current member leaves a member on an older release served', { timeout: scaled(420000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const A = await worker(t, bootstrap, 'Alice')
  const B = await worker(t, bootstrap, 'Bob')
  const { spaceId } = await A.request('space:create', { name: 'Vault' })
  const folder = await sharedFolder(t, A, spaceId)

  const bKey = (await B.request('profile:get')).personKey
  const asked = A.waitFor('event:member-join-request', (m) => m.spaceId === spaceId && m.publicKey === bKey)
  await B.request('space:join', { inviteCode: await A.request('space:invite', { spaceId }) })
  await asked
  const granted = B.waitFor('event:membership-granted', (m) => m.spaceId === spaceId, 120000)
  await A.request('space:approve-member', { spaceId, publicKey: bKey })
  await granted

  const older = await olderMember(t, bootstrap, A, spaceId)
  const mirror = await mirrorOf(older.store, folder.catalogKey)
  t.ok(await blockAt(mirror, 0, 20000), 'control: the older member reads the space\'s file list from Alice')

  // An owner can remove only once the space's roles have been read with everyone in them.
  const rostered = (r) => [bKey, older.me.key].every((key) => holds(key)(r?.members ?? []))
  for (const peer of [A, B]) await peer.until('space:member-roles', { spaceId }, rostered, { ms: 60000 })
  const told = B.waitFor('event:membership-removed', (m) => m.spaceId === spaceId, 60000)
  await A.request('space:remove-member', { spaceId, publicKey: bKey })
  await told
  await A.until('space:members', { spaceId }, (members) => !holds(bKey)(members), { ms: 60000 })
  t.ok(holds(older.me.key)(await A.request('space:members', { spaceId })), 'the older member is still a member for Alice')

  const before = mirror.length
  await sharedFolder(t, A, spaceId, 'Later')
  await waitFor(() => mirror.length > before, 60000, { label: 'the older member\'s copy of the file list grows' })
  t.pass('and still receives what she shares after the removal')
})

test('a removed member on an older release is refused when it dials again, and gets no more than the records of its removal', { timeout: scaled(420000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const A = await worker(t, bootstrap, 'Alice')
  const aKey = (await A.request('profile:get')).personKey
  const { spaceId } = await A.request('space:create', { name: 'Vault' })
  const folder = await sharedFolder(t, A, spaceId)

  const older = await olderMember(t, bootstrap, A, spaceId)
  const mirror = await mirrorOf(older.store, folder.catalogKey)
  const profile = await mirrorOf(older.store, aKey)
  t.ok(await blockAt(mirror, 0, 20000), 'control: the older member reads the space\'s file list')
  t.ok(await blockAt(profile, 0, 20000), 'control: and Alice\'s profile')
  // Both as they stand before the removal: every block Alice wrote so far has arrived.
  await new Promise((resolve) => setTimeout(resolve, scaled(3000)))

  await A.request('space:remove-member', { spaceId, publicKey: older.me.key })
  await A.until('space:members', { spaceId }, (members) => !holds(older.me.key)(members), { ms: 60000 })
  await waitFor(() => older.peer.openSockets() === 0, 30000, { label: 'Alice ends the socket that carried only the removed member' })
  t.pass('its socket, which carried nothing else, is closed')
  const listAtRemoval = mirror.length

  // It takes no notice of the removal: it dials again and says it is a member, as before.
  await waitFor(() => older.peer.openSockets() > 0, 60000, { label: 'the removed member reconnects' })
  const seen = older.peer.frames.filter((m) => m.type === 'membership:removed')
  const readmitted = A.waitFor('event:member-joined', (m) => m.member?.publicKey === older.me.key, 8000)
  older.peer.send(older.handshake())
  await t.exception(readmitted, 'its handshake is not admitted')
  const notice = await older.peer.waitFrame((m) => m.type === 'membership:removed' && !seen.includes(m), scaled(20000))
  t.is(notice.by, aKey, 'and it is told again that Alice removed it')
  t.ok(notice.records.includes(aKey), 'with Alice\'s profile lent to it, where her removal is written')

  // The profiles that show a removal are lent a few times and no more, however often it asks.
  const lendsNothing = (m) => m.type === 'membership:removed' && Array.isArray(m.records) && m.records.length === 0
  const asking = setInterval(() => older.peer.send(older.handshake()), 2000)
  t.teardown(() => clearInterval(asking))
  await older.peer.waitFrame(lendsNothing, scaled(180000))
  const loans = older.peer.frames.filter((m) => m.type === 'membership:removed' && m.records?.length > 0).length - seen.filter((m) => m.records?.length > 0).length
  t.ok(loans >= 1 && loans <= 3, 'it was lent the profiles ' + loans + ' time(s) before that')
  // The last loan runs out on its own; it is not longer than this.
  await new Promise((resolve) => setTimeout(resolve, 32000))
  const profileAfterLoans = profile.length

  await sharedFolder(t, A, spaceId, 'Later')
  await A.request('profile:set', { displayName: 'Alice 2' })
  t.is(await blockAt(mirror, listAtRemoval, 8000), null, 'no block of the file list written after the removal reaches it')
  t.is(mirror.length, listAtRemoval, 'nor its new length')
  t.is(await blockAt(profile, profileAfterLoans, 8000), null, 'and, the loans used up, nothing more of Alice\'s profile')
  clearInterval(asking)
})
