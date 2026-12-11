import test from 'brittle'
import crypto from 'crypto'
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
import { memberIdentity, topicFor } from '../helpers/raw-member.js'
import { fileKey } from '../../src/shared/shares/catalog-keys.js'
import { LOOSE_SHARE_ID } from '../../src/shared/contract/entry-ref.js'
import { openSealedSck, sealSck } from '../../src/shared/spaces/sck-seal.js'

// No release writes a second epoch of a space's content key, so the code that reads one has never
// met one. Here a hand-built member is the writer: it moves its file list to a new core under a
// new key, names epoch 1 beside it and hands the key over in a grant, the frame a joiner gets its
// first key in. The worker is the reader under test.

const idStore = (t) => path.join(mkTmpDir(t), 'app-storage')
const launch = (t, bootstrap, at) => launchPeer(t, { bootstrap, displayName: 'Alice', ...at })

const spaceOf = async (peer, spaceId) => (await peer.request('spaces:list')).find((s) => s.spaceId === spaceId)

const lists = (name) => (files) => files.some((f) => f.path === '/' + name)
const listsNot = (name) => (files) => !lists(name)(files)

// A file list of the member's own, encrypted under `sck`, with one loose file in it.
async function fileListUnder(store, sck, epoch, fileName) {
  const core = store.get({ name: 'loose-catalog-' + epoch, encryptionKey: sck })
  await core.ready()
  const bee = new Hyperbee(core, { keyEncoding: 'utf-8', valueEncoding: 'json' })
  await bee.put(fileKey(LOOSE_SHARE_ID, fileName), { size: 11, mtime: Date.now(), contentHash: crypto.randomBytes(32).toString('hex') })
  return b4a.toString(core.key, 'hex')
}

// The member: its store, its identity for the space, its peer on the space's topic, and the
// space's key at epoch 0, opened from the grant the worker sealed to it.
async function rotatingMember(t, bootstrap, A, spaceId) {
  const topic = await topicFor(A, spaceId)
  const store = new Corestore(mkTmpDir(t))
  t.teardown(() => store.close())
  const noise = hcrypto.keyPair()
  const me = await memberIdentity(store, noise.publicKey, spaceId)
  const signer = store.get({ name: 'profile' })
  await signer.ready()
  const peer = await rawPeer(t, { bootstrap, topicHex: topic, keyPair: noise, store })
  await peer.waitConnected()
  const topicRef = peer.nameSpace(topic)

  const knocked = A.waitFor('event:member-join-request', (m) => m.publicKey === me.key)
  peer.send({ type: 'membership:request', profileKey: me.key, displayName: 'Olga', topicRef, inviteId: null, ...me.binding })
  await knocked
  await A.request('space:approve-member', { spaceId, publicKey: me.key })
  const grant = await peer.waitFrame((m) => m.type === 'membership:grant', scaled(20000))
  const sck0 = openSealedSck(b4a.from(grant.sckSealed, 'hex'), signer.keyPair)

  // Announces the file list the member is at: its key and the epoch whose key decrypts it.
  const announce = (catalogKey, epoch) => peer.send({
    type: 'handshake', profileKey: me.key, displayName: 'Olga', topicRef, looseCatalogKeyEnc: catalogKey, looseCatalogEpoch: epoch, ...me.binding,
  })
  // Hands the worker a key for an epoch, sealed to the signer key its own frames are bound to.
  const aKey = (await A.request('profile:get')).personKey
  const aFrame = await peer.waitFrame((m) => m.profileKey === aKey && typeof m.signerKey === 'string', scaled(20000))
  const handKey = (sck, epoch) => peer.send({
    type: 'membership:grant',
    topicRef,
    sckSealed: b4a.toString(sealSck(sck, b4a.from(aFrame.signerKey, 'hex')), 'hex'),
    epoch,
    creator: aKey,
    granterKey: me.key,
    ...me.binding,
  })
  // The file list the worker itself is at, as its latest announcement on this connection or a
  // later one names it. `from` skips the frames already seen.
  const announcedBy = async (from = 0) => {
    const frame = await peer.waitFrame((m) => peer.frames.indexOf(m) >= from && m.type === 'handshake' && m.profileKey === aKey && typeof m.looseCatalogKeyEnc === 'string', scaled(30000))
    return { key: frame.looseCatalogKeyEnc, epoch: frame.looseCatalogEpoch ?? 0 }
  }
  return { store, me, peer, topic, grant, sck0, announce, handKey, announcedBy }
}

test('REGRESSION (FIX-808: a member dropped every key after its first): a member reads a file list under the next key epoch, handed over by an owner', { timeout: scaled(600000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const at = { storage: idStore(t), downloads: mkTmpDir(t), flags: { identityKEK: crypto.randomBytes(32).toString('hex') } }
  let A = await launch(t, bootstrap, at)
  const { spaceId } = await A.request('space:create', { name: 'Vault' })

  const olga = await rotatingMember(t, bootstrap, A, spaceId)
  t.ok(olga.sck0?.length === 32, 'control: the member holds the space\'s key from its grant')
  t.is(olga.grant.epoch ?? 0, 0, 'control: which the worker names epoch 0')

  const joined = A.waitFor('event:member-joined', (m) => m.member?.publicKey === olga.me.key)
  const list0 = await fileListUnder(olga.store, olga.sck0, 0, 'before.txt')
  olga.announce(list0, 0)
  await joined
  await A.untilFiles(spaceId, lists('before.txt'), { ms: 60000 })
  t.pass('control: the worker reads the member\'s file list at epoch 0')
  const ownList = await olga.announcedBy()
  t.is(ownList.epoch, 0, 'control: the worker\'s own file list is at epoch 0')

  // A plain member hands over a key of its own. Its announce follows on the same socket, so once
  // the worker has left the epoch-0 list it has seen the key too.
  const own = crypto.randomBytes(32)
  olga.handKey(own, 1)
  olga.announce(await fileListUnder(olga.store, own, 'refused', 'refused.txt'), 1)
  await A.untilFiles(spaceId, listsNot('before.txt'), { ms: 60000 })
  await new Promise((resolve) => setTimeout(resolve, scaled(3000)))
  t.absent(lists('refused.txt')(await A.files(spaceId)), 'a key from a plain member is not taken')
  t.ok(A.readStderr().includes('from someone who is not an owner'), 'and the worker says why')

  await A.request('space:set-member-role', { spaceId, publicKey: olga.me.key, owner: true })
  await A.until('space:member-roles', { spaceId }, (roles) => roles?.members.some((m) => m.publicKey === olga.me.key && m.role === 'owner'))

  const sck1 = crypto.randomBytes(32)
  const list1 = await fileListUnder(olga.store, sck1, 1, 'after.txt')
  olga.handKey(sck1, 1)
  olga.announce(list1, 1)
  await A.untilFiles(spaceId, lists('after.txt'), { ms: 60000 })
  t.pass('the same key frame from an owner is taken: the worker reads the list at epoch 1')

  olga.announce(list0, 0)
  await A.untilFiles(spaceId, lists('before.txt'), { ms: 60000 })
  t.pass('and still reads a list at epoch 0')
  t.is((await spaceOf(A, spaceId)).epoch, 0, 'the worker\'s own epoch stays where it was')

  // A second key for an epoch already held replaces nothing: the restart below reads the epoch-1
  // list from the vault, which it could not under this one.
  olga.handKey(crypto.randomBytes(32), 1)
  await new Promise((resolve) => setTimeout(resolve, scaled(2000)))

  // Both keys outlast a restart. The member's node names the space and itself on the new socket.
  const seen = olga.peer.frames.length
  A.kill()
  A = await launch(t, bootstrap, at)
  await olga.peer.waitConnections(1)
  t.is((await spaceOf(A, spaceId)).epoch, 0, 'after a restart the worker is still at its own epoch')
  const again = (catalogKey, epoch) => { olga.peer.nameSpace(olga.topic); olga.announce(catalogKey, epoch) }
  await A.untilFiles(spaceId, (rows) => { again(list1, 1); return lists('after.txt')(rows) }, { ms: 60000, every: 2000 })
  t.pass('after a restart the worker reads the list at epoch 1')
  await A.untilFiles(spaceId, (rows) => { again(list0, 0); return lists('before.txt')(rows) }, { ms: 60000, every: 2000 })
  t.pass('and the list at epoch 0')
  t.alike(await olga.announcedBy(seen), ownList, 'and it announces the file list it had, under the key it had')
})
