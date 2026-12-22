import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { bootSwarms } from '../helpers/swarms.js'
import { createFakeIpc } from '../helpers/fake-ipc.js'
import { tmpDir } from '../helpers/bare-tmp.js'
import { registerNetwork } from '../../src/worker/ipc/network.js'
import { openRelaySeed } from '../../src/shared/core/relay-seed.js'
import { SECRET_FILE, STORE_MARKER } from '../../src/shared/contract/secret-files.js'
import { CODES } from '../../src/shared/contract/errors.js'
import { setManagedOverlay, resetManagedOverlay } from '../../src/shared/core/managed-overlay.js'

const RELAY_KEY = 'usdgj55ym13jkwz7nyrn4tf9yog5ocqhgbzpmiapfunqoj398xqo'
const TICKET = 'ygqac38xcbqmffk19weyomkrzhny5qbt5oag7iqzbwscj4b88h7758musqus5hrut9afmj5qjorsaigcrtpumig5gg4af6i4uzxjjm1qhz55ppy'
const MEMBER_SEED = '9d73b3a76df0938ff055a76e4c096c54cc245b35d4db31b582faba9dde94ae4e'
const KEK = 'ab'.repeat(32)

async function setup(t) {
  await bootSwarms(t)
  const storagePath = path.join(tmpDir('mirall-test-relay-ticket'), 'app-storage')
  fs.mkdirSync(storagePath, { recursive: true })
  fs.writeFileSync(path.join(storagePath, STORE_MARKER), '')
  const fake = createFakeIpc()
  registerNetwork(fake.ipc, { applyRelayConfig: () => ({ applied: 0 }), storagePath, identityKEK: () => KEK })
  return { fake, vault: path.join(storagePath, SECRET_FILE.RELAY_TICKET) }
}

test('a pasted relay input is checked without a secret in the answer', async (t) => {
  const { fake, vault } = await setup(t)

  t.alike(await fake.call('network:check-relay-ticket', { input: RELAY_KEY }), { ok: true, kind: 'open', publicKey: RELAY_KEY })
  t.alike(await fake.call('network:check-relay-ticket', { input: TICKET }), { ok: true, kind: 'private', publicKey: RELAY_KEY })
  t.alike(await fake.call('network:check-relay-ticket', { input: TICKET.slice(0, 110) }), { ok: false, code: 'incomplete-invite' })
  t.absent(fs.existsSync(vault), 'a check stores nothing')
})

test('a private ticket is sealed into the vault before the slot is stored', async (t) => {
  const { fake, vault } = await setup(t)

  const reply = await fake.call('network:set-relay-ticket', { input: TICKET, label: 'Studio relay', mode: 'auto' })

  t.is(reply.ok, true)
  t.is(openRelaySeed(fs.readFileSync(vault), KEK), MEMBER_SEED)
  t.is(reply.network.relay.kind, 'private')
  t.is(reply.network.relay.publicKey, RELAY_KEY)
  t.is(reply.network.relay.label, 'Studio relay')
  t.is(reply.identityChanged, true, 'a member identity needs the restart')
  t.absent(JSON.stringify(reply).includes(MEMBER_SEED), 'the answer carries no secret')
  t.ok(fake.emitted('event:reconcile').length > 0, 'every client is told the setting changed')
})

test('an open relay and a removal both clear the vault', async (t) => {
  const { fake, vault } = await setup(t)
  await fake.call('network:set-relay-ticket', { input: TICKET, label: 'Studio relay', mode: 'auto' })

  const open = await fake.call('network:set-relay-ticket', { input: RELAY_KEY, label: 'Open relay' })
  t.is(open.network.relay.kind, 'open')
  t.absent(fs.existsSync(vault))

  await fake.call('network:set-relay-ticket', { input: TICKET, label: 'Studio relay' })
  const removed = await fake.call('network:set-relay-ticket', {})
  t.is(removed.network.relay, null)
  t.absent(fs.existsSync(vault))
})

test('an input that does not decode changes nothing', async (t) => {
  const { fake, vault } = await setup(t)

  t.alike(await fake.call('network:set-relay-ticket', { input: 'hello', label: 'x' }), { ok: false, code: 'invalid-format' })
  t.absent(fs.existsSync(vault))
  t.is((await fake.call('network:set-relay-ticket', {})).network.relay, null)
})

test('a vault only the app can open is not overwritten', async (t) => {
  const { fake, vault } = await setup(t)
  const appOnly = Buffer.from([1, 2, 3, 4, 5])
  fs.writeFileSync(vault, appOnly)

  const refusal = await fake.call('network:set-relay-ticket', { input: TICKET, label: 'Studio relay', mode: 'auto' }).catch((err) => err)

  t.is(refusal.code, CODES.RELAY_SEED_NEEDS_APP)

  t.alike(fs.readFileSync(vault), appOnly)
})

test('REGRESSION (a refused relay change touched the seed): a locked mode leaves the stored seed as it was', async (t) => {
  const { fake, vault } = await setup(t)
  await fake.call('network:set-relay-ticket', { input: TICKET, label: 'Studio relay', mode: 'auto' })
  const sealed = fs.readFileSync(vault)
  setManagedOverlay({ settings: { 'network.relayMode': 'always' } })
  t.teardown(resetManagedOverlay)

  for (const args of [{ input: RELAY_KEY, label: 'Open relay', mode: 'auto' }, { input: TICKET, label: 'Again', mode: 'auto' }, { mode: 'auto' }]) {
    const refusal = await fake.call('network:set-relay-ticket', args).catch((err) => err)
    t.is(refusal.code, CODES.MANAGED_LOCKED)
    t.ok(fs.existsSync(vault) && fs.readFileSync(vault).equals(sealed), 'the seed is untouched')
  }
})
