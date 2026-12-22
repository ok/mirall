import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import Corestore from 'corestore'
import { setAsideLockedData } from '../../src/shared/core/identity-set-aside.js'
import { TWIN_STOP_FILE } from '../../src/shared/core/twin-stop.js'
import { resolveSecretFile } from '../../src/shared/contract/secret-files.js'
import { tmpDir } from '../helpers/bare-tmp.js'

function lockedProfile(t) {
  const root = tmpDir('identity-set-aside')
  t.teardown(() => { try { fs.rmSync(root, { recursive: true, force: true }) } catch {} })
  const storage = path.join(root, 'app-storage')
  fs.mkdirSync(path.join(storage, 'db'), { recursive: true })
  fs.writeFileSync(path.join(storage, 'CORESTORE'), 'lock')
  fs.writeFileSync(path.join(storage, 'db', 'CURRENT'), 'rocks')
  fs.writeFileSync(path.join(storage, 'install-id'), 'abc')
  for (const name of ['identity.enc', 'space-keys.enc', 'backup-state.json', 'kek.enc', 'relay-ticket.enc', 'config.json']) {
    fs.writeFileSync(path.join(root, name), name)
  }
  return { root, storage }
}

test('the locked store and the envelopes that belong to it move aside together', (t) => {
  const { root, storage } = lockedProfile(t)
  const folder = setAsideLockedData(storage, { now: new Date('2026-09-29T08:30:15.123Z') })

  t.is(folder, path.join(root, 'app-storage.locked-2026-09-29T08-30-15'))
  t.alike(fs.readdirSync(storage), [], 'the store directory stays, empty, for a fresh install')
  for (const moved of ['CORESTORE', 'install-id', path.join('db', 'CURRENT'), 'identity.enc', 'space-keys.enc', 'backup-state.json']) {
    t.ok(fs.existsSync(path.join(folder, moved)), moved)
  }
  for (const kept of ['kek.enc', 'relay-ticket.enc', 'config.json']) {
    t.ok(fs.existsSync(path.join(root, kept)), `${kept} stays: it belongs to the device, not the identity`)
  }
})

test('REGRESSION (a fresh start kept the old identity\'s write stop): the stop for another computer goes with its identity', (t) => {
  const { root, storage } = lockedProfile(t)
  fs.writeFileSync(path.join(root, TWIN_STOP_FILE), '{}')
  const folder = setAsideLockedData(storage)
  t.absent(fs.existsSync(path.join(root, TWIN_STOP_FILE)), 'the next identity may write')
  t.ok(fs.existsSync(path.join(folder, TWIN_STOP_FILE)), 'and the set-aside one still may not')
})

test('an envelope inside the store and one beside it both survive the move', (t) => {
  const { root, storage } = lockedProfile(t)
  fs.writeFileSync(path.join(storage, 'identity.enc'), 'inside')
  const folder = setAsideLockedData(storage)
  t.is(fs.readFileSync(path.join(folder, 'identity.enc'), 'utf-8'), 'inside')
  t.is(fs.readFileSync(path.join(folder, 'beside-identity.enc'), 'utf-8'), 'identity.enc')
  t.absent(fs.existsSync(path.join(root, 'identity.enc')))
})

test('a second set-aside in the same second gets its own folder', (t) => {
  const { storage } = lockedProfile(t)
  const now = new Date('2026-09-29T08:30:15Z')
  const first = setAsideLockedData(storage, { now })
  fs.writeFileSync(path.join(storage, 'CORESTORE'), 'again')
  const second = setAsideLockedData(storage, { now })
  t.not(second, first)
  t.ok(fs.existsSync(path.join(second, 'CORESTORE')))
})

const DEVICE = { 'kek.enc': 'kek', 'kek.key': 'plain kek', 'relay-ticket.enc': 'relay', 'instance-key.json': 'instance' }

function deviceFilesInside(t) {
  const { root, storage } = lockedProfile(t)
  for (const name of Object.keys(DEVICE)) fs.rmSync(path.join(root, name), { force: true })
  for (const [name, body] of Object.entries(DEVICE)) fs.writeFileSync(path.join(storage, name), body)
  return { root, storage }
}

const onDisk = { join: path.join, dirname: path.dirname, exists: fs.existsSync }

test('REGRESSION (FIX-809: start fresh swept the device files into db/): the reopened store still finds the KEK, the relay seed and the instance key', async (t) => {
  const { storage } = deviceFilesInside(t)
  setAsideLockedData(storage)

  // The next boot opens a store on the emptied directory, which has no CORESTORE.
  const store = new Corestore(storage)
  await store.ready()
  await store.close()

  for (const [name, body] of Object.entries(DEVICE)) {
    t.is(fs.readFileSync(resolveSecretFile(storage, name, onDisk), 'utf-8'), body, `${name} is where readers look`)
    t.absent(fs.existsSync(path.join(storage, 'db', name)), `${name} was not swept into db/`)
  }
})

test('device files inside the store move beside it, and a stale copy beside is kept in the folder', (t) => {
  const { root, storage } = deviceFilesInside(t)
  fs.writeFileSync(path.join(root, 'kek.enc'), 'stale')
  const folder = setAsideLockedData(storage)
  t.alike(fs.readdirSync(storage), [], 'nothing of ours is left in a store that has no CORESTORE')
  for (const [name, body] of Object.entries(DEVICE)) t.is(fs.readFileSync(path.join(root, name), 'utf-8'), body, `${name} stays with the device`)
  t.is(fs.readFileSync(path.join(folder, 'beside-kek.enc'), 'utf-8'), 'stale', 'nothing is deleted')
  t.absent(fs.existsSync(path.join(folder, 'kek.enc')), 'the device files do not go with the identity')
})

test('a move of a device file that fails is undone with the rest', (t) => {
  const { root, storage } = deviceFilesInside(t)
  fs.writeFileSync(path.join(root, 'kek.enc'), 'stale')
  const before = fs.readdirSync(storage).sort()
  const rename = (from, to) => {
    if (path.basename(to) === 'relay-ticket.enc') throw new Error('EBUSY: the relay seed is open')
    fs.renameSync(from, to)
  }
  t.exception(() => setAsideLockedData(storage, { rename }), /EBUSY/)
  t.alike(fs.readdirSync(storage).sort(), before, 'every entry is back inside')
  t.is(fs.readFileSync(path.join(root, 'kek.enc'), 'utf-8'), 'stale', 'and the copy beside is back too')
})

test('a move that fails part-way is undone, so no folder holds half an identity', (t) => {
  const { root, storage } = lockedProfile(t)
  const before = fs.readdirSync(storage).sort()
  let moves = 0
  const rename = (from, to) => {
    if (++moves === 3) throw new Error('EPERM: a handle is open')
    fs.renameSync(from, to)
  }
  t.exception(() => setAsideLockedData(storage, { rename }), /EPERM/)
  t.alike(fs.readdirSync(storage).sort(), before, 'every entry is back')
  t.ok(fs.existsSync(path.join(root, 'identity.enc')), 'and so is the envelope')
  t.alike(fs.readdirSync(root).filter((n) => n.startsWith('app-storage.locked-')), [], 'the half-filled folder is gone')
})
