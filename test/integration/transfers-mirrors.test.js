import test from 'brittle'
import { setupSelfMirror } from '../helpers/owned.js'
import { registerTransfers } from '../../src/worker/ipc/transfers.js'
import { registerForeignFolders } from '../../src/worker/ipc/foreign-folders.js'
import { getOverlay } from '../../src/shared/transfer/overlay/overlay-instance.js'
import { publishMirror } from '../../src/shared/folders/mirror-records.js'
import { setForeignEnabled } from '../../src/shared/folders/foreign-verbs.js'
import { pauseMount } from '../../src/shared/folders/foreign-pause.js'
import { runMaterializeTick } from '../../src/shared/folders/mirror-pass.js'
import { getForeignMount } from '../../src/shared/folders/mount-store.js'

// A folder this device mirrors is one row of the transfers list while it is not complete here, in
// the state a single download would be in.
const noLog = { warn() {}, debug() {}, info() {}, error() {} }

async function setup(t, files = { 'a.txt': 'x' }) {
  const ctx = await setupSelfMirror(t, { name: 'Dailies', files })
  await publishMirror(ctx.spaceId, ctx.share.id, { state: 'syncing' })
  registerTransfers(ctx.fake.ipc, { log: noLog })
  registerForeignFolders(ctx.fake.ipc, { log: noLog, intents: null })
  const mirrors = async () => (await ctx.fake.call('transfers:list', {})).flatMap((g) => g.mirrors)
  const tick = () => runMaterializeTick(ctx.spaceId, ctx.share.id)
  return { ...ctx, shareId: ctx.share.id, mirrors, tick }
}

// Every fetch fails, as a holder serving bytes that do not match their hash does.
function badHolder(t) {
  const overlay = getOverlay()
  const inner = overlay.fetchFile
  const state = { bad: true, calls: 0 }
  overlay.fetchFile = async (hash, opts) => {
    if (!state.bad) return inner(hash, opts)
    state.calls++
    const e = new Error('served bytes do not match'); e.code = 'EHASHMISMATCH'; throw e
  }
  t.teardown(() => { overlay.fetchFile = inner })
  return state
}

test('a mirrored folder with files still to come is one row in its space', async (t) => {
  const p = await setup(t, { 'a.txt': 'x', 'b.txt': 'y' })
  const groups = await p.fake.call('transfers:list', {})
  t.is(groups.length, 1)
  t.is(groups[0].spaceId, p.spaceId)
  t.alike(groups[0].downloads, [])
  t.is(groups[0].mirrors.length, 1, 'one row, whatever number of files is missing')
  const [row] = groups[0].mirrors
  t.alike([row.shareId, row.name, row.state, row.ownerKey], [p.shareId, 'Dailies', 'syncing', p.share.owner])
})

test('a mirrored folder that is whole is not a transfer', async (t) => {
  const p = await setup(t)
  await p.tick()
  t.alike(await p.fake.call('transfers:list', {}), [])
})

test('a mirror paused while short of files stays listed, and one paused while whole does not', async (t) => {
  const p = await setup(t)
  await setForeignEnabled(p.spaceId, p.shareId, false)
  t.is((await getForeignMount(p.spaceId, p.shareId)).pausedIncomplete, true)
  t.alike((await p.mirrors()).map((m) => m.state), ['paused'])

  await setForeignEnabled(p.spaceId, p.shareId, false)
  t.is((await getForeignMount(p.spaceId, p.shareId)).pausedIncomplete, true, 'a second pause does not re-decide it')

  await setForeignEnabled(p.spaceId, p.shareId, true)
  t.is((await getForeignMount(p.spaceId, p.shareId)).pausedIncomplete, false, 'cleared by the resume')
  await p.tick()
  await setForeignEnabled(p.spaceId, p.shareId, false)
  t.is((await getForeignMount(p.spaceId, p.shareId)).pausedIncomplete, false)
  t.alike(await p.mirrors(), [], 'nothing was left to transfer')
})

test('a mirror the disk stopped is listed as stopped, with its reason', async (t) => {
  const p = await setup(t)
  await pauseMount(await getForeignMount(p.spaceId, p.shareId), 'paused-enospc', 'TRANSFER_DISK_FULL')
  const [row] = await p.mirrors()
  t.alike([row.state, row.faultCode, row.blocked], ['fault', 'TRANSFER_DISK_FULL', 0])
})

test('a mirror left with only files it gave up on is listed as stopped, and retry asks again', async (t) => {
  const p = await setup(t, { 'a.txt': 'x', 'b.txt': 'y' })
  const holder = badHolder(t)
  for (let i = 0; i < 3; i++) await p.tick()
  t.alike((await p.mirrors()).map((m) => m.state), ['syncing'], 'still asking while the budget lasts')
  p.fake.events.length = 0
  await p.tick()
  const [stuck] = await p.mirrors()
  t.alike([stuck.state, stuck.faultCode, stuck.blocked], ['fault', null, 2])
  t.ok(p.fake.emitted('event:transfers-updated').length > 0, 'the list hears the change')
  const asked = holder.calls

  t.alike(await p.fake.call('foreign-folder:retry', { spaceId: p.spaceId, shareId: p.shareId }), { ok: true })
  t.alike((await p.mirrors()).map((m) => m.state), ['syncing'])
  holder.bad = false
  await p.tick()
  t.is(holder.calls, asked, 'the good holder served them')
  t.alike(await p.mirrors(), [], 'whole once the files land')
})

test('pause-all and resume-all reach mirrored folders', async (t) => {
  const p = await setup(t)
  t.alike(await p.fake.call('transfers:pause-all', {}), { count: 1 })
  t.alike((await p.mirrors()).map((m) => m.state), ['paused'])
  t.alike(await p.fake.call('transfers:pause-all', {}), { count: 0 }, 'a paused folder is not paused again')
  t.alike(await p.fake.call('transfers:resume-all', {}), { count: 1 })
  t.is((await getForeignMount(p.spaceId, p.shareId)).enabled, true)
  t.alike(await p.fake.call('transfers:resume-all', {}), { count: 0 }, 'nothing is left paused')
})
