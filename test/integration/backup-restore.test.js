import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { setRuntimeConfig, setDownloadFolder } from '../../src/shared/core/runtime-config.js'
import { loadSettings } from '../../src/shared/core/settings-store.js'
import { boot } from '../../src/worker/boot.js'
import { getStore, sealRecoveryKey, backupWrapKey, ownRecoveryIdentity } from '../../src/shared/core/store.js'
import { setProfile, getProfile, getProfileBee } from '../../src/shared/spaces/profile.js'
import { createSpace } from '../../src/shared/spaces/space-lifecycle.js'
import { listSpaces } from '../../src/shared/spaces/space.js'
import { advertise, ownCatalog, catalogNameForSpace } from '../../src/shared/shares/own-catalog.js'
import { isHeld, writeRestoreHold, PROFILE_BEE } from '../../src/shared/core/restore-hold.js'
import { readRestoreMark } from '../../src/shared/core/restore-mark.js'
import { applyPendingIdentityChange, stagingPath } from '../../src/shared/core/identity-adopt.js'
import { registerBackupRestore } from '../../src/worker/ipc/backup-restore.js'
import { registerProfile } from '../../src/worker/ipc/profile.js'
import { FolderTarget } from '../../src/shared/storage/backup/folder-target.js'
import { runBackup } from '../../src/shared/storage/backup/backup-run.js'
import { writeFolderKey } from '../../src/shared/storage/backup/folder-key.js'
import { offlineMemberRegistry } from '../helpers/store.js'
import { createFakeIpc } from '../helpers/fake-ipc.js'
import { tmpDir } from '../helpers/bare-tmp.js'
import { createPassphraseThrottle } from '../../src/shared/core/identity-recovery.js'
import { waitFor } from '../helpers/bare-poll.js'

const quiet = { debug() {}, info() {}, warn() {}, error() {} }
const KEY_AT = '2026-10-01T00:00:00.000Z'
const PASS = 'a long enough passphrase'
const KEK = b4a.toString(crypto.randomBytes(32), 'hex')

function home(t, label) {
  const root = tmpDir(label)
  const storage = path.join(root, 'app-storage')
  fs.mkdirSync(storage, { recursive: true })
  const downloads = tmpDir(label + '-dl')
  t.teardown(() => { for (const dir of [root, downloads]) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} } }, { order: 3 })
  return { root, storage, downloads }
}

async function start(t, h, { masterSecret = undefined } = {}) {
  const config = { storage: h.storage, appVersion: 't', dev: true, verbose: false, downloadFolder: h.downloads, identityKEK: KEK, restoreReleaseDwellMs: 0 }
  await loadSettings(config.storage)
  setRuntimeConfig(config)
  setDownloadFolder(h.downloads)
  const fake = createFakeIpc()
  const root = await boot(config, { ipc: fake.ipc, log: quiet, swarm: false, memberRegistry: offlineMemberRegistry, ...(masterSecret ? { masterSecret } : {}) })
  t.teardown(async () => { try { await root.close() } catch {} }, { order: 1 })
  return { root, fake }
}

async function codeOf(promise) {
  try {
    await promise
    return null
  } catch (err) {
    return err.code
  }
}

// A device with a profile, a space with a shared file, backed up into `folder`, then closed.
// The settings the backup carries: main's appearance group and the worker's caps, plus a download
// folder that does not exist on the restoring device.
const CARRIED = JSON.stringify({ appearance: { theme: 'dark' }, network: { downloadKBps: 333, uploadKBps: 0 }, downloads: { folder: '/Volumes/Gone/Downloads' } })

async function backedUpDevice(t, folder) {
  const h = home(t, 'restore-src')
  const { root } = await start(t, h, { masterSecret: crypto.randomBytes(32) })
  await setProfile({ displayName: 'Original' })
  const { spaceId } = await createSpace('Restored Space')
  await advertise(spaceId, 'share-1', 'kept-file.txt', { size: 4, mtime: 1, contentHash: null })
  const run = await runBackup({ store: getStore(), storagePath: h.storage, target: new FolderTarget(folder), wrapKey: backupWrapKey(), repoId: null, installId: 'old-install', appVersion: 't', config: b4a.from(CARRIED) })
  await keepKey(folder, await sealRecoveryKey(PASS, { createdAt: KEY_AT }), KEY_AT, ownRecoveryIdentity())
  const personKey = b4a.toString(getProfileBee().core.key, 'hex')
  await root.close()
  return { spaceId, personKey, snapshot: run.snapshot }
}

async function keepKey(folder, content, createdAt, identityPub) {
  const target = new FolderTarget(folder)
  await target.ready()
  await writeFolderKey(target, { content, createdAt, identityPub })
}

// A new device on onboarding: an unused identity whose worker offers the restore.
async function newDevice(t) {
  const h = home(t, 'restore-dst')
  const { root, fake } = await start(t, h, { masterSecret: crypto.randomBytes(32) })
  registerBackupRestore(fake.ipc, { storagePath: h.storage, identityKEK: () => KEK, log: quiet, lockedBy: () => null, openRecovery: createPassphraseThrottle() })
  return { h, root, fake }
}

function backupFolder(t) {
  const dir = tmpDir('restore-backup')
  t.teardown(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} }, { order: 3 })
  return dir
}

test('a backup restores onto a new device: listed, staged, put in place, and held until confirmed', async (t) => {
  const folder = backupFolder(t)
  const original = await backedUpDevice(t, folder)
  const device = await newDevice(t)

  const { snapshots, otherComputerAt } = await device.fake.call('backup:inspect', { folder, passphrase: PASS })
  t.is(snapshots.length, 1)
  t.is(snapshots[0].name, original.snapshot)
  t.is(snapshots[0].spaces, 1)
  t.is(typeof otherComputerAt, 'number', 'the list says the old computer backed up here recently')

  t.is(await codeOf(device.fake.call('backup:restore', { folder, snapshot: original.snapshot, passphrase: PASS, oldComputerGone: false })), 'NOT_AUTHORIZED', 'nothing is restored before the old computer is confirmed gone')
  t.ok(fs.readdirSync(path.join(folder, 'leases')).length > 0, 'and the old computer keeps its lease')
  t.absent(fs.existsSync(stagingPath(device.h.storage)), 'nothing was staged')

  const restored = await device.fake.call('backup:restore', { folder, snapshot: original.snapshot, passphrase: PASS, oldComputerGone: true })
  t.alike(restored, { ok: true, settings: CARRIED }, 'the carried settings go back to the renderer for main\'s groups')
  const own = JSON.parse(fs.readFileSync(path.join(device.h.root, 'settings.json'), 'utf-8'))
  t.is(own.network.downloadKBps, 333, 'the caps are the worker\'s and land in its settings at once')
  const left = JSON.parse(fs.readFileSync(path.join(device.h.root, 'restored-app-settings.json'), 'utf-8'))
  t.alike(left, { appearance: { theme: 'dark' } }, 'the app\'s groups, and only those, wait beside the data for the app')
  t.alike(device.fake.emitted('event:reconcile').map((e) => e.payload.scope), [{ kind: 'settings' }], 'every client is told to read the settings again')
  t.is(device.fake.emitted('event:storage-updated').length, 1, 'and the backup status, which holds the folder')
  t.is(own.downloads.folder, null, 'a folder that cannot be used here is not kept')
  t.is(own.backup.folder, folder, 'the restored backup is remembered')
  t.is(typeof own.backup.repoId, 'string')
  t.ok(fs.existsSync(stagingPath(device.h.storage)))
  t.alike(fs.readdirSync(path.join(folder, 'leases')), [], 'the old installation no longer holds the folder')
  await device.root.close()

  const setAside = await applyPendingIdentityChange(device.h.storage)
  t.ok(setAside, 'the unused identity was set aside')
  t.absent(fs.existsSync(stagingPath(device.h.storage)))

  const { root } = await start(t, device.h)
  t.ok(readRestoreMark(device.h.storage), 'the store says it was restored')
  t.ok(isHeld(PROFILE_BEE), 'the profile is held')
  t.is((await getProfile()).displayName, 'Original', 'the restored profile reads back')
  t.is(b4a.toString(getProfileBee().core.key, 'hex'), original.personKey, 'under the same identity')
  const spaces = await listSpaces()
  t.alike(spaces.map((s) => s.spaceId), [original.spaceId], 'the space list is back')
  const catalogName = catalogNameForSpace(original.spaceId, spaces[0])
  t.ok(isHeld(catalogName), 'and its own catalog is held')

  await waitFor(() => root.restoreCatchUp.status()?.profile?.released, 15000, { interval: 200, label: 'a solo identity is released' })
  t.absent(isHeld(catalogName), 'a space with no other member releases its catalog')
  const catalog = await ownCatalog(original.spaceId)
  t.ok(catalog.core.writable, 'which reopens writable')
  let found = false
  for await (const node of catalog.createReadStream()) if (node.key.includes('kept-file.txt')) found = true
  t.ok(found, 'with the shared file in it')
  t.is(root.backup(), null, 'no backup while the profile is held')
  t.ok(root.backupPaused(), 'which is reported as paused')
  await root.close()

  // A catalog still held on the next boot: the backup waits for it, then starts in the same session.
  await writeRestoreHold(device.h.storage, [catalogName], 'backup')
  const later = await start(t, device.h)
  await waitFor(() => later.root.backup() !== null, 15000, { interval: 200, label: 'the backup starts once the last hold is released' })
  t.absent(isHeld(catalogName))
  t.absent(later.root.backupPaused(), 'and is no longer paused')
})

test('another identity cannot read the backup', async (t) => {
  const folder = backupFolder(t)
  await backedUpDevice(t, folder)
  const device = await newDevice(t)
  const later = '2026-10-02T00:00:00.000Z'
  await keepKey(folder, await sealRecoveryKey(PASS, { createdAt: later }), later, ownRecoveryIdentity())
  t.is(await codeOf(device.fake.call('backup:inspect', { folder, passphrase: PASS })), 'BACKUP_FOREIGN_IDENTITY', 'a newer key in the folder that is not this backup\'s opens nothing')
})

test('a backup that does not rebuild is refused before anything is replaced', async (t) => {
  const folder = backupFolder(t)
  const original = await backedUpDevice(t, folder)
  const objects = path.join(folder, 'objects')
  const prefix = fs.readdirSync(objects)[0]
  fs.rmSync(path.join(objects, prefix, fs.readdirSync(path.join(objects, prefix))[0]))
  const device = await newDevice(t)
  t.is(await codeOf(device.fake.call('backup:restore', { folder, snapshot: original.snapshot, passphrase: PASS, oldComputerGone: true })), 'BACKUP_CORRUPT')
  t.absent(fs.existsSync(path.join(device.h.root, 'restore-pending.json')), 'nothing is waiting for the next boot')
})

test('a restore is refused over an identity in use', async (t) => {
  const folder = backupFolder(t)
  const original = await backedUpDevice(t, folder)
  const device = await newDevice(t)
  await setProfile({ displayName: 'In use' })
  t.is(await codeOf(device.fake.call('backup:restore', { folder, snapshot: original.snapshot, passphrase: PASS, oldComputerGone: true })), 'NOT_AUTHORIZED')
})

test('a swap interrupted part-way is finished by the next boot', async (t) => {
  const folder = backupFolder(t)
  const original = await backedUpDevice(t, folder)
  const device = await newDevice(t)
  await device.fake.call('backup:restore', { folder, snapshot: original.snapshot, passphrase: PASS, oldComputerGone: true })
  await device.root.close()
  const staging = stagingPath(device.h.storage)
  const { setAsideLockedData } = await import('../../src/shared/core/identity-set-aside.js')
  setAsideLockedData(device.h.storage)
  const first = fs.readdirSync(staging).find((name) => name !== 'CORESTORE')
  fs.renameSync(path.join(staging, first), path.join(device.h.storage, first))

  await applyPendingIdentityChange(device.h.storage)
  t.ok(fs.existsSync(path.join(device.h.storage, 'CORESTORE')))
  t.absent(fs.existsSync(staging))
  t.absent(fs.existsSync(path.join(device.h.root, 'restore-pending.json')))
  await start(t, device.h)
  t.is((await getProfile()).displayName, 'Original')
})

test('setting up the fresh identity drops a restore that never reached a restart', async (t) => {
  const folder = backupFolder(t)
  const original = await backedUpDevice(t, folder)
  const device = await newDevice(t)
  registerProfile(device.fake.ipc, { log: quiet })
  await device.fake.call('backup:restore', { folder, snapshot: original.snapshot, passphrase: PASS, oldComputerGone: true })
  await device.fake.call('profile:set', { displayName: 'Kept the new one' })
  t.absent(fs.existsSync(path.join(device.h.root, 'restore-pending.json')))
  t.absent(fs.existsSync(stagingPath(device.h.storage)))
  t.absent(fs.existsSync(path.join(device.h.root, 'identity-adopt.enc')))
  t.is(await applyPendingIdentityChange(device.h.storage), null, 'the next boot has nothing to apply')
})

test('a restore request that cannot be read is dropped, and the device boots as it was', async (t) => {
  const folder = backupFolder(t)
  const original = await backedUpDevice(t, folder)
  const device = await newDevice(t)
  await device.fake.call('backup:restore', { folder, snapshot: original.snapshot, passphrase: PASS, oldComputerGone: true })
  await device.root.close()
  fs.writeFileSync(path.join(device.h.root, 'restore-pending.json'), '{"hol')
  t.is(await applyPendingIdentityChange(device.h.storage), null)
  t.absent(fs.existsSync(stagingPath(device.h.storage)))
  t.absent(fs.existsSync(path.join(device.h.root, 'identity-adopt.enc')))
})

test('a snapshot name the backup never wrote is refused as unreadable', async (t) => {
  const folder = backupFolder(t)
  await backedUpDevice(t, folder)
  const device = await newDevice(t)
  t.is(await codeOf(device.fake.call('backup:restore', { folder, snapshot: '../mirall-backup.json', passphrase: PASS, oldComputerGone: true })), 'BACKUP_CORRUPT')
})
