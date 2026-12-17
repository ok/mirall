import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import os from 'bare-os'
import { moveKeyFilesIntoStore, readRelaySeed, keyFile } from '../../src/shared/core/key-files.js'
import { sealRelaySeed } from '../../src/shared/core/relay-seed.js'
import { applyPendingIdentityChange, requestSetAside } from '../../src/shared/core/identity-adopt.js'
import { IDENTITY_GUARD } from '../../src/shared/contract/secret-files.js'
import { tmpDir } from '../helpers/bare-tmp.js'

function profile(t, { store = true } = {}) {
  const root = tmpDir('key-files-move', t)
  const storage = path.join(root, 'app-storage')
  fs.mkdirSync(storage, { recursive: true })
  if (store) fs.writeFileSync(path.join(storage, 'CORESTORE'), 'lock')
  return { root, storage }
}

test('the organization record and the instance key move inside once the store exists', (t) => {
  const { root, storage } = profile(t)
  for (const name of ['managed.enc', 'instance-key.json']) fs.writeFileSync(path.join(root, name), name)
  moveKeyFilesIntoStore(storage)
  for (const name of ['managed.enc', 'instance-key.json']) {
    t.is(fs.readFileSync(path.join(storage, name), 'utf8'), name, `${name} is inside`)
    t.absent(fs.existsSync(path.join(root, name)), 'and gone from beside')
  }
})

test('nothing moves into a store directory without CORESTORE, which hypercore-storage would sweep into db/', (t) => {
  const { root, storage } = profile(t, { store: false })
  fs.writeFileSync(path.join(root, 'managed.enc'), 'm')
  moveKeyFilesIntoStore(storage)
  t.ok(fs.existsSync(path.join(root, 'managed.enc')))
  t.absent(fs.existsSync(path.join(storage, 'managed.enc')))
})

test('a stale copy beside goes when one is already inside, which writers used', (t) => {
  const { root, storage } = profile(t)
  fs.writeFileSync(path.join(storage, 'instance-key.json'), 'inside')
  fs.writeFileSync(path.join(root, 'instance-key.json'), 'stale')
  moveKeyFilesIntoStore(storage)
  t.is(fs.readFileSync(path.join(storage, 'instance-key.json'), 'utf8'), 'inside')
  t.absent(fs.existsSync(path.join(root, 'instance-key.json')))
})

test('the guard alone is no identity data: a set-aside request on an empty store moves nothing', async (t) => {
  const { root, storage } = profile(t, { store: false })
  fs.writeFileSync(path.join(root, 'identity.enc'), IDENTITY_GUARD)
  requestSetAside(storage)
  t.is(await applyPendingIdentityChange(storage), null, 'no folder is made')
  t.ok(fs.existsSync(path.join(root, 'identity.enc')), 'and the guard stays')
})

const SEED = '9d73b3a76df0938ff055a76e4c096c54cc245b35d4db31b582faba9dde94ae4e'
const KEK = 'ab'.repeat(32)

test('the back end reads a sealed relay seed itself, inside the store or beside it', (t) => {
  const { root, storage } = profile(t)
  fs.writeFileSync(path.join(root, 'relay-ticket.enc'), sealRelaySeed(SEED, KEK))
  t.is(readRelaySeed(storage, KEK), SEED, 'beside')
  fs.renameSync(path.join(root, 'relay-ticket.enc'), path.join(storage, 'relay-ticket.enc'))
  t.is(readRelaySeed(storage, KEK), SEED, 'inside')
})

test('a relay seed only main can open, or one under another key, reads as none', (t) => {
  const { storage } = profile(t)
  t.is(readRelaySeed(storage, KEK), null, 'no vault')
  fs.writeFileSync(path.join(storage, 'relay-ticket.enc'), 'a safeStorage blob')
  t.is(readRelaySeed(storage, KEK), null, 'safeStorage: main hands the seed over instead')
  fs.writeFileSync(path.join(storage, 'relay-ticket.enc'), sealRelaySeed(SEED, 'cd'.repeat(32)))
  t.is(readRelaySeed(storage, KEK), null, 'another key')
})

test('the key file is the owner\'s alone, holds only a key, and goes when removed', (t) => {
  const { storage } = profile(t)
  const kek = 'ab'.repeat(32)
  const file = keyFile(storage)
  t.is(file.read(), null, 'none yet')
  file.write(kek)
  const onDisk = path.join(storage, 'kek.key')
  t.is(file.read(), kek)
  if (os.platform() !== 'win32') t.is(fs.statSync(onDisk).mode & 0o777, 0o600)
  t.absent(fs.existsSync(onDisk + '.tmp'), 'put in place by a rename')
  file.write('cd'.repeat(32))
  t.is(file.read(), 'cd'.repeat(32), 'a new key replaces it')
  fs.writeFileSync(onDisk, 'not a key')
  t.is(file.read(), null, 'anything but a key reads as none')
  file.remove()
  t.absent(fs.existsSync(onDisk))
  file.remove()
})

test('the key file is found beside the store after a set-aside, and a write leaves one copy', (t) => {
  const { root, storage } = profile(t, { store: false })
  const kek = 'ab'.repeat(32)
  const file = keyFile(storage)
  fs.writeFileSync(path.join(root, 'kek.key'), kek + '\n')
  t.is(file.read(), kek, 'read beside, where a set-aside leaves the device\'s files')
  file.write('cd'.repeat(32))
  t.ok(fs.existsSync(path.join(root, 'kek.key')), 'written beside while the store does not exist')
  t.absent(fs.existsSync(path.join(storage, 'kek.key')), 'never into a directory hypercore-storage would sweep')
  fs.writeFileSync(path.join(storage, 'CORESTORE'), 'lock')
  file.write(kek)
  t.is(fs.readFileSync(path.join(storage, 'kek.key'), 'utf8').trim(), kek, 'inside once the store exists')
  t.absent(fs.existsSync(path.join(root, 'kek.key')), 'and the copy beside is gone')
  fs.writeFileSync(path.join(root, 'kek.key'), kek + '\n')
  file.remove()
  t.absent(fs.existsSync(path.join(storage, 'kek.key')) || fs.existsSync(path.join(root, 'kek.key')), 'removed in both places')
})
