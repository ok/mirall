import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import crypto from 'hypercore-crypto'
import { setRuntimeConfig, setDownloadFolder } from '../../src/shared/core/runtime-config.js'
import { boot } from '../../src/worker/boot.js'
import { setProfile, getProfile, getProfileBee } from '../../src/shared/spaces/profile.js'
import { createSpace, joinSpace, materializeSpace } from '../../src/shared/spaces/space-lifecycle.js'
import { listSpaces } from '../../src/shared/spaces/space.js'
import { meetTwin, stopForTwin, TWIN_STOP_FILE } from '../../src/shared/core/twin-stop.js'
import { initDownloads } from '../../src/shared/transfer/files.js'
import { looseShareFile, handleLooseFsEvent } from '../../src/shared/transfer/overlay/loose-publish.js'
import { getOwnEntry } from '../../src/shared/shares/own-catalog.js'
import { LOOSE_SHARE_ID } from '../../src/shared/transfer/transfer-id.js'
import { writeRestoreHold, PROFILE_BEE } from '../../src/shared/core/restore-hold.js'
import { registerProfile } from '../../src/worker/ipc/profile.js'
import { registerSpaces } from '../../src/worker/ipc/spaces.js'
import { registerIdentity } from '../../src/worker/ipc/identity.js'
import { createPassphraseThrottle } from '../../src/shared/core/identity-recovery.js'
import { offlineMemberRegistry } from '../helpers/store.js'
import { createFakeIpc } from '../helpers/fake-ipc.js'
import { tmpDir } from '../helpers/bare-tmp.js'
import { waitFor } from '../helpers/bare-poll.js'
import { createFolderChooser } from '../../src/worker/download-folder-push.js'

const quiet = { debug() {}, info() {}, warn() {}, error() {} }

function dirs(t) {
  const home = tmpDir('twin-stop')
  const storage = path.join(home, 'app-storage')
  fs.mkdirSync(storage, { recursive: true })
  const downloads = tmpDir('twin-stop-dl')
  t.teardown(() => {
    for (const dir of [home, downloads]) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} }
  }, { order: 2 })
  return { home, storage, downloads }
}

async function start(t, d, masterSecret, extra = {}) {
  const config = { storage: d.storage, appVersion: 't', dev: true, verbose: false, downloadFolder: d.downloads, ...extra }
  setRuntimeConfig(config)
  setDownloadFolder(d.downloads)
  const fake = createFakeIpc()
  const root = await boot(config, { ipc: fake.ipc, log: quiet, swarm: false, masterSecret, memberRegistry: offlineMemberRegistry })
  t.teardown(async () => { try { await root.close() } catch {} }, { order: 1 })
  registerProfile(fake.ipc, { log: quiet })
  registerSpaces(fake.ipc, { log: quiet, chooseFolder: createFolderChooser({ ipc: fake.ipc, publishRevealRoots: () => {} }) })
  registerIdentity(fake.ipc, { storagePath: d.storage, identityKEK: () => null, log: quiet, lockedBy: () => null, openRecovery: createPassphraseThrottle(), rescanSpace: (spaceId) => root.mounts.rescanSpace(spaceId), resumeWrites: () => root.resumeWrites() })
  return { root, fake }
}

function twinSocket() {
  let onClose = () => {}
  return { once(_event, fn) { onClose = fn }, close() { onClose() } }
}

async function codeOf(promise) {
  try {
    await promise
    return null
  } catch (err) {
    return err.code
  }
}

test('a twin stops every write to the identity until this computer is chosen, across a restart', async (t) => {
  const d = dirs(t)
  const masterSecret = crypto.randomBytes(32)
  const first = await start(t, d, masterSecret)
  await setProfile({ displayName: 'Original' })
  await createSpace('Kept')

  const socket = twinSocket()
  meetTwin(socket)
  await waitFor(() => fs.existsSync(path.join(d.home, TWIN_STOP_FILE)), 5000, { interval: 50, label: 'the stop is kept beside the store' })
  t.ok(first.fake.emitted('event:twin-updated').length > 0, 'the stop was pushed')
  t.alike((await first.fake.call('identity:status', {})).twin, { reason: 'seen', since: (await first.fake.call('identity:status', {})).twin.since, connected: true })

  t.is(await codeOf(first.fake.call('profile:set', { displayName: 'Changed', avatar: null })), 'TWIN_STOPPED')
  t.is(await codeOf(first.fake.call('space:create', { name: 'Another' })), 'TWIN_STOPPED')
  t.is(await codeOf(setProfile({ displayName: 'Direct' })), 'TWIN_STOPPED', 'a writer that skips the request guard is refused by the bee')
  const batch = getProfileBee().batch()
  await batch.put('scratch', true)
  t.is(await codeOf(batch.flush()), 'TWIN_STOPPED', 'a batch is refused at its flush')
  t.is(await codeOf(getProfileBee().put('after-batch', true)), 'TWIN_STOPPED', 'and the refused batch left no lock behind')
  t.is((await getProfile()).displayName, 'Original', 'the profile is untouched')
  t.is((await listSpaces()).length, 1, 'no space was created')

  t.is(await codeOf(first.fake.call('identity:twin-resume', {})), 'TWIN_CONNECTED', 'nobody resumes while the other installation is connected')
  socket.close()
  t.is((await first.fake.call('identity:status', {})).twin.connected, false)
  await first.root.close()

  const second = await start(t, d, masterSecret)
  t.is((await second.fake.call('identity:status', {})).twin?.reason, 'seen', 'a restart keeps the stop')
  t.is(await codeOf(second.fake.call('profile:set', { displayName: 'Changed', avatar: null })), 'TWIN_STOPPED')

  await second.fake.call('identity:twin-resume', {})
  t.is((await second.fake.call('identity:status', {})).twin, null)
  t.absent(fs.existsSync(path.join(d.home, TWIN_STOP_FILE)), 'the kept stop is gone')
  await second.fake.call('profile:set', { displayName: 'Changed', avatar: null })
  t.is((await getProfile()).displayName, 'Changed', 'writing works again')
})

test('two signatures at one length on an own core stop writes as a split', async (t) => {
  const d = dirs(t)
  const { fake } = await start(t, d, crypto.randomBytes(32))
  await setProfile({ displayName: 'Original' })

  getProfileBee().core.emit('conflict', 1, 0, null)
  await waitFor(async () => (await fake.call('identity:status', {})).twin?.reason === 'split', 5000, { interval: 50, label: 'the split is recorded' })
  meetTwin(twinSocket())
  t.is((await fake.call('identity:status', {})).twin.reason, 'split', 'a later sighting does not hide the split')
  t.is(await codeOf(fake.call('profile:set', { displayName: 'Changed', avatar: null })), 'TWIN_STOPPED')
})

test('REGRESSION (single file edited during a twin stop): choosing this computer publishes the edit', async (t) => {
  const d = dirs(t)
  // No watcher: the edit's one event is the one refused below, and none arrives after the resume.
  const { fake } = await start(t, d, crypto.randomBytes(32), { testFileWatchersOff: true })
  await initDownloads()
  await setProfile({ displayName: 'Original' })
  const { spaceId } = await createSpace('Kept')
  const source = path.join(tmpDir('twin-source'), 'plan.pdf')
  fs.writeFileSync(source, 'first')
  await looseShareFile(spaceId, source, 'plan.pdf')
  const before = await getOwnEntry(spaceId, LOOSE_SHARE_ID, 'plan.pdf')

  const socket = twinSocket()
  meetTwin(socket)
  await waitFor(() => fs.existsSync(path.join(d.home, TWIN_STOP_FILE)), 5000, { interval: 50, label: 'the stop holds' })
  fs.writeFileSync(source, 'second, and longer')
  t.is(await codeOf(handleLooseFsEvent({ spaceId, absPath: source, action: 'change' })), 'TWIN_STOPPED', 'the edit is refused while stopped')

  socket.close()
  await fake.call('identity:twin-resume', {})
  await waitFor(async () => {
    const entry = await getOwnEntry(spaceId, LOOSE_SHARE_ID, 'plan.pdf')
    return entry?.contentHash && entry.contentHash !== before.contentHash
  }, 5000, { interval: 50, label: 'the edit is published after the resume' })
  t.is((await getOwnEntry(spaceId, LOOSE_SHARE_ID, 'plan.pdf')).size, 18)
})

test('REGRESSION (a stopped profile without an announcement this version makes never opened again): it opens, and announces once chosen', async (t) => {
  const d = dirs(t)
  const masterSecret = crypto.randomBytes(32)
  const announced = ['caps/roles-v1', 'caps/folder-shares', 'caps/membership-manifest', 'caps/folder-mirrors']
  const first = await start(t, d, masterSecret)
  await setProfile({ displayName: 'Original' })
  const { spaceId } = await createSpace('Kept')
  // As an older version left it.
  for (const key of announced) await getProfileBee().del(key)
  await stopForTwin('seen')
  await first.root.close()

  const second = await start(t, d, masterSecret)
  t.is((await listSpaces())[0]?.spaceId, spaceId, 'it opened, with its spaces')
  for (const key of announced) t.absent(await getProfileBee().get(key), key + ' waits')

  await second.fake.call('identity:twin-resume', {})
  for (const key of announced) t.ok((await getProfileBee().get(key))?.value, key + ' is announced')
})

test('choosing this computer does not write a restored profile that is still being confirmed', async (t) => {
  const d = dirs(t)
  const masterSecret = crypto.randomBytes(32)
  const first = await start(t, d, masterSecret)
  await setProfile({ displayName: 'Original' })
  await createSpace('Kept')
  await getProfileBee().del('caps/roles-v1')
  await stopForTwin('seen')
  await first.root.close()
  await writeRestoreHold(d.storage, [PROFILE_BEE], 'backup')

  const { fake } = await start(t, d, masterSecret)
  const { length } = getProfileBee().core
  await fake.call('identity:twin-resume', {})
  t.is(getProfileBee().core.length, length)
})

test('a join approved while writing is stopped is announced once this computer is chosen', async (t) => {
  const d = dirs(t)
  const { fake } = await start(t, d, crypto.randomBytes(32))
  await setProfile({ displayName: 'Original' })
  const { spaceId } = await joinSpace(crypto.randomBytes(32).toString('hex'), 'Joined')
  await stopForTwin('seen')
  await materializeSpace(spaceId, crypto.randomBytes(32))
  const announced = async () => {
    const keys = []
    for await (const { key } of getProfileBee().createReadStream()) if (String(key).includes(spaceId)) keys.push(String(key))
    return keys.sort()
  }
  t.alike(await announced(), [], 'nothing is written while stopped')

  await fake.call('identity:twin-resume', {})
  t.alike(await announced(), ['drive/', 'loosecatEnc/', 'loosecatEpoch/', 'member/'].map((prefix) => prefix + spaceId))
})
