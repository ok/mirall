import test from 'brittle'
import path from 'path'
import crypto from 'crypto'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer, waitForWorkerExit } from '../helpers/peer.js'
import { mkTmpDir } from '../helpers/fixtures.js'
import { waitFor } from '../helpers/poll.js'
import { scaled } from '../helpers/timing.js'

const PASS = 'a long enough passphrase'
const kekHex = () => crypto.randomBytes(32).toString('hex')

function peerHome(t) {
  const root = mkTmpDir(t)
  return { root, storage: path.join(root, 'app-storage'), downloads: mkTmpDir(t) }
}

async function stop(peer) {
  const pid = peer.sidecar?._process?.pid
  peer.kill()
  if (pid) await waitForWorkerExit(pid, 5000)
}

async function codeOf(promise) {
  try {
    await promise
    return null
  } catch (err) {
    return err.code
  }
}

const twinOf = async (peer) => (await peer.request('identity:status')).twin
const displayNameOf = async (peer) => (await peer.request('profile:get')).displayName

// A backup restored onto a second computer while the first still runs: both installations hold one
// identity, meet on the space they share, and both stop writing it before either signs a second
// history. The one the user keeps resumes only once the other is gone.
test('two installations of one identity both stop writing, and the kept one resumes once the other is gone', { timeout: scaled(300000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const backupFolder = mkTmpDir(t)
  const backupFlags = { backupFolder }
  const alice = await launchPeer(t, { bootstrap, displayName: 'Alice', ...peerHome(t), flags: { identityKEK: kekHex(), ...backupFlags } })
  await alice.request('space:create', { name: 'Shared' })
  await alice.request('backup:run', {})
  await alice.request('backup:new-key', { passphrase: PASS })
  await alice.request('backup:run', {})

  const home = peerHome(t)
  const kek = kekHex()
  const launch = () => launchPeer(t, { bootstrap, ...home, flags: { identityKEK: kek, ...backupFlags }, setProfile: false })
  const fresh = await launch()
  const { snapshots, otherComputerAt } = await fresh.request('backup:inspect', { folder: backupFolder, passphrase: PASS })
  t.is(typeof otherComputerAt, 'number', 'the restore is told Alice\'s computer backed up here just now')
  t.is(await codeOf(fresh.request('backup:restore', { folder: backupFolder, snapshot: snapshots[0].name, passphrase: PASS, oldComputerGone: false })), 'NOT_AUTHORIZED', 'not without the confirmation')
  await fresh.request('backup:restore', { folder: backupFolder, snapshot: snapshots[0].name, passphrase: PASS, oldComputerGone: true })
  await stop(fresh)
  const copy = await launch()

  await waitFor(async () => (await twinOf(alice))?.connected === true, 90000, { interval: 250, label: 'Alice meets the restored copy' })
  await waitFor(async () => (await twinOf(copy))?.connected === true, 90000, { interval: 250, label: 'the restored copy meets Alice' })
  t.is((await twinOf(alice)).reason, 'seen')

  for (const peer of [alice, copy]) {
    t.is(await codeOf(peer.request('profile:set', { displayName: 'Changed', avatar: null })), 'TWIN_STOPPED')
    t.is(await codeOf(peer.request('space:create', { name: 'Another' })), 'TWIN_STOPPED')
    t.is(await displayNameOf(peer), 'Alice', 'the profile is untouched')
  }
  t.is(await codeOf(alice.request('identity:twin-resume')), 'TWIN_CONNECTED', 'nobody resumes while the other is connected')

  await stop(copy)
  await waitFor(async () => (await twinOf(alice))?.connected === false, 60000, { interval: 250, label: 'the copy is gone' })
  await alice.request('identity:twin-resume')
  t.is(await twinOf(alice), null, 'the kept installation writes again')
  await alice.request('profile:set', { displayName: 'Changed', avatar: null })
  t.is(await displayNameOf(alice), 'Changed')
  t.absent([alice, copy].some((peer) => peer.readStdout().includes('conflict detected')), 'no history was signed twice')
})
