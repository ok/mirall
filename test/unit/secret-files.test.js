import test from 'brittle'
import path from 'path'
import { SECRET_FILE, resolveSecretFile, placeSecretFile } from '../../src/shared/contract/secret-files.js'

const STORAGE = path.join('/data', 'mirall', 'app-storage')

function resolver(existing) {
  const set = new Set(existing)
  return { join: path.join, dirname: path.dirname, exists: (p) => set.has(p) }
}

test('every secret file resolves inside the store when it is there', (t) => {
  for (const name of Object.values(SECRET_FILE)) {
    const inside = path.join(STORAGE, name)
    t.is(resolveSecretFile(STORAGE, name, resolver([inside, path.join('/data', 'mirall', name)])), inside, name)
  }
})

test('a secret file inside nowhere resolves beside the store, where writers create it', (t) => {
  for (const name of Object.values(SECRET_FILE)) {
    t.is(resolveSecretFile(STORAGE, name, resolver([])), path.join('/data', 'mirall', name), name)
  }
})

test('a file only beside the store stays beside it', (t) => {
  const beside = path.join('/data', 'mirall', SECRET_FILE.IDENTITY)
  t.is(resolveSecretFile(STORAGE, SECRET_FILE.IDENTITY, resolver([beside])), beside)
})

test('the file names are fixed', (t) => {
  t.alike({ ...SECRET_FILE }, {
    IDENTITY: 'identity.enc',
    KEK: 'kek.enc',
    SPACE_KEYS: 'space-keys.enc',
    RELAY_TICKET: 'relay-ticket.enc',
    MANAGED: 'managed.enc',
    INSTANCE: 'instance-key.json',
  })
})

const BESIDE = (name) => path.join('/data', 'mirall', name)
const INSIDE = (name) => path.join(STORAGE, name)

test('a file that exists is written where it is, whichever place the identity is in', (t) => {
  for (const name of [SECRET_FILE.SPACE_KEYS, SECRET_FILE.RELAY_TICKET]) {
    t.alike(placeSecretFile(STORAGE, name, resolver([BESIDE(name), INSIDE(SECRET_FILE.IDENTITY)])),
      { file: BESIDE(name), exists: true, inStore: false }, `${name} beside a store whose identity is inside`)
    t.alike(placeSecretFile(STORAGE, name, resolver([INSIDE(name), BESIDE(SECRET_FILE.IDENTITY)])),
      { file: INSIDE(name), exists: true, inStore: true }, `${name} inside a store whose identity is beside`)
    t.is(placeSecretFile(STORAGE, name, resolver([INSIDE(name), BESIDE(name)])).file, INSIDE(name), 'inside wins, as for a reader')
  }
})

test('a new file follows the store\'s identity', (t) => {
  for (const name of [SECRET_FILE.SPACE_KEYS, SECRET_FILE.RELAY_TICKET]) {
    t.alike(placeSecretFile(STORAGE, name, resolver([INSIDE(SECRET_FILE.IDENTITY)])), { file: INSIDE(name), exists: false, inStore: true })
    t.alike(placeSecretFile(STORAGE, name, resolver([BESIDE(SECRET_FILE.IDENTITY)])), { file: BESIDE(name), exists: false, inStore: false })
    t.alike(placeSecretFile(STORAGE, name, resolver([])), { file: BESIDE(name), exists: false, inStore: false }, 'no identity yet: beside')
  }
})
