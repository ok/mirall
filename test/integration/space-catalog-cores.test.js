import test from 'brittle'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { freshPeer, rebootPeer } from '../helpers/store.js'
import { beeDiscoveryKeyHex, localBeeDiscoveryKeys, createBee, createLocalBeeScratch, getStore } from '../../src/shared/core/store.js'
import { createSpace } from '../../src/shared/spaces/space-lifecycle.js'
import { getSpace, upsertMember } from '../../src/shared/spaces/space.js'
import { getLocalPublicKeyHex } from '../../src/shared/spaces/profile.js'
import { ownCatalog, ownCatalogKeyHex, plaintextCatalogName } from '../../src/shared/shares/own-catalog.js'
import { auditBee } from '../../src/shared/audit/audit-log.js'
import { spaceCatalogCores, dkOfKey } from '../../src/shared/storage/space-catalog-cores.js'
import { resolvePeerCatalog } from '../../src/shared/shares/peer-catalog.js'
import { spacesOfCore } from '../../src/shared/shares/catalog-spaces.js'
import { registerSpaceLeave } from '../../src/worker/ipc/space-leave.js'
import { forgetSpaceDownloadRoot } from '../../src/shared/core/paths.js'

const dkHex = (core) => b4a.toString(core.discoveryKey, 'hex')
const newKey = () => b4a.toString(crypto.keyPair().publicKey, 'hex')
const quiet = { debug() {}, info() {}, warn() {}, error() {} }

test('a named bee\'s discovery key is derived without opening it', async (t) => {
  await freshPeer(t)
  const space = await createSpace('Aurora')
  const own = await ownCatalog(space.spaceId)
  const { own: ownDks } = await spaceCatalogCores(await getSpace(space.spaceId))
  t.ok(ownDks.includes(dkHex(own.core)), 'the own catalog resolves to the core ownCatalog opened')

  const audit = auditBee()
  await audit.ready()
  const auditDks = await localBeeDiscoveryKeys('audit-log')
  t.ok(auditDks.includes(dkHex(audit.core)), 'a local bee resolves to its /v2 core')
  const scratch = createLocalBeeScratch('audit-log')
  await scratch.ready()
  t.teardown(() => scratch.close())
  t.ok(auditDks.includes(dkHex(scratch.core)), 'and to the boot rewrite\'s scratch copy, which holds the same data')

  const legacyName = plaintextCatalogName(space.spaceId, await getSpace(space.spaceId))
  const legacy = createBee(legacyName)
  await legacy.ready()
  t.teardown(() => legacy.close())
  t.ok(ownDks.includes(dkHex(legacy.core)), 'a legacy plaintext catalog is counted as the space\'s own')

  // A member whose profile never replicated: its rows cannot be read, and must not be opened for.
  await upsertMember(space.spaceId, { publicKey: b4a.toString(crypto.keyPair().publicKey, 'hex') })
  const before = new Set()
  for await (const dk of getStore().list()) before.add(b4a.toString(dk, 'hex'))
  await spaceCatalogCores(await getSpace(space.spaceId))
  await beeDiscoveryKeyHex('never-opened-bee')
  await localBeeDiscoveryKeys('never-opened-bee')
  let created = 0
  for await (const dk of getStore().list()) if (!before.has(b4a.toString(dk, 'hex'))) created++
  t.is(created, 0, 'resolving opens no core')
})

test('member catalogs come from the member record and never include our own', async (t) => {
  await freshPeer(t)
  const space = await createSpace('Aurora')
  const peerCatalog = b4a.toString(crypto.keyPair().publicKey, 'hex')
  await upsertMember(space.spaceId, { publicKey: b4a.toString(crypto.keyPair().publicKey, 'hex'), looseCatalogKey: peerCatalog })
  await upsertMember(space.spaceId, { publicKey: getLocalPublicKeyHex(), looseCatalogKey: await ownCatalogKeyHex(space.spaceId) })
  await upsertMember(space.spaceId, { publicKey: 'not-a-key', looseCatalogKey: b4a.toString(crypto.keyPair().publicKey, 'hex') })

  const { own, members } = await spaceCatalogCores(await getSpace(space.spaceId))
  t.alike(members, [dkOfKey(peerCatalog)], 'one member catalog: ours is excluded and a malformed member is skipped')
  t.ok(own.includes(dkOfKey(await ownCatalogKeyHex(space.spaceId))))
})

test('an own catalog is named for its space when it opens', async (t) => {
  await freshPeer(t)
  const first = await createSpace('First')
  const second = await createSpace('Second')
  const firstDk = dkHex((await ownCatalog(first.spaceId)).core)
  const secondDk = dkHex((await ownCatalog(second.spaceId)).core)

  t.alike(spacesOfCore(firstDk), [first.spaceId], 'the first space\'s catalog names the first space')
  t.alike(spacesOfCore(secondDk), [second.spaceId], 'and the second\'s the second')
  t.alike(spacesOfCore(dkOfKey(getLocalPublicKeyHex())), [], 'our profile belongs to no space')
})

test('a member\'s catalog is named for the space its record was read in, readable or not', async (t) => {
  await freshPeer(t)
  const space = await createSpace('Aurora')
  const other = await createSpace('Borealis')
  const [plain, sealed, both] = [newKey(), newKey(), newKey()]

  await resolvePeerCatalog(space.spaceId, { catalogKey: plain })
  // An epoch this device holds no key for: the catalog cannot be read, and is this space's all the same.
  const unreadable = await resolvePeerCatalog(space.spaceId, { catalogKeyEnc: sealed, catalogEpoch: 7 })
  t.absent(unreadable.readable, 'precondition: the sealed catalog is not readable here')
  await resolvePeerCatalog(space.spaceId, { looseCatalogKey: both })
  await resolvePeerCatalog(other.spaceId, { looseCatalogKey: both })
  await resolvePeerCatalog(space.spaceId, { catalogKey: 'not-a-key' })

  t.alike(spacesOfCore(dkOfKey(plain)), [space.spaceId])
  t.alike(spacesOfCore(dkOfKey(sealed)), [space.spaceId])
  t.alike(spacesOfCore(dkOfKey(both)).sort(), [space.spaceId, other.spaceId].sort(), 'a key two spaces\' records carry names both')
})

test('the catalogs on disk are named for their spaces at boot, before anything opens them', async (t) => {
  const peer = await freshPeer(t)
  const space = await createSpace('Aurora')
  const empty = await createSpace('Empty')
  const ownDk = dkHex((await ownCatalog(space.spaceId)).core)
  const memberCatalog = newKey()
  await upsertMember(space.spaceId, { publicKey: newKey(), looseCatalogKey: memberCatalog })

  await rebootPeer(t, peer)
  t.alike(spacesOfCore(ownDk), [space.spaceId], 'our own catalog')
  t.alike(spacesOfCore(dkOfKey(memberCatalog)), [space.spaceId], 'and a member\'s, from the member record')
  const { own } = await spaceCatalogCores(await getSpace(empty.spaceId))
  t.alike(spacesOfCore(own[0]), [empty.spaceId], 'a space whose catalog was never opened has its name-derived core named too')
})

test('leaving a space forgets its catalogs and keeps every other space\'s', async (t) => {
  const { fake, root } = await freshPeer(t)
  const left = await createSpace('Left')
  const kept = await createSpace('Kept')
  const leftDk = dkHex((await ownCatalog(left.spaceId)).core)
  const keptDk = dkHex((await ownCatalog(kept.spaceId)).core)
  const memberCatalog = newKey()
  await resolvePeerCatalog(left.spaceId, { looseCatalogKey: memberCatalog })
  registerSpaceLeave(fake.ipc, { log: quiet, mounts: root.mounts, overlayBackend: root.overlayBackend, discardPendingSpace: async () => {}, dropSpaceDownloadRoot: forgetSpaceDownloadRoot })

  t.alike(await fake.call('space:leave', { spaceId: left.spaceId }), { ok: true })
  t.alike(spacesOfCore(leftDk), [], 'the left space\'s own catalog is unknown again')
  t.alike(spacesOfCore(dkOfKey(memberCatalog)), [], 'as is its member\'s')
  t.alike(spacesOfCore(keptDk), [kept.spaceId], 'the kept space\'s catalog is still named')
})
