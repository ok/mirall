import test from 'brittle'
import crypto from 'crypto'
import path from 'path'
import b4a from 'b4a'
import Corestore from 'corestore'
import Hyperbee from 'hyperbee'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer, connectInSpaceWithApproval, waitForWorkerExit } from '../helpers/peer.js'
import { rawPeer } from '../helpers/raw-peer.js'
import { boundSender } from '../helpers/identity-binding.js'
import { mkTmpDir } from '../helpers/fixtures.js'
import { scaled } from '../helpers/timing.js'
import { until } from '../helpers/poll.js'
import { decodeInvite, encodeInvite } from '../../src/shared/contract/invite-envelope.js'
import { deriveTopicRef } from '../../src/shared/network/handshake-guard.js'
import { sealSck } from '../../src/shared/spaces/sck-seal.js'

const hex = () => crypto.randomBytes(32).toString('hex')
const idStore = (t) => path.join(mkTmpDir(t), 'app-storage')
const bindFlags = () => ({ identityKEK: hex() })
const peer = (t, bootstrap, displayName, flags = bindFlags()) =>
  launchPeer(t, { bootstrap, displayName, storage: idStore(t), downloads: mkTmpDir(t), flags })

const lists = async (p, spaceId, key) => (await p.request('space:pending-requests', { spaceId })).some((r) => r.publicKey === key)
const spaceOf = async (p, spaceId) => (await p.request('spaces:list')).find((s) => s.spaceId === spaceId)

test('REGRESSION (MIR-48: a stranger\'s cancel tombstoned a pending joiner)', { timeout: scaled(220000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const A = await peer(t, bootstrap, 'Alice')
  const { spaceId } = await A.request('space:create', { name: 'Topic only' })
  const topic = decodeInvite(await A.request('space:invite', { spaceId })).topic

  const atk = await rawPeer(t, { bootstrap, topicHex: topic })
  await atk.waitConnected()
  const topicRef = deriveTopicRef(topic, atk.keyPair.publicKey)
  const joiner = boundSender({ noise: atk.keyPair })
  const stranger = boundSender({ noise: atk.keyPair })
  const knock = () => atk.send({ type: 'membership:request', displayName: 'Jo', topicRef, inviteId: null, ...joiner.fields })
  const cancel = (fields) => ({ type: 'membership:cancel', topicRef, joinerKey: joiner.profileKey, ...fields })

  const knocked = A.waitFor('event:member-join-request', (m) => m.publicKey === joiner.profileKey)
  knock()
  await knocked
  t.ok(await lists(A, spaceId, joiner.profileKey), 'A shows the joiner')

  atk.send(cancel(stranger.fields))
  atk.send(cancel({}))
  await t.exception(atk.waitFrame((m) => m.type === 'membership:cancel-ack', scaled(8000)), /no matching frame/, 'neither cancel is acked')
  t.ok(await lists(A, spaceId, joiner.profileKey), 'the banner stays')

  knock()
  await t.exception(atk.waitFrame((m) => m.type === 'membership:deny', scaled(8000)), /no matching frame/, 'the next knock is reviewed, not answered with a replayed deny')
  t.ok(await lists(A, spaceId, joiner.profileKey), 'and still listed')

  atk.send(cancel(joiner.fields))
  const ack = await atk.waitFrame((m) => m.type === 'membership:cancel-ack', scaled(15000))
  t.is(ack.applied, true, 'the joiner\'s own cancel is applied and acked')
  t.ok(await until(async () => !(await lists(A, spaceId, joiner.profileKey)), 15000, { interval: 250 }), 'and the banner clears')
})

// A pending joiner B on an invite naming an inviter and a creator; the raw peer holds the inviter's
// identity and a stranger's on the same socket.
async function pendingJoiner(t, flags, { topic = hex(), creator = hex(), store = null, inviter = null } = {}) {
  const bootstrap = await localTestnet(t)
  const B = await peer(t, bootstrap, 'Bob', flags)
  const atk = await rawPeer(t, { bootstrap, topicHex: topic, store })
  const owner = boundSender({ ...inviter, noise: atk.keyPair })
  const stranger = boundSender({ noise: atk.keyPair })
  const spaceId = topic.slice(0, 16)
  await B.request('space:join', { inviteCode: encodeInvite({ topic, creator, owner: owner.profileKey, ownerName: 'Olga', schemaVersion: 2 }) })
  await atk.waitConnected()
  const topicRef = atk.nameSpace(topic)
  const request = await atk.waitFrame((m) => m.type === 'membership:request' && m.topicRef === deriveTopicRef(topic, atk.remotePublicKey()), scaled(20000))
  const deny = (fields) => atk.send({ type: 'membership:deny', topicRef, ...fields })
  const sckSealed = () => b4a.toString(sealSck(crypto.randomBytes(32), b4a.from(request.signerKey, 'hex')), 'hex')
  const grant = ({ profileKey, ...binding }) => atk.send({ type: 'membership:grant', topicRef, sckSealed: sckSealed(), creator, granterKey: profileKey, ...binding })
  return { bootstrap, B, atk, spaceId, owner, stranger, deny, grant, joinerKey: request.profileKey }
}

// A creator roster the raw peer serves: it approves a key nobody serves, so the joiner's fold walk
// waits a full read budget on that key.
async function stalledRoster(store, spaceId) {
  const core = store.get({ name: 'creator' })
  await core.ready()
  const bee = new Hyperbee(core, { keyEncoding: 'utf-8', valueEncoding: 'json' })
  await bee.put('caps/membership-manifest', true)
  await bee.put('member/' + spaceId, { active: true, ts: Date.now() })
  await bee.put('approved/' + spaceId + '/' + hex(), { ts: Date.now() })
  return b4a.toString(core.key, 'hex')
}

test('REGRESSION (MIR-48: vetting a stranger\'s deny served the joiner\'s own profile core to it)', { timeout: scaled(180000) }, async (t) => {
  const store = new Corestore(mkTmpDir(t))
  t.teardown(() => store.close())
  const topic = hex()
  const creator = await stalledRoster(store, topic.slice(0, 16))
  const { B, atk, spaceId, stranger, deny, joinerKey } = await pendingJoiner(t, bindFlags(), { topic, creator, store })

  const own = store.get({ key: b4a.from(joinerKey, 'hex') })
  await own.ready()
  const served = own.get(0, { timeout: scaled(30000) }).then(() => true, () => false)
  deny({ ...stranger.fields, rosterPath: [creator, joinerKey, stranger.profileKey] })
  t.ok(await until(() => B.readStderr().includes('rejected membership:deny'), 60000, { interval: 250 }), 'the deny and the chain it forged were vetted and refused')
  t.ok(await until(() => atk.closedSockets() > 0, 15000, { interval: 100 }), 'the walk ended by closing the stranger\'s socket')
  t.absent(await served, 'the stranger read no block of the joiner\'s profile core meanwhile')
  t.is((await spaceOf(B, spaceId))?.status, 'pending', 'B keeps its pending space')
})

test('REGRESSION (FIX-553: vetting a stranger\'s grant served the joiner\'s own profile core to it)', { timeout: scaled(180000) }, async (t) => {
  const store = new Corestore(mkTmpDir(t))
  t.teardown(() => store.close())
  const topic = hex()
  const creator = await stalledRoster(store, topic.slice(0, 16))
  const { B, atk, spaceId, stranger, grant, joinerKey } = await pendingJoiner(t, bindFlags(), { topic, creator, store })

  const own = store.get({ key: b4a.from(joinerKey, 'hex') })
  await own.ready()
  const served = own.get(0).then(() => true, () => false)
  grant(stranger.fields)
  t.ok(await until(() => B.readStderr().includes('granter is not the inviter'), 60000, { interval: 250 }), 'the grant was vetted against the stalled roster and refused')
  t.ok(await until(() => atk.closedSockets() > 0, 15000, { interval: 100 }), 'the walk ended by closing the stranger\'s socket')
  await own.close()
  const read = await served
  t.comment('observed: stranger read block 0 of the joiner\'s profile core = ' + read)
  t.absent(read, 'the stranger read no block of the joiner\'s profile core meanwhile')
  t.is((await spaceOf(B, spaceId))?.status, 'pending', 'B keeps its pending space')
})

test('REGRESSION (MIR-48: a stranger\'s deny discarded a pending joiner)', { timeout: scaled(180000) }, async (t) => {
  const { B, spaceId, owner, stranger, deny } = await pendingJoiner(t, bindFlags())
  const discarded = B.waitFor('event:membership-denied', (m) => m.spaceId === spaceId, 90000)
  let denied = false
  discarded.then(() => { denied = true }, () => {})

  deny(stranger.fields)
  deny({})
  const refused = await until(() => B.readStderr().split('rejected membership:deny').length > 2, 30000, { interval: 250 })
  t.ok(refused, 'B logged both refusals')
  t.is((await spaceOf(B, spaceId))?.status, 'pending', 'B keeps its pending space')
  t.absent(denied, 'and was not told it was denied')

  deny(owner.fields)
  await discarded
  t.absent(await spaceOf(B, spaceId), 'the inviter\'s deny discards the pending space')
})

// Alice, the inviter and creator, is offline when Carol denies, so the only deny Bob can act on is
// Carol's.
test('REGRESSION (MIR-48: a co-member\'s deny was refused once senders were vetted)', { timeout: scaled(300000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const A = await peer(t, bootstrap, 'Alice')
  const C = await peer(t, bootstrap, 'Carol')
  const B = await peer(t, bootstrap, 'Bob')
  const spaceId = await connectInSpaceWithApproval(t, A, C)
  const bKey = (await B.request('profile:get')).personKey

  const aSees = A.waitFor('event:member-join-request', (m) => m.spaceId === spaceId && m.publicKey === bKey, 120000)
  await B.request('space:join', { inviteCode: await A.request('space:invite', { spaceId }) })
  await aSees
  await C.until('space:pending-requests', { spaceId }, (r) => r.some((x) => x.publicKey === bKey), { ms: 60000 })

  const aPid = A.sidecar?._process?.pid
  A.kill()
  if (aPid) await waitForWorkerExit(aPid, 5000)

  const discarded = B.waitFor('event:membership-denied', (m) => m.spaceId === spaceId, 60000)
  t.alike(await C.request('space:deny-member', { spaceId, publicKey: bKey }), { outcome: 'denied' }, 'Carol denies')
  await discarded
  t.pass('Bob accepted a deny from a member that is neither the inviter nor the creator')
})

// Two stores on one stream, until the returned function ends it.
function link(from, to) {
  const a = from.replicate(true)
  const b = to.replicate(false)
  for (const stream of [a, b]) stream.on('error', () => {})
  a.pipe(b).pipe(a)
  return () => { a.destroy(); b.destroy() }
}

// Alice, the creator, writes once more and is gone before the write itself reaches Carol, who then
// knows of a version of Alice's record that nobody online can read. The approval that makes Carol a
// member is in the part she holds. The raw peer is Alice, serving a copy that lacks that last write.
test('REGRESSION (FIX-DENY-HELD: a co-member\'s deny was refused while the creator\'s last write was missing)', { timeout: scaled(180000) }, async (t) => {
  const author = new Corestore(mkTmpDir(t))
  const store = new Corestore(mkTmpDir(t))
  t.teardown(() => Promise.all([author.close(), store.close()]))
  const topic = hex()
  const own = author.get({ name: 'creator' })
  await own.ready()
  const bee = new Hyperbee(own, { keyEncoding: 'utf-8', valueEncoding: 'json' })
  const creator = b4a.toString(own.key, 'hex')
  const served = store.get({ key: own.key })
  await served.ready()
  const inviter = { signer: own.keyPair, namespace: own.manifest.signers[0].namespace }
  const { bootstrap, B: C, atk: alice, spaceId, owner, grant, joinerKey: cKey } = await pendingJoiner(t, bindFlags(), { topic, creator, store, inviter })
  t.is(owner.profileKey, creator, 'the raw peer speaks as the creator')

  await bee.put('caps/membership-manifest', true)
  await bee.put('member/' + spaceId, { active: true, ts: Date.now() })
  await bee.put('approved/' + spaceId + '/' + cKey, { ts: Date.now() })
  const held = own.length
  const unlink = link(author, store)
  const servedKnows = (length) => until(async () => { await served.update({ wait: true }); return served.length === length }, 15000, { interval: 50 })
  t.ok(await servedKnows(held), 'Alice serves her record')
  await served.download({ start: 0, end: held }).done()
  const granted = C.waitFor('event:membership-granted', (m) => m.spaceId === spaceId, 60000)
  grant(owner.fields)
  await granted
  const carol = () => served.peers.find((p) => b4a.equals(p.stream.remotePublicKey ?? b4a.alloc(0), alice.remotePublicKey()))
  t.ok(await until(() => carol()?.remoteContiguousLength === held, 30000, { interval: 50 }), 'Carol holds it whole')

  await bee.put('avatar', 'new')
  t.ok(await servedKnows(own.length), 'Alice announces one more write')
  t.ok(await until(() => carol()?.remoteLength === own.length, 30000, { interval: 50 }), 'Carol knows of it')
  t.is(carol().remoteContiguousLength, held, 'and does not have it')
  unlink()
  await alice.leave()

  const B = await peer(t, bootstrap, 'Bob')
  const bKey = (await B.request('profile:get')).personKey
  await B.request('space:join', { inviteCode: encodeInvite({ topic, creator, owner: creator, ownerName: 'Alice', schemaVersion: 2 }) })
  await C.until('space:pending-requests', { spaceId }, (r) => r.some((x) => x.publicKey === bKey), { ms: 60000 })
  const discarded = B.waitFor('event:membership-denied', (m) => m.spaceId === spaceId, 60000)
  t.alike(await C.request('space:deny-member', { spaceId, publicKey: bKey }), { outcome: 'denied' }, 'Carol denies')
  await discarded
  t.absent(await spaceOf(B, spaceId), 'Bob accepted it and discarded the pending space')
})

// Carol denies Bob while he is offline, and Alice, the inviter and creator, is gone before he
// reconnects, so the only deny he can act on is the one Carol replays to his knock.
test('REGRESSION (MIR-48: a co-member\'s replayed deny was refused once senders were vetted)', { timeout: scaled(360000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const A = await peer(t, bootstrap, 'Alice')
  const C = await peer(t, bootstrap, 'Carol')
  const bOpts = { bootstrap, displayName: 'Bob', storage: idStore(t), downloads: mkTmpDir(t), flags: bindFlags() }
  let B = await launchPeer(t, bOpts)
  const spaceId = await connectInSpaceWithApproval(t, A, C)
  const bKey = (await B.request('profile:get')).personKey

  const aSees = A.waitFor('event:member-join-request', (m) => m.spaceId === spaceId && m.publicKey === bKey, 120000)
  await B.request('space:join', { inviteCode: await A.request('space:invite', { spaceId }) })
  await aSees
  await C.until('space:pending-requests', { spaceId }, (r) => r.some((x) => x.publicKey === bKey), { ms: 60000 })

  const stop = async (p) => {
    const pid = p.sidecar?._process?.pid
    p.kill()
    if (pid) await waitForWorkerExit(pid, 5000)
  }
  await stop(B)
  t.alike(await C.request('space:deny-member', { spaceId, publicKey: bKey }), { outcome: 'denied' }, 'Carol denies Bob while he is offline')
  await stop(A)

  B = await launchPeer(t, bOpts)
  await B.waitFor('event:membership-denied', (m) => m.spaceId === spaceId, 120000)
  t.pass('Bob accepted the deny Carol replayed to his knock')
  t.absent(await spaceOf(B, spaceId), 'and discarded the pending space')
})

// Approve and deny accept only the lowercase spelling of a profileKey, so a knock under any other
// spelling must never be listed.
test('REGRESSION (MIR-49: a knock under a non-canonical key is never listed)', { timeout: scaled(180000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const A = await peer(t, bootstrap, 'Alice', { identityKEK: hex() })
  const { spaceId } = await A.request('space:create', { name: 'Case' })
  const topic = decodeInvite(await A.request('space:invite', { spaceId })).topic

  const atk = await rawPeer(t, { bootstrap, topicHex: topic })
  await atk.waitConnected()
  const topicRef = deriveTopicRef(topic, atk.keyPair.publicKey)
  const joiner = boundSender({ noise: atk.keyPair })
  const upper = joiner.profileKey.toUpperCase()
  const knock = (profileKey) => atk.send({ type: 'membership:request', displayName: 'Jo', topicRef, inviteId: null, ...joiner.fields, profileKey })

  knock(upper)
  const knocked = A.waitFor('event:member-join-request', (m) => m.publicKey === joiner.profileKey)
  knock(joiner.profileKey)
  await knocked
  t.ok(await lists(A, spaceId, joiner.profileKey), 'the canonical knock on the same socket is listed')
  t.absent(await lists(A, spaceId, upper), 'the uppercase knock before it is not')
})

// A joiner on 1.11 withdraws its request with a cancel that names no sender. The member drops it, so
// that joiner's request stays listed until a member denies or approves it.
async function unnamedCancel(t, bootstrap) {
  const A = await peer(t, bootstrap, 'Alice')
  const { spaceId } = await A.request('space:create', { name: 'Older joiner' })
  const topic = decodeInvite(await A.request('space:invite', { spaceId })).topic
  const atk = await rawPeer(t, { bootstrap, topicHex: topic })
  await atk.waitConnected()
  const topicRef = deriveTopicRef(topic, atk.keyPair.publicKey)
  const joiner = boundSender({ noise: atk.keyPair })

  const knocked = A.waitFor('event:member-join-request', (m) => m.publicKey === joiner.profileKey)
  atk.send({ type: 'membership:request', displayName: 'Jo', topicRef, inviteId: null, ...joiner.fields })
  await knocked
  t.ok(await lists(A, spaceId, joiner.profileKey), 'the joiner is listed')
  atk.send({ type: 'membership:cancel', topicRef, joinerKey: joiner.profileKey })
  const ack = await atk.waitFrame((m) => m.type === 'membership:cancel-ack', scaled(8000)).catch(() => null)
  const listed = () => lists(A, spaceId, joiner.profileKey)
  return { ack, listed }
}

test('REGRESSION (MIR-48: a cancel that names no sender was honoured): a joiner\'s cancel that names no sender is refused and its request stays listed', { timeout: scaled(240000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const { ack, listed } = await unnamedCancel(t, bootstrap)
  t.comment('observed: ack=' + JSON.stringify(ack))
  t.is(ack, null, 'the member does not ack it')
  t.ok(await listed(), 'and keeps the request listed')
})
