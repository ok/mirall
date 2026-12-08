import fs from 'fs'
import path from 'path'
import b4a from 'b4a'
import Hyperbee from 'hyperbee'
import { mkTmpDir } from './fixtures.js'
import { scaled } from './timing.js'
import { decodeInvite } from '../../src/shared/contract/invite-envelope.js'
import { signNoiseBinding } from '../../src/shared/network/handshake-guard.js'

// What a hand-built peer (raw-peer.js) needs to become a member of a worker's space and to watch
// what that worker serves it. The raw peer replicates its whole store on every socket and knows no
// frame it is not told to send, which is how a member on a release before per-space serving and
// removal behaves.

export async function topicFor(peer, spaceId) {
  return decodeInvite(await peer.request('space:invite', { spaceId })).topic
}

// The raw peer's copy of a core, by key: it grows only with what a socket serves it.
export async function mirrorOf(store, keyHex) {
  const core = store.get({ key: b4a.from(keyHex, 'hex') })
  await core.ready()
  return core
}

// A missing block is the assertion's subject, so it is reported, not thrown.
export const blockAt = (core, index, ms) => core.get(index, { timeout: scaled(ms) }).catch(() => null)

// A profile core of our own, bound over the raw peer's Noise key, holding the records a member's
// profile bee holds for each space — what the leave handler reads before it applies a departure.
export async function memberIdentity(store, noisePublicKey, ...spaceIds) {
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

// A folder the worker shares in the space, with one file in it, and the key of the catalog that
// lists it. A second folder in the same space is written to the same catalog.
export async function sharedFolder(t, A, spaceId, name = 'Vault') {
  const share = await A.request('share:create', { spaceId, name, contentMode: 'overlay' })
  const folder = mkTmpDir(t)
  fs.writeFileSync(path.join(folder, 'note.txt'), spaceId)
  const scanned = A.waitFor('event:owned-folder-scan-completed', (m) => m.shareId === share.id)
  await A.request('owned-folder:mount', { spaceId, shareId: share.id, mountPath: folder })
  await scanned
  return { shareId: share.id, folder, catalogKey: share.catalogKeyEnc }
}

// The raw peer knocks, the worker approves it, and its handshake is admitted.
export async function joinAsMember(A, atk, me, spaceId, handshake) {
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
