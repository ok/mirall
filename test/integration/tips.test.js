import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { setRuntimeConfig, setDownloadFolder } from '../../src/shared/core/runtime-config.js'
import { loadSettings } from '../../src/shared/core/settings-store.js'
import { boot } from '../../src/worker/boot.js'
import { setProfile } from '../../src/shared/spaces/profile.js'
import { createSpace } from '../../src/shared/spaces/space-lifecycle.js'
import { registerBackup } from '../../src/worker/ipc/backup.js'
import { registerTips } from '../../src/worker/ipc/tips.js'
import { createPassphraseThrottle } from '../../src/shared/core/identity-recovery.js'
import { auditStats } from '../../src/shared/audit/audit-query.js'
import { TIPS_STATE_FILE, loadTipsState } from '../../src/shared/tips/tips-state.js'
import { tipHint, TIP_HINT } from '../../src/shared/tips/tip-hints.js'
import { DAY_MS, LARGE_FILE_BYTES } from '../../src/shared/tips/tip-record.js'
import { SEVERAL_DAYS } from '../../src/shared/tips/tip-conditions.js'
import { TIP, TIP_ACTION, TIP_NOTE, TIP_ORDER } from '../../src/shared/contract/tips.js'
import { offlineMemberRegistry } from '../helpers/store.js'
import { createFakeIpc } from '../helpers/fake-ipc.js'
import { tmpDir } from '../helpers/bare-tmp.js'

const quiet = { debug() {}, info() {}, warn() {}, error() {} }
const KEK = b4a.toString(crypto.randomBytes(32), 'hex')

function dirs(t, name) {
  const home = tmpDir(`tips-${name}`)
  const storage = path.join(home, 'app-storage')
  fs.mkdirSync(storage, { recursive: true })
  const downloads = tmpDir(`tips-${name}-dl`)
  t.teardown(() => {
    for (const dir of [home, downloads]) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} }
  }, { order: 2 })
  return { home, storage, downloads }
}

// Someone who has used the app on several days, a while ago, and never opened the Command Palette.
function seedRecord(d, extra = {}) {
  const record = { v: 1, firstSeenAt: Date.now() - 30 * DAY_MS, days: { count: SEVERAL_DAYS, last: 20200101 }, ...extra }
  fs.writeFileSync(path.join(d.home, TIPS_STATE_FILE), JSON.stringify(record))
}

async function start(t, d, { masterSecret, profile = true, testTips = false } = {}) {
  const config = { storage: d.storage, appVersion: '0.0.0-test', dev: true, verbose: false, downloadFolder: d.downloads, identityKEK: KEK, backupFolder: null, backupRepoId: null, testTips }
  await loadSettings(config.storage)
  setRuntimeConfig(config)
  setDownloadFolder(d.downloads)
  const fake = createFakeIpc()
  const root = await boot(config, { ipc: fake.ipc, log: quiet, swarm: false, masterSecret, memberRegistry: offlineMemberRegistry })
  t.teardown(async () => { try { await root.close() } catch {} }, { order: 1 })
  registerBackup(fake.ipc, { backup: root.backup, paused: root.backupPaused, openRecovery: createPassphraseThrottle() })
  const tips = registerTips(fake.ipc, { storagePath: d.storage, backup: root.backup, paused: root.backupPaused, log: quiet })
  if (profile) await setProfile({ displayName: 'Tipped' })
  return { root, fake, tips }
}

const dueTip = async (fake) => (await fake.call('tips:due', {})).tip

async function codeOf(promise) {
  try {
    await promise
    return null
  } catch (err) {
    return err.code
  }
}

test('no tip while the backup question is due, and one once it is answered', async (t) => {
  const d = dirs(t, 'slot')
  seedRecord(d)
  const { fake } = await start(t, d, { masterSecret: crypto.randomBytes(32) })
  t.is(await dueTip(fake), null, 'no space yet')
  await createSpace('Kept')
  t.is((await fake.call('backup:status', {})).prompt, 'offer')
  t.is(await dueTip(fake), null, 'the backup question holds the slot')
  await fake.call('backup:prompt', { prompt: 'offer', action: 'snooze' })
  t.is(await dueTip(fake), TIP.PALETTE)
})

test('a dismissed tip stays away across a restart', async (t) => {
  const d = dirs(t, 'dismiss')
  seedRecord(d)
  const masterSecret = crypto.randomBytes(32)
  const first = await start(t, d, { masterSecret })
  await createSpace('Kept')
  await first.fake.call('backup:prompt', { prompt: 'offer', action: 'snooze' })
  t.is((await first.fake.call('tips:answer', { tip: TIP.PALETTE, action: TIP_ACTION.SHOWN })).tip, TIP.PALETTE, 'shown keeps it on screen')
  t.is((await first.fake.call('tips:answer', { tip: TIP.PALETTE, action: TIP_ACTION.DISMISS })).tip, null)
  t.is(await codeOf(first.fake.call('tips:answer', { tip: 'no-such-tip', action: TIP_ACTION.DISMISS })), 'INVALID_ARGUMENT')
  t.is(await codeOf(first.fake.call('tips:answer', { tip: TIP.PALETTE, action: 'snooze' })), 'INVALID_ARGUMENT')
  await first.tips.flush()
  await first.root.close()

  const again = await start(t, d, { masterSecret, profile: false })
  t.is(await dueTip(again.fake), null, 'the answer was kept')
  t.alike(loadTipsState(d.storage).dismissed, [TIP.PALETTE])
})

test('answering a tip that is not due changes nothing', async (t) => {
  const d = dirs(t, 'not-due')
  seedRecord(d)
  const { fake, tips } = await start(t, d, { masterSecret: crypto.randomBytes(32) })
  await createSpace('Kept')
  await fake.call('backup:prompt', { prompt: 'offer', action: 'snooze' })
  t.is((await fake.call('tips:answer', { tip: TIP.LIMITS, action: TIP_ACTION.DISMISS })).tip, TIP.PALETTE)
  await tips.flush()
  t.alike(loadTipsState(d.storage).shown, {}, 'nothing was marked shown')
})

test('what the person does is kept on the device and reaches the conditions', async (t) => {
  const d = dirs(t, 'signals')
  seedRecord(d)
  const { fake, tips } = await start(t, d, { masterSecret: crypto.randomBytes(32) })
  const space = await createSpace('Kept')
  await fake.call('backup:prompt', { prompt: 'offer', action: 'snooze' })
  await fake.call('tips:palette-opened', {})
  t.is(await dueTip(fake), null, 'the palette was opened: its tip has nothing to say')
  tipHint(TIP_HINT.TRANSFER, { bytes: LARGE_FILE_BYTES, activeMs: 1000 })
  t.is(await dueTip(fake), TIP.CHECK_FILE, 'a large file arrived')
  tipHint(TIP_HINT.FILE_CHECKED)
  t.is(await dueTip(fake), TIP.TRANSFER_DETAILS, 'a file was checked; the details are still unseen')
  await fake.call('tips:noted', { note: TIP_NOTE.DETAILS_OPENED })
  t.is(await dueTip(fake), null, 'and the details were opened')
  await fake.call('tips:space-opened', { spaceId: space.spaceId })
  await tips.flush()
  const kept = loadTipsState(d.storage)
  t.is(kept.paletteOpened, true)
  t.is(kept.fileChecked, true)
  t.is(kept.detailsOpened, true)
  t.is(kept.spaceOpens[space.spaceId].count, 1)
})

test('a tip and its answer write nothing to the Activity Log', async (t) => {
  const d = dirs(t, 'audit')
  seedRecord(d)
  const { fake, tips } = await start(t, d, { masterSecret: crypto.randomBytes(32) })
  const space = await createSpace('Kept')
  await fake.call('backup:prompt', { prompt: 'offer', action: 'snooze' })
  const before = (await auditStats()).count
  await fake.call('tips:due', {})
  await fake.call('tips:answer', { tip: TIP.PALETTE, action: TIP_ACTION.SHOWN })
  await fake.call('tips:space-opened', { spaceId: space.spaceId })
  await fake.call('tips:palette-opened', {})
  await fake.call('tips:answer', { tip: TIP.PALETTE, action: TIP_ACTION.DISMISS })
  await tips.flush()
  t.is((await auditStats()).count, before)
})

test('a record that cannot be read is a fresh start', async (t) => {
  const d = dirs(t, 'corrupt')
  fs.writeFileSync(path.join(d.home, TIPS_STATE_FILE), '{ not json')
  t.alike(loadTipsState(d.storage).shown, {})
  fs.writeFileSync(path.join(d.home, TIPS_STATE_FILE), JSON.stringify({ v: 1, shown: { palette: 'yesterday', limits: 5 }, dismissed: [1, 'limits'], days: { count: -1 } }))
  const state = loadTipsState(d.storage)
  t.alike(state.shown, { limits: 5 }, 'a field that is not a time is dropped')
  t.alike(state.dismissed, ['limits'])
  t.alike(state.days, { count: 0, last: 0 })
})

test('what only the window knows travels with the question, and is kept for the answer', async (t) => {
  const d = dirs(t, 'window')
  seedRecord(d)
  const { fake, tips } = await start(t, d, { masterSecret: crypto.randomBytes(32) })
  await createSpace('Kept')
  await fake.call('backup:prompt', { prompt: 'offer', action: 'snooze' })
  await fake.call('tips:palette-opened', {})
  tipHint(TIP_HINT.TRANSFER, { activeMs: 1000, startedAt: Date.now() })
  t.is(await dueTip(fake), null, 'the window has not said whether Mirall starts at login')
  t.is((await fake.call('tips:due', { openAtLogin: true })).tip, null, 'it starts at login')
  t.is((await fake.call('tips:due', { openAtLogin: false })).tip, TIP.STAY_ONLINE)
  t.is((await fake.call('tips:answer', { tip: TIP.STAY_ONLINE, action: TIP_ACTION.SHOWN })).tip, TIP.STAY_ONLINE, 'the answer reads the same facts')
  await tips.flush()
  t.ok(loadTipsState(d.storage).shown[TIP.STAY_ONLINE])
})

test('a note the tips do not know is refused, and no path or name is kept', async (t) => {
  const d = dirs(t, 'notes')
  seedRecord(d)
  const { fake, tips } = await start(t, d, { masterSecret: crypto.randomBytes(32) })
  const space = await createSpace('Kept')
  t.is(await codeOf(fake.call('tips:noted', { note: 'no-such-note' })), 'INVALID_ARGUMENT')
  tipHint(TIP_HINT.FILE_ADDED, { spaceId: space.spaceId, path: '/Users/someone/Secret Rushes/take1.mov' })
  tipHint(TIP_HINT.FOLDER_UNSHARED, { name: 'Secret Folder' })
  await fake.call('tips:noted', { note: TIP_NOTE.LARGE_FOLDER_OPENED, spaceId: space.spaceId, shareId: 'f1' })
  await tips.flush()
  const kept = fs.readFileSync(path.join(d.home, TIPS_STATE_FILE), 'utf-8')
  t.absent(kept.includes('Secret'), 'names and paths are reduced to keys')
  t.is(loadTipsState(d.storage).unshared, true)
  t.alike(loadTipsState(d.storage).places.largeFolder, { spaceId: space.spaceId, shareId: 'f1' })
})

test('the test lever offers every tip in order, on a new profile, each until it is dismissed', async (t) => {
  const d = dirs(t, 'preview')
  const { fake } = await start(t, d, { masterSecret: crypto.randomBytes(32), testTips: true })
  t.is(await dueTip(fake), null, 'no space, nothing to name')
  const space = await createSpace('Kept')
  const first = await fake.call('tips:due', {})
  t.is(first.tip, TIP_ORDER[0], 'no week of use, no backup answer, no condition')
  t.alike(first.context, { spaceId: space.spaceId, spaceName: 'Kept' })
  const seen = [first.tip]
  for (let status = first; status.tip;) {
    status = await fake.call('tips:answer', { tip: status.tip, action: TIP_ACTION.DISMISS })
    if (status.tip) seen.push(status.tip)
  }
  t.alike(seen, TIP_ORDER)
})
