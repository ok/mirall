import test from 'brittle'
import {
  systemKeyStore, withKeyFile, keyFileStore, rememberKey, KEY_STORE_STATE, KEY_STORE_SERVICE,
} from '../../src/shared/core/key-store.js'

const KEK = 'ab'.repeat(32)
const OTHER = 'cd'.repeat(32)

function failure(code, message) {
  return Object.assign(new Error(message), { code })
}
const locked = () => failure('NoStorageAccess', 'Couldn\'t access platform storage: Secret Service: unlock prompt was dismissed')
const noStore = () => failure('PlatformFailure', 'Platform failure: DBus error: The name org.freedesktop.secrets was not provided by any .service files')

// A system store in memory, with the library's shape: one item per (service, account), and the
// failure a test sets thrown where the real store throws it.
function fakeSystem() {
  const items = new Map()
  const state = { items, opened: [], failCtor: null, failGet: null, failSet: null, failDelete: null }
  state.Entry = class {
    constructor(service, account, options) {
      if (state.failCtor) throw state.failCtor()
      state.opened.push({ service, account, options })
      this.id = service + '\n' + account
    }

    async getPassword() {
      if (state.failGet) throw state.failGet()
      return items.get(this.id) ?? null
    }

    async setPassword(value) {
      if (state.failSet) throw state.failSet()
      items.set(this.id, value)
    }

    async deletePassword() {
      if (state.failDelete) throw state.failDelete()
      return items.delete(this.id)
    }
  }
  return state
}

function fakeFile(held = null) {
  const file = { held, read: () => file.held, write: (kek) => { file.held = kek }, remove: () => { file.held = null } }
  return file
}

test('the item is one per data folder, under the app\'s service name, and only in the Secret Service on Linux', async (t) => {
  const sys = fakeSystem()
  const a = systemKeyStore({ Entry: sys.Entry, account: '/data/a/app-storage' })
  const b = systemKeyStore({ Entry: sys.Entry, account: '/data/b/app-storage' })
  t.alike(await a.write(KEK), { stored: true })
  t.alike(await a.read(), { kek: KEK, state: null })
  t.alike(await b.read(), { kek: null, state: KEY_STORE_STATE.MISSING }, 'another folder has its own item')
  t.alike(sys.opened[0], { service: KEY_STORE_SERVICE, account: '/data/a/app-storage', options: { linux: { store: 'secret-service' } } })
})

test('a read tells no item, a locked store and no store apart', async (t) => {
  const sys = fakeSystem()
  const store = systemKeyStore({ Entry: sys.Entry, account: 'x' })
  t.alike(await store.read(), { kek: null, state: KEY_STORE_STATE.MISSING })
  sys.items.set(KEY_STORE_SERVICE + '\nx', 'not a key')
  t.alike(await store.read(), { kek: null, state: KEY_STORE_STATE.MISSING }, 'an item that is no key is no item')
  sys.failGet = locked
  t.alike(await store.read(), { kek: null, state: KEY_STORE_STATE.LOCKED })
  sys.failGet = null
  sys.failCtor = noStore
  t.alike(await store.read(), { kek: null, state: KEY_STORE_STATE.NONE }, 'where no store answers the constructor throws')
})

test('a write that fails says why and never throws', async (t) => {
  const sys = fakeSystem()
  const store = systemKeyStore({ Entry: sys.Entry, account: 'x' })
  sys.failSet = locked
  const refused = await store.write(KEK)
  t.is(refused.stored, false)
  t.is(refused.state, KEY_STORE_STATE.LOCKED)
  t.ok(refused.reason.includes('unlock prompt was dismissed'))
  sys.failCtor = noStore
  t.is((await store.write(KEK)).state, KEY_STORE_STATE.NONE)
})

test('with no store answering, the key is kept in the file and read from it', async (t) => {
  const sys = fakeSystem()
  sys.failCtor = noStore
  const file = fakeFile()
  const store = withKeyFile(systemKeyStore({ Entry: sys.Entry, account: 'x' }), file)
  t.alike(await store.read(), { kek: null, state: KEY_STORE_STATE.NONE }, 'nothing yet, and the store may still come up')
  t.alike(await store.write(KEK), { stored: true, weak: true })
  t.is(file.held, KEK)
  t.alike(await store.read(), { kek: KEK, state: null, weak: true })
})

test('a locked store never weakens to the file', async (t) => {
  const sys = fakeSystem()
  sys.failSet = locked
  const file = fakeFile()
  const store = withKeyFile(systemKeyStore({ Entry: sys.Entry, account: 'x' }), file)
  t.is((await store.write(KEK)).stored, false)
  t.is(file.held, null, 'no file was written')
})

test('once the store takes the key, the file goes', async (t) => {
  const sys = fakeSystem()
  const file = fakeFile(KEK)
  const store = withKeyFile(systemKeyStore({ Entry: sys.Entry, account: 'x' }), file)
  t.alike(await store.read(), { kek: KEK, state: null, weak: true }, 'the file still opens a system whose store has no item yet')
  t.alike(await store.write(KEK), { stored: true })
  t.is(file.held, null)
  t.alike(await store.read(), { kek: KEK, state: null }, 'now from the store')
})

test('the file alone is a store whose protection is weak', async (t) => {
  const file = fakeFile()
  const store = keyFileStore(file)
  t.alike(await store.read(), { kek: null, state: KEY_STORE_STATE.MISSING })
  t.alike(await store.write(KEK), { stored: true, weak: true })
  t.alike(await store.read(), { kek: KEK, state: null })
})

test('the key that opened the identity is stored when missing or different, and left when held', async (t) => {
  const sys = fakeSystem()
  const store = systemKeyStore({ Entry: sys.Entry, account: 'x' })
  let writes = 0
  const counted = { read: store.read, write: (kek) => { writes++; return store.write(kek) } }
  t.alike(await rememberKey(counted, KEK), { stored: true })
  t.alike(await rememberKey(counted, KEK), { stored: true, held: true })
  t.is(writes, 1, 'the held key is not written again')
  t.alike(await rememberKey(counted, OTHER), { stored: true }, 'a different key replaces it')
  t.alike(await store.read(), { kek: OTHER, state: null })
  sys.failGet = locked
  sys.failSet = locked
  t.is((await rememberKey(counted, KEK)).stored, false, 'a locked store reports, never throws')
})

test('a removed key is gone from the store, and removing none is no failure', async (t) => {
  const sys = fakeSystem()
  const store = systemKeyStore({ Entry: sys.Entry, account: 'x' })
  await store.write(KEK)
  t.alike(await store.remove(), { removed: true })
  t.alike(await store.read(), { kek: null, state: KEY_STORE_STATE.MISSING })
  t.alike(await store.remove(), { removed: true }, 'nothing was there')
  await store.write(KEK)
  sys.failDelete = locked
  const refused = await store.remove()
  t.is(refused.removed, false)
  t.is(refused.state, KEY_STORE_STATE.LOCKED, 'a locked store says so and never throws')
  sys.failDelete = null
  t.alike(await store.read(), { kek: KEK, state: null }, 'and still holds the key')
})

test('removing the key takes the file with it, wherever the key was kept', async (t) => {
  const sys = fakeSystem()
  const kept = fakeFile(KEK)
  sys.items.set(KEY_STORE_SERVICE + '\nx', KEK)
  t.alike(await withKeyFile(systemKeyStore({ Entry: sys.Entry, account: 'x' }), kept).remove(), { removed: true })
  t.is(kept.held, null)
  t.is(sys.items.size, 0)

  const none = fakeSystem()
  none.failCtor = noStore
  const only = fakeFile(KEK)
  t.alike(await withKeyFile(systemKeyStore({ Entry: none.Entry, account: 'x' }), only).remove(), { removed: true }, 'with no store the file was the only copy')
  t.is(only.held, null)

  const shut = fakeSystem()
  shut.failDelete = locked
  t.is((await withKeyFile(systemKeyStore({ Entry: shut.Entry, account: 'x' }), fakeFile()).remove()).removed, false, 'a locked store is reported')

  const alone = fakeFile(KEK)
  t.alike(await keyFileStore(alone).remove(), { removed: true })
  t.is(alone.held, null)
})

// REGRESSION (FIX-KEYFILE-1: one failed keyring write put the key in a plain file, and the key read
// back from that file counted as stored, so the keyring was never asked again)
test('REGRESSION (FIX-KEYFILE-1): a store that answers and fails one write gets no key file', async (t) => {
  const sys = fakeSystem()
  sys.failSet = () => failure('PlatformFailure', 'Platform failure: DBus error: timed out')
  const file = fakeFile()
  const store = withKeyFile(systemKeyStore({ Entry: sys.Entry, account: 'x' }), file)
  t.is((await rememberKey(store, KEK)).stored, false, 'the failure is reported')
  t.is(file.held, null, 'and the key is in no file')
  sys.failSet = null
  t.alike(await rememberKey(store, KEK), { stored: true }, 'the next opening stores it')
})

test('REGRESSION (FIX-KEYFILE-1): a key left in the file moves to the store once it answers', async (t) => {
  for (const alsoInStore of [false, true]) {
    const sys = fakeSystem()
    const file = fakeFile(KEK)
    if (alsoInStore) sys.items.set(KEY_STORE_SERVICE + '\nx', KEK)
    const store = withKeyFile(systemKeyStore({ Entry: sys.Entry, account: 'x' }), file)
    t.alike(await rememberKey(store, KEK), { stored: true })
    t.is(file.held, null, 'the file is gone')
    t.alike(await store.read(), { kek: KEK, state: null })
  }
})

test('REGRESSION (FIX-SERVICE-OFF-KEY: a keyring that did not answer had its key reported as removed)', async (t) => {
  const sys = fakeSystem()
  sys.items.set(KEY_STORE_SERVICE + '\nx', KEK)
  sys.failDelete = noStore
  const gone = await withKeyFile(systemKeyStore({ Entry: sys.Entry, account: 'x' }), fakeFile()).remove()
  t.is(gone.removed, false, 'with no file, the keyring may hold the key')
  t.is(gone.state, KEY_STORE_STATE.NONE)
})
