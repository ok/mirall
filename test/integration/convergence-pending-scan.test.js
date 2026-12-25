import test from 'brittle'
import path from 'bare-path'
import { freshPeer } from '../helpers/store.js'
import { until, waitFor } from '../helpers/bare-poll.js'
import { scaled } from '../helpers/bare-timing.js'
import { OWNER, SPACE, testChannel, writableDir, writingHolder } from '../helpers/readonly-download.js'
import { createTimers } from '../../src/shared/core/timers.js'
import { getRuntimeConfig, setRuntimeConfig } from '../../src/shared/core/runtime-config.js'
import { CODES } from '../../src/shared/contract/errors.js'
import { initConvergenceTick, redriveUnblockedTransfers, rescueStalledTransfers, resetConvergenceTick, startConvergenceTick } from '../../src/shared/network/convergence-tick.js'
import { connectedPeers, spaceDiscoveries } from '../../src/shared/network/swarm-registries.js'
import { createOverlayDownloadEngine } from '../../src/shared/transfer/overlay/overlay-download.js'
import { _pendingBeeForTests, clearPending, getPendingFor, listPending, recordPending, recordPendingError } from '../../src/shared/transfer/pending-transfers.js'

// The convergence tick's scan of the pending rows: one per tick, ceding the worker's loop, with rows
// free to change and the worker free to stop while it is under way.

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const settle = () => new Promise((resolve) => setTimeout(resolve, scaled(600)))
const keyOf = (name) => '/Photos/' + name

// The production backend under the tick, its engine judging rows of one folder whose owner is online
// unless told otherwise. A budget of 0 cedes at every row, so what lands at a cede is not left to
// how fast the machine is.
async function scanFixture(t, { budgetMs = 0, ownerOnline = () => true } = {}) {
  const ctx = await freshPeer(t)
  const before = getRuntimeConfig()
  setRuntimeConfig({ ...before, loopYieldBudgetMs: budgetMs })
  const dir = writableDir(ctx, 'dl-scan')
  const channel = {
    ...testChannel([], null, { ownerOnline }),
    resolvePendingRow: async (spaceId, row) => ({ removed: false, seq: undefined, job: { ...row, spaceId, pendingKey: row.filePath, path: row.filePath, transferId: channel.transferIdForRow(spaceId, row), size: row.total, verifyKey: 'folder1|' + row.relPath, destRoot: dir } }),
  }
  const engine = createOverlayDownloadEngine(channel)
  const backend = ctx.root.overlayBackend
  backend.engine = engine
  const seen = []
  writingHolder(seen)

  const bee = _pendingBeeForTests()
  const reads = { opened: 0 }
  const createReadStream = bee.createReadStream.bind(bee)
  bee.createReadStream = (...args) => { reads.opened += 1; return createReadStream(...args) }

  const swarm = { up: {} }
  initConvergenceTick({
    log: silent,
    getStalledOwners: () => () => backend.awaitedOwnerKeys(),
    getRedriveUnblocked: () => (opts) => backend.redriveUnblocked(opts),
    getSwarm: () => swarm.up,
    getIpc: () => null,
  })
  t.teardown(() => {
    resetConvergenceTick()
    initConvergenceTick({ log: silent, getStalledOwners: () => null, getRedriveUnblocked: () => null, getSwarm: () => null, getIpc: () => null })
    setRuntimeConfig(before)
  })

  const add = async (name, { blocked = false } = {}) => {
    await recordPending(SPACE, keyOf(name), { overlayShare: true, shareId: 'folder1', relPath: name, ownerKey: OWNER, contentHash: 'c'.repeat(64), total: 11, bytesTransferred: 0, finalPath: path.join(dir, name), destDir: dir })
    // Refused by a full disk that has room again: what the tick re-drives.
    if (blocked) await recordPendingError(SPACE, keyOf(name), CODES.TRANSFER_DISK_FULL, { refusedByPreflight: true })
  }
  return { ctx, dir, engine, backend, reads, seen, swarm, add, landed: () => seen.map((dest) => path.basename(dest)).sort() }
}

// Runs `act` as the scan judges the row called `name`, which is before its next cede.
function atRow(engine, name, act) {
  const takeUnblocked = engine.takeUnblocked
  engine.takeUnblocked = (row) => {
    if (row.relPath === name) act()
    return takeUnblocked(row)
  }
}

async function runOneTick(t, tickMs = 20) {
  setRuntimeConfig({ ...getRuntimeConfig(), convergenceTickMs: tickMs })
  const timers = createTimers()
  t.teardown(() => timers.close())
  startConvergenceTick(timers)
  return timers
}

// REGRESSION (FIX-TICK-SCAN: a tick froze the worker while a large download was pending). Each arm
// read every row, and a bee held in memory streams without I/O, so 50,000 rows held the loop twice.
test('REGRESSION (FIX-TICK-SCAN): a tick reads the pending rows once', async (t) => {
  const f = await scanFixture(t, { ownerOnline: () => false })
  for (let i = 0; i < 20; i++) await f.add('f' + i)
  f.reads.opened = 0
  let rescues = 0
  spaceDiscoveries.set(SPACE, { refresh: async () => { rescues += 1 } })
  t.teardown(() => spaceDiscoveries.delete(SPACE))

  const timers = await runOneTick(t)
  await waitFor(() => rescues > 0, 5000, { interval: 1 })
  timers.close()
  t.is(f.reads.opened, 1, 'one scan served the re-drive and the rescue, which found the owner away')
})

test('REGRESSION (FIX-TICK-SCAN): the scan lets the loop turn between rows', async (t) => {
  const f = await scanFixture(t)
  const ROWS = 300
  for (let i = 0; i < ROWS; i++) await f.add('f' + i)
  await listPending() // the rows are in memory from here, as they are on every tick but the first

  let run = 0
  let longest = 0
  const awaitsOwner = f.engine.awaitsOwner
  f.engine.awaitsOwner = (row) => { run += 1; longest = Math.max(longest, run); return awaitsOwner(row) }
  let scanning = true
  const turn = () => { run = 0; if (scanning) setImmediate(turn) }
  turn()
  for (const scan of [() => f.backend.redriveUnblocked(), () => f.backend.awaitedOwnerKeys()]) {
    run = longest = 0
    await scan()
    t.ok(longest > 0 && longest <= 2, `a spent budget holds the loop for a row, not for all ${ROWS} (longest run ${longest})`)
  }
  scanning = false
})

test('a row cleared, paused or finished under the scan is not started from what the scan saw', async (t) => {
  const f = await scanFixture(t)
  for (const name of ['a-first', 'b-cleared', 'c-paused', 'd-still-blocked', 'e-wanted']) await f.add(name, { blocked: true })
  let changed
  // At the first row, so the scan still holds every other one as it was.
  atRow(f.engine, 'a-first', () => {
    f.engine.pause(SPACE + '|folder1|c-paused')
    changed = Promise.all([
      clearPending(SPACE, keyOf('a-first')),
      clearPending(SPACE, keyOf('b-cleared')),
      recordPendingError(SPACE, keyOf('d-still-blocked'), CODES.TRANSFER_DISK_FULL, { refusedByPreflight: false }),
    ])
  })
  // The writes land before the reconcile reads: what is asked is what the scan's own rows can start.
  const resumeForOwner = f.backend.resumeForOwner.bind(f.backend)
  f.backend.resumeForOwner = (...args) => { changed.then(() => resumeForOwner(...args)) }
  await redriveUnblockedTransfers()
  t.ok(await until(async () => !(await getPendingFor(SPACE, keyOf('e-wanted'))), 5000), 'the row that still wants it was re-driven')
  await settle()
  t.alike(f.landed(), ['e-wanted'], 'and it is the only one fetched')
  t.absent(await getPendingFor(SPACE, keyOf('b-cleared')), 'a cleared row does not come back')
  t.ok(await getPendingFor(SPACE, keyOf('c-paused')), 'a paused one keeps its row')
  t.is((await getPendingFor(SPACE, keyOf('d-still-blocked'))).errorCode, CODES.TRANSFER_DISK_FULL, 'a new verdict written under the scan stands')
})

test('a row that appears under the scan is judged by the next one', async (t) => {
  const f = await scanFixture(t)
  await f.add('a-first', { blocked: true })
  let added
  atRow(f.engine, 'a-first', () => { added ??= f.add('b-late') })
  t.alike([...await redriveUnblockedTransfers()], [OWNER], 'the scan ends as it opened')
  await added
  const judged = []
  const awaitsOwner = f.engine.awaitsOwner
  f.engine.awaitsOwner = (row) => { judged.push(row.relPath); return awaitsOwner(row) }
  await redriveUnblockedTransfers()
  t.ok(judged.includes('b-late'), 'nothing is lost by missing it once')
})

test('an owner that comes back under the scan has its later rows re-driven once', async (t) => {
  const owner = { online: false }
  const f = await scanFixture(t, { ownerOnline: () => owner.online })
  for (const name of ['a', 'b', 'c']) await f.add(name, { blocked: true })
  let resumed = 0
  const resumeForOwner = f.backend.resumeForOwner.bind(f.backend)
  f.backend.resumeForOwner = (...args) => { resumed += 1; resumeForOwner(...args) }
  atRow(f.engine, 'b', () => { owner.online = true })
  await redriveUnblockedTransfers()
  t.is(resumed, 1, 'however many of its rows were judged after it came back')
  t.ok(await until(async () => (await listPending()).length === 0, 5000), 'the one reconcile starts every row of that owner')
  t.alike(f.landed(), ['a', 'b', 'c'], 'each fetched once')
})

test('a tick that outlasts its interval is not joined by a second', async (t) => {
  const f = await scanFixture(t, { ownerOnline: () => false })
  for (let i = 0; i < 200; i++) await f.add('f' + i)
  let running = 0
  let most = 0
  let ended = 0
  const redriveUnblocked = f.backend.redriveUnblocked.bind(f.backend)
  f.backend.redriveUnblocked = async (opts) => {
    running += 1
    most = Math.max(most, running)
    // Longer than several intervals, however fast the scan is.
    try { await new Promise((resolve) => setTimeout(resolve, 30)); return await redriveUnblocked(opts) } finally { running -= 1; ended += 1 }
  }
  const timers = await runOneTick(t, 1)
  await waitFor(() => ended >= 3)
  timers.close()
  t.is(most, 1, 'one tick at a time')
})

test('a worker that stops under the scan ends it without starting or refreshing anything', async (t) => {
  const f = await scanFixture(t)
  for (let i = 0; i < 200; i++) await f.add('f' + String(i).padStart(3, '0'), { blocked: true })
  let judged = 0
  const awaitsOwner = f.engine.awaitsOwner
  f.engine.awaitsOwner = (row) => { judged += 1; return awaitsOwner(row) }
  let closing
  // The rows' own bee closes behind the backend, with the scan's stream still open on it.
  atRow(f.engine, 'f010', () => { closing = f.backend.close().then(() => f.ctx.root.close()) })

  t.is(await redriveUnblockedTransfers(), undefined, 'the scan reports that it did not finish')
  await closing
  t.ok(judged < 200, `it stopped at the next cede, not at the last row (${judged} judged)`)
  await settle()
  t.is(f.seen.length, 0, 'nothing was fetched')
})

// Wake recovery drops a dead socket whenever its probes end, which can be while a tick is scanning.
test('an owner whose connection is dropped under the scan is looked for by the same tick', async (t) => {
  const f = await scanFixture(t)
  for (let i = 0; i < 20; i++) await f.add('f' + i)
  let refreshed = 0
  spaceDiscoveries.set(SPACE, { refresh: async () => { refreshed += 1 } })
  connectedPeers.set(OWNER, { spaces: new Set([SPACE]), socket: {} })
  t.teardown(() => { spaceDiscoveries.delete(SPACE); connectedPeers.delete(OWNER) })
  t.is(await rescueStalledTransfers({ owners: await redriveUnblockedTransfers() }), false, 'connected throughout: nothing to look for')

  atRow(f.engine, 'f5', () => connectedPeers.delete(OWNER))
  t.is(await rescueStalledTransfers({ owners: await redriveUnblockedTransfers() }), true, 'the rescue reads the connections after the scan')
  t.is(refreshed, 1)
})

test('a swarm that closes under the rescue\'s scan is not refreshed', async (t) => {
  const f = await scanFixture(t, { ownerOnline: () => false })
  for (let i = 0; i < 20; i++) await f.add('f' + i)
  let refreshed = 0
  spaceDiscoveries.set(SPACE, { refresh: async () => { refreshed += 1 } })
  t.teardown(() => spaceDiscoveries.delete(SPACE))
  const awaitsOwner = f.engine.awaitsOwner
  let closes = 1
  f.engine.awaitsOwner = (row) => { if (row.relPath === 'f5' && closes-- > 0) f.swarm.up = null; return awaitsOwner(row) }
  t.is(await rescueStalledTransfers(), false, 'the rescue gives up with its swarm')
  t.is(refreshed, 0, 'and asks nothing of it')
  f.swarm.up = {}
  t.is(await rescueStalledTransfers(), true, 'and the abandoned attempt did not spend the throttle')
  t.is(refreshed, 1)
})
