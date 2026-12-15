import test from 'brittle'
import b4a from 'b4a'
import fs from 'bare-fs'
import path from 'bare-path'
import { openStore, getStore, setMasterSecret, getSpaceKeysVaultKey } from '../../src/shared/core/store.js'
import { wrap, unwrap, seal, open } from '../../src/shared/core/identity-envelope.js'
import {
  initSpaceKeys, putContentKey, getContentKeyForEpoch, listContentKeys,
} from '../../src/shared/spaces/space-keys.js'
import { tmpDir } from '../helpers/bare-tmp.js'

// The vault's on-disk shape: inside the store, in the v2 envelope. Its plaintext stays v1 (one bare
// hex key per space) while every entry is at epoch 0; the first entry past epoch 0 moves it to v2. A
// vault found beside the store, or in the v1 envelope, is rewritten inside in v2 when it is read.

const K = (byte) => b4a.from(byte.repeat(32), 'hex')
const SPACE = 'deadbeef00000000'

async function bootStore(t, label) {
  const root = tmpDir(`vault-${label}`)
  const storagePath = path.join(root, 'app-storage')
  t.teardown(async () => {
    try { await getStore().close() } catch {}
    try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
  })
  await openStore(storagePath)
  setMasterSecret(b4a.from('55'.repeat(32), 'hex'))
  await initSpaceKeys()
  return { inside: path.join(storagePath, 'space-keys.enc'), beside: path.join(root, 'space-keys.enc') }
}

function writeEnvelope(file, plainObj) {
  const { nonce, ciphertext } = wrap(b4a.from(JSON.stringify(plainObj)), getSpaceKeysVaultKey())
  fs.writeFileSync(file, JSON.stringify({ v: 1, nonce: b4a.toString(nonce, 'base64'), ciphertext: b4a.toString(ciphertext, 'base64') }))
}

function readPlaintext(file) {
  const env = JSON.parse(b4a.toString(fs.readFileSync(file)))
  const box = { nonce: b4a.from(env.nonce, 'base64'), ciphertext: b4a.from(env.ciphertext, 'base64') }
  const plain = env.v === 2 ? open(box, getSpaceKeysVaultKey(), b4a.from('mirall-space-keys|2')) : unwrap(box, getSpaceKeysVaultKey())
  return JSON.parse(b4a.toString(plain))
}

test('a v1 space-keys.enc beside the store moves inside, reads as epoch 0, and keeps v1 plaintext while every entry is at epoch 0', async (t) => {
  const { inside: file, beside } = await bootStore(t, 'v1-upgrade')
  writeEnvelope(beside, { v: 1, entries: { [SPACE]: 'aa'.repeat(32) } })

  await initSpaceKeys()
  t.is(envelopeVersion(file), 2, 'rewritten inside the store, in the v2 envelope')
  t.absent(fs.existsSync(beside), 'and the copy beside is gone')
  t.alike(getContentKeyForEpoch(SPACE, 0), K('aa'), 'the v1 entry is readable')
  t.is(getContentKeyForEpoch(SPACE, 1), null, 'no later epoch exists')
  t.is(getContentKeyForEpoch('unknown', 0), null)

  await putContentKey('cafe000000000000', K('bb'))
  const onDisk = readPlaintext(file)
  t.alike(onDisk, { v: 1, entries: { [SPACE]: 'aa'.repeat(32), cafe000000000000: 'bb'.repeat(32) } }, 'still the v1 plaintext')

  await initSpaceKeys()
  t.alike(getContentKeyForEpoch(SPACE, 0), K('aa'), 'the file re-reads the same key')
  t.alike(getContentKeyForEpoch('cafe000000000000', 0), K('bb'))
})

test('a new vault is v2 inside the store, and its plaintext moves to v2 past epoch 0', async (t) => {
  const { inside: file, beside } = await bootStore(t, 'envelope')
  await putContentKey(SPACE, K('aa'))
  t.is(envelopeVersion(file), 2)
  t.is(readPlaintext(file).v, 1)
  await putContentKey(SPACE, K('bb'), { epoch: 1 })
  t.is(readPlaintext(file).v, 2)
  t.absent(fs.existsSync(beside), 'nothing is written beside the store')
})

test('putContentKey at a higher epoch keeps the old key in history and listContentKeys returns both', async (t) => {
  const { inside: file } = await bootStore(t, 'advance')
  await putContentKey(SPACE, K('aa'))
  await putContentKey(SPACE, K('bb'), { epoch: 1 })
  t.alike(getContentKeyForEpoch(SPACE, 0), K('aa'), 'the epoch-0 key is still held')
  t.alike(getContentKeyForEpoch(SPACE, 1), K('bb'))
  t.is(listContentKeys().length, 2, 'the leftover probe sees history keys')
  t.alike(readPlaintext(file).entries[SPACE], { epoch: 1, key: 'bb'.repeat(32), history: [{ epoch: 0, key: 'aa'.repeat(32) }] })

  await initSpaceKeys()
  t.alike(getContentKeyForEpoch(SPACE, 0), K('aa'), 'history survives a reopen')
})

test('a different key put at the current epoch replaces it, so a wrong first grant is recoverable', async (t) => {
  const { inside: file } = await bootStore(t, 'replace')
  await putContentKey(SPACE, K('aa'))
  await putContentKey(SPACE, K('bb'))
  t.alike(getContentKeyForEpoch(SPACE, 0), K('bb'), 'replaced in memory')
  t.is(readPlaintext(file).entries[SPACE], 'bb'.repeat(32), 'and on disk')
  await putContentKey(SPACE, K('cc'), { epoch: 2 })
  await putContentKey(SPACE, K('dd'), { epoch: 1 })
  t.alike(getContentKeyForEpoch(SPACE, 1), K('dd'), 'a lower epoch replaces the current key')
  t.is(getContentKeyForEpoch(SPACE, 2), null, 'and drops the later one')
  t.alike(getContentKeyForEpoch(SPACE, 0), K('bb'), 'keeping the earlier ones')
})

test('the same epoch-0 key re-put (a re-grant) is a no-op that still persists cleanly', async (t) => {
  const { inside: file } = await bootStore(t, 'regrant')
  await putContentKey(SPACE, K('aa'))
  await putContentKey(SPACE, K('aa'))
  await putContentKey(SPACE, K('aa'), { epoch: 0 })
  t.is(readPlaintext(file).entries[SPACE], 'aa'.repeat(32))
  t.is(listContentKeys().length, 1)
})

test('the reserved person slot survives a rewrite by a build that does not read it', async (t) => {
  const { inside: file } = await bootStore(t, 'person-slot')
  const person = 'bb'.repeat(32)
  writeEnvelope(file, { v: 1, entries: { [SPACE]: 'aa'.repeat(32) }, person })
  await initSpaceKeys()

  await putContentKey('feedface00000000', K('cc'))
  const after = readPlaintext(file)
  t.is(after.person, person, 'the slot is written back untouched')
  t.is(Object.keys(after.entries).length, 2, 'and the new key is there beside it')
})

function writeV2Envelope(file, plainObj, aad = 'mirall-space-keys|2') {
  const { nonce, ciphertext } = seal(b4a.from(JSON.stringify(plainObj)), getSpaceKeysVaultKey(), b4a.from(aad))
  fs.writeFileSync(file, JSON.stringify({ v: 2, nonce: b4a.toString(nonce, 'base64'), ciphertext: b4a.toString(ciphertext, 'base64') }))
}

const envelopeVersion = (file) => JSON.parse(b4a.toString(fs.readFileSync(file))).v

test('a v2 outer envelope opens, and the next write keeps it v2 and readable', async (t) => {
  const { inside: file } = await bootStore(t, 'outer-v2')
  writeV2Envelope(file, { v: 1, entries: { [SPACE]: 'aa'.repeat(32) } })
  await initSpaceKeys()
  t.alike(getContentKeyForEpoch(SPACE, 0), K('aa'))

  await putContentKey('feedface00000000', K('cc'))
  t.is(envelopeVersion(file), 2, 'a file is rewritten in the envelope it has')
  await initSpaceKeys()
  t.alike(getContentKeyForEpoch(SPACE, 0), K('aa'))
  t.alike(getContentKeyForEpoch('feedface00000000', 0), K('cc'))
})

test('a v1 envelope inside the store, as a restore leaves it, is rewritten in v2 when read', async (t) => {
  const { inside, beside } = await bootStore(t, 'inside-v1')
  writeEnvelope(inside, { v: 1, entries: { [SPACE]: 'aa'.repeat(32) } })
  await initSpaceKeys()
  t.is(envelopeVersion(inside), 2)
  t.alike(readPlaintext(inside).entries[SPACE], 'aa'.repeat(32), 'with the same keys')
  t.absent(fs.existsSync(beside))
})

test('a new vault reads back after a restart', async (t) => {
  const { inside } = await bootStore(t, 'new-inside')
  await putContentKey(SPACE, K('aa'))
  await putContentKey('feedface00000000', K('cc'))
  await initSpaceKeys()
  t.alike(getContentKeyForEpoch(SPACE, 0), K('aa'))
  t.alike(getContentKeyForEpoch('feedface00000000', 0), K('cc'))
  t.is(envelopeVersion(inside), 2)
})

test('a v2 outer envelope under another header does not open', async (t) => {
  const { inside: file } = await bootStore(t, 'outer-v2-aad')
  writeV2Envelope(file, { v: 1, entries: { [SPACE]: 'aa'.repeat(32) } }, 'mirall-space-keys|3')
  await t.exception(initSpaceKeys(), /unlock failed/)
})

test('space-keys.enc inside the store is read before the one beside it, which then goes', async (t) => {
  const { inside, beside } = await bootStore(t, 'inside')
  writeEnvelope(beside, { v: 1, entries: { [SPACE]: 'aa'.repeat(32) } })
  writeEnvelope(inside, { v: 1, entries: { [SPACE]: 'bb'.repeat(32) } })
  await initSpaceKeys()
  t.alike(getContentKeyForEpoch(SPACE, 0), K('bb'))
  t.absent(fs.existsSync(beside), 'a stale copy beside is removed once the one inside opened')

  await putContentKey(SPACE, K('cc'))
  t.alike(readPlaintext(inside).entries[SPACE], 'cc'.repeat(32), 'writes go where the vault was read from')
})
