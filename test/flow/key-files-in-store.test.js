import test from 'brittle'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer, connectInSpace, waitForWorkerExit } from '../helpers/peer.js'
import { mkTmpDir, mkStoreDir, patternedBytes } from '../helpers/fixtures.js'
import { scaled } from '../helpers/timing.js'

const kekHex = () => crypto.randomBytes(32).toString('hex')
const versionOf = (file) => JSON.parse(fs.readFileSync(file, 'utf-8')).v

async function stop(peer) {
  const pid = peer.sidecar?._process?.pid
  peer.kill()
  if (pid) await waitForWorkerExit(pid, 8000)
}

// The identity writer's switch on a real worker: a store first started with it keeps its identity
// and its space keys inside the store directory, in the v2 envelopes, and a later start reads them
// there whatever the switch says then. The owner is offline for that start, so the member's
// listing of the owner's file can only come from the identity and the space key on disk.
test('a store first started with keyFilesInStore keeps its key files inside it and opens again without the switch', { timeout: scaled(180000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const storage = mkStoreDir(t)
  const dataDir = path.dirname(storage)
  const kek = kekHex()
  const A = await launchPeer(t, { bootstrap, displayName: 'Alice', storage: mkStoreDir(t) })
  let B = await launchPeer(t, { bootstrap, displayName: 'Bob', storage, downloads: mkTmpDir(t), flags: { identityKEK: kek, keyFilesInStore: true } })
  const bKey = (await B.request('profile:get')).personKey
  const spaceId = await connectInSpace(t, A, B)

  const src = path.join(mkTmpDir(t), 'note.bin')
  fs.writeFileSync(src, patternedBytes(32 * 1024, 5))
  await A.request('files:add', { spaceId, filePath: src, fileName: 'note.bin', fileSize: 32 * 1024 })
  await B.untilFiles(spaceId, (f) => f.some((e) => e.path === '/note.bin'), { ms: 60000 })

  await stop(A)
  await stop(B)

  t.is(versionOf(path.join(storage, 'identity.enc')), 2, 'the identity is inside the store, in v2')
  t.is(versionOf(path.join(storage, 'space-keys.enc')), 2, 'the space keys are inside the store, in v2')
  for (const name of ['identity.enc', 'space-keys.enc']) {
    t.absent(fs.existsSync(path.join(dataDir, name)), `no ${name} beside the store`)
  }

  B = await launchPeer(t, { bootstrap, displayName: 'Bob', storage, downloads: mkTmpDir(t), flags: { identityKEK: kek, keyFilesInStore: false } })
  t.is((await B.request('profile:get')).personKey, bKey, 'the same identity opens with the switch off')
  t.ok((await B.files(spaceId)).some((e) => e.path === '/note.bin'), 'the space still reads: its key was found inside the store')
  for (const name of ['identity.enc', 'space-keys.enc']) {
    t.absent(fs.existsSync(path.join(dataDir, name)), `a start with the switch off writes no ${name} beside the store`)
  }

  await stop(B)
})

test('without the switch a store keeps its key files beside it, as before', { timeout: scaled(120000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const storage = mkStoreDir(t)
  const P = await launchPeer(t, { bootstrap, displayName: 'Plain', storage, downloads: mkTmpDir(t), flags: { identityKEK: kekHex(), keyFilesInStore: false } })
  await P.request('space:create', { name: 'Solo' })
  await stop(P)

  t.is(versionOf(path.join(path.dirname(storage), 'identity.enc')), 1)
  t.is(versionOf(path.join(path.dirname(storage), 'space-keys.enc')), 1)
  for (const name of ['identity.enc', 'space-keys.enc']) {
    t.absent(fs.existsSync(path.join(storage, name)), `no ${name} inside the store`)
  }
})
