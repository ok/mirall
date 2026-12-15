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

const GUARD_PREFIX = 'mirall: '
const isGuard = (file) => fs.existsSync(file) && fs.readFileSync(file, 'utf-8').startsWith(GUARD_PREFIX)
const KEY_FILES = ['identity.enc', 'space-keys.enc']

// A real worker keeps the identity and the space keys inside the store directory, in the v2
// envelopes, with the guard in the identity's old place. The owner is offline for the second start,
// so the member's listing of the owner's file can only come from the identity and the space key on
// disk.
async function memberWithAFile(t) {
  const bootstrap = await localTestnet(t)
  const storage = mkStoreDir(t)
  const kek = kekHex()
  const launch = () => launchPeer(t, { bootstrap, displayName: 'Bob', storage, downloads: mkTmpDir(t), flags: { identityKEK: kek } })
  const A = await launchPeer(t, { bootstrap, displayName: 'Alice', storage: mkStoreDir(t) })
  const B = await launch()
  const bKey = (await B.request('profile:get')).personKey
  const spaceId = await connectInSpace(t, A, B)

  const src = path.join(mkTmpDir(t), 'note.bin')
  fs.writeFileSync(src, patternedBytes(32 * 1024, 5))
  await A.request('files:add', { spaceId, filePath: src, fileName: 'note.bin', fileSize: 32 * 1024 })
  await B.untilFiles(spaceId, (f) => f.some((e) => e.path === '/note.bin'), { ms: 60000 })
  await stop(A)
  await stop(B)
  return { storage, dataDir: path.dirname(storage), launch, bKey, spaceId }
}

function assertInside(t, storage, dataDir) {
  for (const name of KEY_FILES) t.is(versionOf(path.join(storage, name)), 2, `${name} is inside the store, in v2`)
  t.ok(isGuard(path.join(dataDir, 'identity.enc')), 'the guard is in the identity\'s old place')
  t.absent(fs.existsSync(path.join(dataDir, 'space-keys.enc')), 'and no space keys are beside the store')
}

test('a store keeps its key files inside it and opens again from there', { timeout: scaled(180000) }, async (t) => {
  const { storage, dataDir, launch, bKey, spaceId } = await memberWithAFile(t)
  assertInside(t, storage, dataDir)

  const B = await launch()
  t.is((await B.request('profile:get')).personKey, bKey, 'the same identity opens')
  t.ok((await B.files(spaceId)).some((e) => e.path === '/note.bin'), 'the space still reads: its key was found inside the store')
  await stop(B)
  assertInside(t, storage, dataDir)
})

test('key files a release before 1.16 left beside the store move inside on the next start', { timeout: scaled(180000) }, async (t) => {
  const { storage, dataDir, launch, bKey, spaceId } = await memberWithAFile(t)
  fs.rmSync(path.join(dataDir, 'identity.enc'))
  for (const name of KEY_FILES) fs.renameSync(path.join(storage, name), path.join(dataDir, name))

  const B = await launch()
  t.is((await B.request('profile:get')).personKey, bKey, 'the same identity opens from beside the store')
  t.ok((await B.files(spaceId)).some((e) => e.path === '/note.bin'), 'and the space still reads')
  await stop(B)
  assertInside(t, storage, dataDir)
})
