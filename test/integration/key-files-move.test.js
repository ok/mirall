import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { moveKeyFilesIntoStore, readRelaySeed } from '../../src/shared/core/key-files.js'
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
