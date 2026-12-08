import test from 'brittle'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import b4a from 'b4a'
import Corestore from 'corestore'
import Hyperbee from 'hyperbee'
import hcrypto from 'hypercore-crypto'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer } from '../helpers/peer.js'
import { rawPeer } from '../helpers/raw-peer.js'
import { mkTmpDir } from '../helpers/fixtures.js'
import { scaled } from '../helpers/timing.js'
import { waitFor } from '../helpers/poll.js'
import { decodeInvite } from '../../src/shared/contract/invite-envelope.js'
import { signNoiseBinding, deriveTopicRef } from '../../src/shared/network/handshake-guard.js'

// A peer needs nothing but a core key to ask for a core, and Alice's profile key rides every
// handshake she sends. These pin that the key alone buys nothing: her cores replicate only to a
// socket carrying someone she admitted, and stop when that someone leaves.

const kekHex = () => crypto.randomBytes(32).toString('hex')
const idStore = (t) => path.join(mkTmpDir(t), 'app-storage')
const bindFlags = () => ({ identityKEK: kekHex() })

async function topicFor(peer, spaceId) {
  return decodeInvite(await peer.request('space:invite', { spaceId })).topic
}

async function mirrorOf(store, keyHex) {
  const core = store.get({ key: b4a.from(keyHex, 'hex') })
  await core.ready()
  return core
}

// A missing block is the assertion's subject, so it is reported, not thrown.
const blockAt = (core, index, ms) => core.get(index, { timeout: scaled(ms) }).catch(() => null)

// A profile core of our own, bound over the raw peer's Noise key, holding the records a member's
// profile bee holds for the space — what the leave handler reads before it applies a departure.
async function memberIdentity(store, noisePublicKey, ...spaceIds) {
  const core = store.get({ name: 'profile' })
  await core.ready()
  const bee = new Hyperbee(core, { keyEncoding: 'utf-8', valueEncoding: 'json' })
  await bee.put('caps/membership-manifest', true)
  for (const spaceId of spaceIds) await bee.put('member/' + spaceId, { active: true, ts: Date.now() })
  return {
    key: b4a.toString(core.key, 'hex'),
    binding: {
      sig: signNoiseBinding(noisePublicKey, core.keyPair.secretKey),
      signerKey: b4a.toString(core.keyPair.publicKey, 'hex'),
      signerNs: b4a.toString(core.manifest.signers[0].namespace, 'hex'),
    },
  }
}

// A folder Alice shares in the space, with one file in it, and the key of the catalog that lists it.
async function sharedFolder(t, A, spaceId, name = 'Vault') {
  const share = await A.request('share:create', { spaceId, name, contentMode: 'overlay' })
  const folder = mkTmpDir(t)
  fs.writeFileSync(path.join(folder, 'note.txt'), spaceId)
  const scanned = A.waitFor('event:owned-folder-scan-completed', (m) => m.shareId === share.id)
  await A.request('owned-folder:mount', { spaceId, shareId: share.id, mountPath: folder })
  await scanned
  return { shareId: share.id, folder, catalogKey: share.catalogKeyEnc }
}

// The raw peer knocks, Alice approves it, and its handshake is admitted.
async function joinAsMember(A, atk, me, spaceId, handshake) {
  const knocked = A.waitFor('event:member-join-request', (m) => m.publicKey === me.key)
  atk.send({ type: 'membership:request', profileKey: me.key, displayName: handshake.displayName, topicRef: handshake.topicRef, inviteId: null, ...me.binding })
  await knocked
  const granted = atk.frames.filter((m) => m.type === 'membership:grant')
  await A.request('space:approve-member', { spaceId, publicKey: me.key })
  await atk.waitFrame((m) => m.type === 'membership:grant' && !granted.includes(m), scaled(20000))
  const joined = A.waitFor('event:member-joined', (m) => m.member?.publicKey === me.key)
  atk.send(handshake)
  await joined
}

test('REGRESSION (MIR-47: a stranger on the topic replicates none of our cores)', { timeout: scaled(180000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const A = await launchPeer(t, { bootstrap, displayName: 'Alice', storage: idStore(t), downloads: mkTmpDir(t), flags: bindFlags() })
  const { spaceId } = await A.request('space:create', { name: 'Gated' })
  const topic = await topicFor(A, spaceId)

  const store = new Corestore(mkTmpDir(t))
  t.teardown(() => store.close())
  const atk = await rawPeer(t, { bootstrap, topicHex: topic, store })
  await atk.waitConnected()
  const mirror = await mirrorOf(store, (await A.request('profile:get')).personKey)

  t.is(await blockAt(mirror, 0, 8000), null, 'no block of Alice\'s profile reaches the stranger')
  t.is(mirror.length, 0, 'nor its length')
})

test('REGRESSION (MIR-47: a former member stops replicating our cores when it leaves, and never resumes)', { timeout: scaled(300000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const A = await launchPeer(t, { bootstrap, displayName: 'Alice', storage: idStore(t), downloads: mkTmpDir(t), flags: bindFlags() })
  const { spaceId } = await A.request('space:create', { name: 'Gated' })
  const topic = await topicFor(A, spaceId)

  const store = new Corestore(mkTmpDir(t))
  t.teardown(() => store.close())
  const noise = hcrypto.keyPair()
  const me = await memberIdentity(store, noise.publicKey, spaceId)
  const atk = await rawPeer(t, { bootstrap, topicHex: topic, keyPair: noise, store })
  await atk.waitConnected()
  const topicRef = deriveTopicRef(topic, noise.publicKey)
  const handshake = { type: 'handshake', profileKey: me.key, displayName: 'Mallory', topicRef, ...me.binding }

  await joinAsMember(A, atk, me, spaceId, handshake)

  const mirror = await mirrorOf(store, (await A.request('profile:get')).personKey)
  t.ok(await blockAt(mirror, 0, 20000), 'control: an admitted member replicates Alice\'s profile')
  const before = mirror.length
  await A.request('profile:set', { displayName: 'Alice 2' })
  await waitFor(() => mirror.length > before, 20000, { label: 'the admitted mirror follows a new profile block' })
  t.pass('control: it follows her profile as it grows')

  atk.send({ type: 'leave', spaceId, profileKey: me.key, ts: Date.now(), ...me.binding })
  await atk.waitFrame((m) => m.type === 'leave-ack', scaled(20000))
  await waitFor(() => atk.openSockets() === 0, 30000, { label: 'Alice ends the leaver\'s socket' })
  t.pass('the socket that carried only the leaver is closed')
  const atLeave = mirror.length

  await waitFor(() => atk.openSockets() > 0, 60000, { label: 'the former member reconnects' })
  const readmitted = A.waitFor('event:member-joined', (m) => m.member?.publicKey === me.key, 8000)
  atk.send(handshake)
  await t.exception(readmitted, 'the former member\'s handshake is not admitted')

  await A.request('profile:set', { displayName: 'Alice 3' })
  t.is(await blockAt(mirror, atLeave, 8000), null, 'no profile block written after the leave reaches it')
  t.is(mirror.length, atLeave, 'nor does her new length')
})

test('a member of one space reads that space\'s file list from us and none of another space\'s', { timeout: scaled(300000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const A = await launchPeer(t, { bootstrap, displayName: 'Alice', storage: idStore(t), downloads: mkTmpDir(t), flags: bindFlags() })
  const shared = await A.request('space:create', { name: 'Shared' })
  const other = await A.request('space:create', { name: 'Other' })
  const catalogs = {}
  for (const [label, { spaceId }] of Object.entries({ shared, other })) {
    catalogs[label] = (await sharedFolder(t, A, spaceId)).catalogKey
  }
  t.ok(catalogs.shared && catalogs.other && catalogs.shared !== catalogs.other, 'precondition: each space has its own catalog')
  const topic = await topicFor(A, shared.spaceId)

  const store = new Corestore(mkTmpDir(t))
  t.teardown(() => store.close())
  const noise = hcrypto.keyPair()
  const me = await memberIdentity(store, noise.publicKey, shared.spaceId)
  const atk = await rawPeer(t, { bootstrap, topicHex: topic, keyPair: noise, store })
  await atk.waitConnected()
  const topicRef = deriveTopicRef(topic, noise.publicKey)
  await joinAsMember(A, atk, me, shared.spaceId, { type: 'handshake', profileKey: me.key, displayName: 'Mallory', topicRef, ...me.binding })

  const mine = await mirrorOf(store, catalogs.shared)
  const theirs = await mirrorOf(store, catalogs.other)
  t.ok(await blockAt(mine, 0, 20000), 'the catalog of the space it is in reaches it')
  t.is(await blockAt(theirs, 0, 8000), null, 'no block of the other space\'s catalog does')
  t.is(theirs.length, 0, 'nor its length')
})

test('a member removed from one space stops receiving its file list on the socket another space keeps open', { timeout: scaled(420000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const A = await launchPeer(t, { bootstrap, displayName: 'Alice', storage: idStore(t), downloads: mkTmpDir(t), flags: bindFlags() })
  const kept = await A.request('space:create', { name: 'Kept' })
  const lost = await A.request('space:create', { name: 'Lost' })
  const keptFolder = await sharedFolder(t, A, kept.spaceId)
  const lostFolder = await sharedFolder(t, A, lost.spaceId)
  const keptTopic = await topicFor(A, kept.spaceId)
  const lostTopic = await topicFor(A, lost.spaceId)

  const store = new Corestore(mkTmpDir(t))
  t.teardown(() => store.close())
  const noise = hcrypto.keyPair()
  const me = await memberIdentity(store, noise.publicKey, kept.spaceId, lost.spaceId)
  const atk = await rawPeer(t, { bootstrap, topicHex: keptTopic, keyPair: noise, store })
  await atk.waitConnected()
  for (const [topic, spaceId] of [[keptTopic, kept.spaceId], [lostTopic, lost.spaceId]]) {
    const topicRef = atk.nameSpace(topic)
    await joinAsMember(A, atk, me, spaceId, { type: 'handshake', profileKey: me.key, displayName: 'Mallory', topicRef, ...me.binding })
  }

  const keptMirror = await mirrorOf(store, keptFolder.catalogKey)
  const lostMirror = await mirrorOf(store, lostFolder.catalogKey)
  t.ok(await blockAt(keptMirror, 0, 20000), 'control: a member of both spaces reads the first one\'s file list')
  t.ok(await blockAt(lostMirror, 0, 20000), 'control: and the second one\'s')
  // Both lists as they stand before the removal: every block Alice wrote so far has arrived.
  await new Promise((resolve) => setTimeout(resolve, scaled(3000)))
  const keptBefore = keptMirror.length
  const lostBefore = lostMirror.length

  await A.request('space:remove-member', { spaceId: lost.spaceId, publicKey: me.key })
  await A.until('space:members', { spaceId: lost.spaceId }, (members) => !JSON.stringify(members).includes(me.key), { ms: 60000 })

  // A second folder in each space: its files are written to the same catalog as the first one's.
  const later = await sharedFolder(t, A, lost.spaceId, 'Later')
  t.is(later.catalogKey, lostFolder.catalogKey, 'precondition: a space has one file list per member')
  await sharedFolder(t, A, kept.spaceId, 'Later')
  await waitFor(() => keptMirror.length > keptBefore, 60000, { label: 'the file list of the space it is still in grows' })
  t.pass('the space it is still in keeps reaching it')

  t.is(await blockAt(lostMirror, lostBefore, 8000), null, 'no block of the other space\'s file list written after the removal reaches it')
  t.is(lostMirror.length, lostBefore, 'nor its new length')
  t.is(atk.closedSockets(), 0, 'and its socket was never closed')
})
