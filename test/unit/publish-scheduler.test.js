import test from 'brittle'
import { createPublishScheduler, publishSlotKey } from '../../src/shared/folders/publish-scheduler.js'
import { OP, PRIORITY, CANCEL_REASON } from '../../src/shared/folders/work-item.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// A controllable executor: records start order and holds each item until released.
function gate() {
  const started = []
  const holds = new Map()
  let live = 0
  let peak = 0
  const execute = async (item) => {
    const id = item.spaceId + '/' + item.relPath
    started.push(id)
    live += 1
    peak = Math.max(peak, live)
    await new Promise((resolve) => holds.set(id, resolve))
    live -= 1
    return { outcome: item.op === OP.RETIRE ? 'retired' : 'published' }
  }
  return {
    execute,
    started,
    release: async (id) => { const r = holds.get(id); holds.delete(id); r?.(); await sleep(0) },
    releaseAll: async () => {
      for (const id of [...holds.keys()]) { holds.get(id)(); holds.delete(id) }
      await sleep(0)
    },
    peak: () => peak,
  }
}
const spec = (spaceId, relPath, over = {}) => ({ spaceId, shareId: 'sh', relPath, absPath: '/m/' + relPath, op: OP.PUBLISH, size: 100, ...over })

test('concurrency is bounded', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 2 })
  for (let i = 0; i < 6; i++) s.enqueue(spec('A', 'f' + i))
  await sleep(10)
  t.is(g.started.length, 2, 'only `concurrency` items ever start at once')
  t.is(g.peak(), 2)
  await g.releaseAll()
  await sleep(10)
  t.ok(g.started.length > 2, 'and the lane keeps pumping as slots free')
})

// REQUIREMENT: large-file work in one space must not starve another space.
test('one space cannot hold every slot while another has queued work', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 2 })
  s.enqueue(spec('A', 'huge-1', { size: 1e12 }))
  s.enqueue(spec('A', 'huge-2', { size: 1e12 }))
  await sleep(10)
  t.is(g.started.length, 2, 'A holds both slots while it is the only space with work')

  s.enqueue(spec('B', 'small', { size: 10 }))
  await g.release('A/huge-1')
  await sleep(10)
  t.ok(g.started.includes('B/small'), 'the freed slot goes to B, not to A\'s backlog')

  s.enqueue(spec('A', 'huge-3', { size: 1e12 }))
  await g.release('B/small')
  await sleep(10)
  t.ok(g.started.includes('A/huge-3'), 'and rotates back once B is empty')
})

test('spaces are served round-robin, not first-come', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1 })
  for (let i = 0; i < 3; i++) s.enqueue(spec('A', 'a' + i))
  s.enqueue(spec('B', 'b0'))
  s.enqueue(spec('C', 'c0'))
  for (let i = 0; i < 4; i++) { await sleep(5); await g.releaseAll() }
  await sleep(10)
  t.alike(g.started.slice(0, 4), ['A/a0', 'B/b0', 'C/c0', 'A/a1'], 'B and C are not stuck behind A\'s backlog')
})

test('an interactive item is not made to wait for a bulk backfill to drain', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 2 })
  for (let i = 0; i < 20; i++) s.enqueue(spec('A', 'bulk' + i))
  await sleep(10)
  s.enqueue(spec('A', 'dropped-in', { priority: PRIORITY.INTERACTIVE }))
  await g.release('A/bulk0')
  await sleep(10)
  t.ok(g.started.includes('A/dropped-in'), 'it takes the very next slot')
})

test('the interactive reservation never idles the lane when nothing can use it', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 2 })
  for (let i = 0; i < 4; i++) s.enqueue(spec('A', 'bulk' + i))
  await sleep(10)
  t.is(g.started.length, 2, 'no interactive item exists, so both slots are used')
})

test('enqueue resolves when the item has settled, with the executor result', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1 })
  const r = s.enqueue(spec('A', 'x'))
  let settled = false
  r.settled.then(() => { settled = true })
  await sleep(10)
  t.absent(settled)
  await g.release('A/x')
  const outcome = await r.settled
  t.is(outcome.outcome, 'done')
  t.is(outcome.result.outcome, 'published')
})

test('whenDrained resolves with the pass totals, and immediately when already idle', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 2 })
  t.is(await s.whenDrained('A', 'sh'), null, 'idle share resolves at once')

  s.beginShare('A', 'sh', 3)
  s.enqueue(spec('A', 'x'))
  s.enqueue(spec('A', 'y'))
  s.enqueue(spec('A', 'z', { op: OP.RETIRE }))
  const drained = s.whenDrained('A', 'sh')
  await sleep(5)
  await g.releaseAll()
  await sleep(5)
  await g.releaseAll()
  const t0 = await drained
  t.is(t0.uploaded, 2)
  t.is(t0.deleted, 1)
  t.is(t0.totalOnDisk, 3)
})

// The 2 s catch-up diff fires after any watcher event — i.e. routinely DURING a mount's drain —
// and calls beginShare again. It must merge, or the mount's whenDrained returns zeros.
test('beginShare during a drain keeps the running tally', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1 })
  s.beginShare('A', 'sh', 2)
  s.enqueue(spec('A', 'x'))
  s.enqueue(spec('A', 'y'))
  const drained = s.whenDrained('A', 'sh')
  await sleep(5)
  await g.release('A/x')
  await sleep(5)
  s.beginShare('A', 'sh', 3)
  s.enqueue(spec('A', 'z'))
  await g.release('A/y')
  await sleep(5)
  await g.release('A/z')
  await sleep(5)
  const t0 = await drained
  t.is(t0.uploaded, 3, 'x was not forgotten')
  t.is(t0.totalOnDisk, 3, 'the newest denominator wins')
})

test('a throwing executor fails only its own item and keeps the lane pumping', async (t) => {
  let n = 0
  const s = createPublishScheduler({
    execute: async (item) => { n += 1; if (item.relPath === 'bad') throw new Error('boom'); return { outcome: 'published' } },
    concurrency: () => 1,
  })
  s.beginShare('A', 'sh', 3)
  s.enqueue(spec('A', 'ok1'))
  const bad = s.enqueue(spec('A', 'bad'))
  s.enqueue(spec('A', 'ok2'))
  const t0 = await s.whenDrained('A', 'sh')
  t.is(n, 3, 'every item ran; one failure did not abort the queue')
  t.is((await bad.settled).outcome, 'failed')
  t.is(t0.uploaded, 2)
  t.is(t0.failed, 1)
})

test('cancelShare signals the running item, drops the queued ones and releases whenDrained', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1 })
  s.beginShare('A', 'sh', 5)
  for (let i = 0; i < 5; i++) s.enqueue(spec('A', 'f' + i))
  await sleep(10)
  const drained = s.whenDrained('A', 'sh')
  const runningItem = [...s._running][0]
  t.is(s.cancelShare('A', 'sh'), 5, 'one running + four queued')
  t.ok(runningItem.signal.aborted, 'the in-flight hash is signalled to abort')
  const t0 = await drained
  t.ok(t0.cancelled, 'the pass reports itself cancelled, never finished')
  t.is(s.statusFor('A', 'sh').queued, 0)
  t.is(s.statusFor('A', 'sh').running, 1, 'the running item holds its slot until the executor honours the abort')
  await g.releaseAll()
  await sleep(10)
  t.is(s.statusFor('A', 'sh').running, 0)
})

test('cancelSpace resolves only once the running items have settled', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1 })
  s.enqueue(spec('A', 'slow'))
  await sleep(5)
  let settled = false
  const p = s.cancelSpace('A').then(() => { settled = true })
  await sleep(30)
  t.absent(settled, 'still waiting on the running item')
  await g.release('A/slow')
  await p
  t.ok(settled, 'resolves once the item is out of the lane')
  t.ok(s.isSpaceIdle('A'))
})

test('a concurrency of 0 is clamped to 1, never a lane that never pumps', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 0 })
  s.enqueue(spec('A', 'x'))
  await sleep(10)
  t.is(g.started.length, 1)
})

test('onSpaceIdle fires once the whole space is idle, onShareDrained per reconciled share', async (t) => {
  const g = gate()
  const idle = []
  const drained = []
  const s = createPublishScheduler({
    execute: g.execute, concurrency: () => 2,
    onSpaceIdle: (spaceId) => idle.push(spaceId),
    onShareDrained: (spaceId, shareId, tally) => drained.push([shareId, tally.uploaded]),
  })
  s.beginShare('A', 'one', 1)
  s.enqueue(spec('A', 'x', { shareId: 'one' }))
  s.enqueue(spec('A', 'y', { shareId: 'two' }))
  await sleep(5)
  await g.release('A/x')
  await sleep(5)
  t.alike(drained, [['one', 1]])
  t.alike(idle, [], 'share two still runs')
  await g.release('A/y')
  await sleep(5)
  t.alike(idle, ['A'])
})

// REGRESSION (FIX-SCHED-CANCEL-SUCCESS: cancelShare resolved whenDrained with the plain partial
// tally, so a mount-time index cancelled by delete/relocate resolved as a SUCCESSFUL pass — the
// worker wrote 'active' (racing the delete's mount removal back into a zombie record), emitted
// scan-completed, and re-armed the periodic reconcile it had just cancelled.)
test('REGRESSION (FIX-SCHED-CANCEL-SUCCESS): whenDrained marks a cancelled pass', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1 })
  s.beginShare('A', 'sh', 2)
  s.enqueue(spec('A', 'x'))
  s.enqueue(spec('A', 'y'))
  const drained = s.whenDrained('A', 'sh')
  await sleep(5)
  s.cancelShare('A', 'sh')
  const t0 = await drained
  t.ok(t0.cancelled)
  t.is(t0.totalOnDisk, 2, 'the tally is still carried')
  await g.releaseAll()
  t.absent((await s.whenDrained('A', 'sh'))?.cancelled, 'a later idle read is a plain idle')
})

test('cancelSpace marks every pass of the space cancelled', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1 })
  s.beginShare('A', 'one', 1)
  s.enqueue(spec('A', 'x', { shareId: 'one' }))
  s.enqueue(spec('A', 'y', { shareId: 'two' }))
  const one = s.whenDrained('A', 'one')
  const two = s.whenDrained('A', 'two')
  await sleep(5)
  const done = s.cancelSpace('A', { settleMs: 200 })
  t.ok((await one).cancelled)
  t.ok((await two).cancelled)
  await g.releaseAll()
  await done
})

// REGRESSION (FIX-SCHED-EXPRESS: scheduling is non-preemptive and a single space may hold every
// slot, so a watcher unlink/add — a stat and one catalog write — waited for a running
// multi-gigabyte bulk hash to finish. The docs' "visible within milliseconds" held only against
// QUEUED bulk work.)
test('REGRESSION (FIX-SCHED-EXPRESS): an interactive item starts while every bulk slot is held', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 2 })
  s.enqueue(spec('A', 'huge-1', { size: 1e12 }))
  s.enqueue(spec('A', 'huge-2', { size: 1e12 }))
  s.enqueue(spec('A', 'bulk-3'))
  await sleep(5)
  t.alike(g.started, ['A/huge-1', 'A/huge-2'])
  s.enqueue(spec('A', 'gone', { op: OP.RETIRE, priority: PRIORITY.INTERACTIVE }))
  await sleep(5)
  t.ok(g.started.includes('A/gone'), 'the retire did not wait for a hash to finish')
  t.is(g.peak(), 3, 'one express lane past the bulk slots')
  s.enqueue(spec('A', 'dropped', { priority: PRIORITY.INTERACTIVE }))
  await sleep(5)
  t.absent(g.started.includes('A/dropped'), 'the express lane is one deep')
  await g.release('A/gone')
  await sleep(5)
  t.ok(g.started.includes('A/dropped'), 'the freed lane goes to the next interactive item')
  t.absent(g.started.includes('A/bulk-3'), 'bulk never runs past its own bound')
  await g.release('A/huge-1')
  await sleep(5)
  t.absent(g.started.includes('A/bulk-3'), 'two bulk-sized slots are still held (huge-2 + dropped)')
  await g.releaseAll()
  await sleep(5)
  t.ok(g.started.includes('A/bulk-3'))
})

test('the express lane also serves a second space', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 2 })
  s.enqueue(spec('A', 'huge-1', { size: 1e12 }))
  s.enqueue(spec('A', 'huge-2', { size: 1e12 }))
  await sleep(5)
  s.enqueue(spec('B', 'gone', { op: OP.RETIRE, priority: PRIORITY.INTERACTIVE }))
  await sleep(5)
  t.ok(g.started.includes('B/gone'))
  await g.releaseAll()
})

// REGRESSION (FIX-SCHED-CANCEL-BATCH: cancel zeroed the queue's running counters for a still-
// executing item, so the space read as idle and its catalog batch closed under the item; the
// abort's revert then threw 'catalog batch is closed' into a swallowed catch and the file stayed
// advertised as 'preparing' to every peer.)
test('REGRESSION (FIX-SCHED-CANCEL-BATCH): the space is not idle until a cancelled item settles', async (t) => {
  const g = gate()
  const idle = []
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1, onSpaceIdle: (id) => idle.push(id) })
  s.enqueue(spec('A', 'x'))
  await sleep(5)
  s.cancelShare('A', 'sh')
  await sleep(5)
  t.alike(idle, [], 'the batch stays open for the revert')
  t.absent(s.isSpaceIdle('A'))
  await g.release('A/x')
  await sleep(5)
  t.alike(idle, ['A'])
  t.ok(s.isSpaceIdle('A'))
})

test('a cancelled share still gets its drained hook when the running item settles', async (t) => {
  const g = gate()
  const drained = []
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1, onShareDrained: (sp, sh, tally) => drained.push([sh, tally]) })
  s.beginShare('A', 'sh', 1)
  s.enqueue(spec('A', 'x'))
  await sleep(5)
  s.cancelShare('A', 'sh')
  t.alike(drained, [], 'not yet — nothing settled')
  await g.release('A/x')
  await sleep(5)
  t.is(drained.length, 1, 'fires once the executor is out, so the revert is flushed and announced')
  t.is(drained[0][0], 'sh')
  t.ok(drained[0][1].cancelled, 'with the cancelled pass\'s tally')
})

test('a cancelled item that ran to completion counts for nobody', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1 })
  s.beginShare('A', 'sh', 1)
  s.enqueue(spec('A', 'x'))
  await sleep(5)
  s.cancelShare('A', 'sh')
  s.beginShare('A', 'sh', 1)
  s.enqueue(spec('A', 'y'))
  const drained = s.whenDrained('A', 'sh')
  await g.release('A/x')
  await sleep(5)
  await g.release('A/y')
  const t0 = await drained
  t.is(t0.uploaded, 1, 'only y — x belonged to the cancelled pass')
})

// REGRESSION (FIX-SCHED-TERMINAL-ZEROS: settleDrain deleted the tally before onShareDrained, whose
// progress flush read statusFor → done: 0, failed: 0 on every completion event.)
test('REGRESSION (FIX-SCHED-TERMINAL-ZEROS): statusFor inside onShareDrained still carries the counts', async (t) => {
  const g = gate()
  let seen = null
  const s = createPublishScheduler({
    execute: g.execute, concurrency: () => 2,
    onShareDrained: (sp, sh) => { seen = s.statusFor(sp, sh) },
  })
  s.beginShare('A', 'sh', 3)
  s.enqueue(spec('A', 'x'))
  s.enqueue(spec('A', 'y'))
  s.enqueue(spec('A', 'z', { op: OP.RETIRE }))
  await sleep(5)
  await g.releaseAll()
  await sleep(5)
  await g.releaseAll()
  await sleep(5)
  t.is(seen.done, 3)
  t.is(seen.totalOnDisk, 3, 'the denominator rides along')
  t.is(seen.queued + seen.running, 0)
})

test('statusFor reports the share\'s own queued bytes, not the space\'s', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1 })
  s.enqueue(spec('A', 'hold', { shareId: 'one', size: 1 }))
  await sleep(5)
  s.enqueue(spec('A', 'a', { shareId: 'one', size: 100 }))
  s.enqueue(spec('A', 'b', { shareId: 'two', size: 5000 }))
  t.is(s.statusFor('A', 'one').bytesQueued, 100)
  t.is(s.statusFor('A', 'two').bytesQueued, 5000)
  await g.releaseAll()
  await sleep(5)
  await g.releaseAll()
})

// REGRESSION (FIX-SCHED-IDLE-ORDER: onShareDrained ran before onSpaceIdle, so the drained hook's
// catalog settle looked for a batch close that had not been registered yet and announced the
// share before the closing flush landed — the owner's own list showed the last files missing.)
test('REGRESSION (FIX-SCHED-IDLE-ORDER): the space goes idle before the share is reported drained', async (t) => {
  const g = gate()
  const order = []
  const s = createPublishScheduler({
    execute: g.execute, concurrency: () => 1,
    onSpaceIdle: () => order.push('idle'),
    onShareDrained: () => order.push('drained'),
  })
  s.beginShare('A', 'sh', 1)
  s.enqueue(spec('A', 'x'))
  await sleep(5)
  await g.release('A/x')
  await sleep(5)
  t.alike(order, ['idle', 'drained'])
})

// A loose file's cancel: one path, no pass semantics. A queued item leaves at once; a running one
// is signalled and settles CANCELLED when its executor returns.
test('cancelPath drops a queued item and signals a running one', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1 })
  const running = s.enqueue(spec('A', 'slow'))
  const waiting = s.enqueue(spec('A', 'later'))
  await sleep(5)
  const queuedCancel = s.cancelPath('A', 'sh', 'later')
  t.is(queuedCancel.cancelled, 1)
  t.is((await waiting.settled).outcome, 'cancelled')
  await queuedCancel.exited
  t.absent(s.isPending('A', 'sh', 'later'), 'a queued item never ran, so it has exited at once')
  const runningCancel = s.cancelPath('A', 'sh', 'slow')
  t.is(runningCancel.cancelled, 1)
  const item = [...s._running][0]
  t.ok(item.signal.aborted, 'the running hash is told to stop')
  t.ok(s.isPending('A', 'sh', 'slow'), 'and keeps its place until the executor returns')
  t.alike(await running.settled, { outcome: 'cancelled' }, 'the caller is released at once, with no reason: it asked')
  let exited = false
  runningCancel.exited.then(() => { exited = true })
  await sleep(10)
  t.absent(exited, 'exited waits for the executor')
  await g.release('A/slow')
  await runningCancel.exited
  t.absent(s.isPending('A', 'sh', 'slow'))
  t.is(s.cancelPath('A', 'sh', 'slow').cancelled, 0, 'nothing live → nothing cancelled')
})

test('stop() resolves once every executor has returned', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1 })
  s.enqueue(spec('A', 'slow'))
  s.enqueue(spec('A', 'never'))
  await sleep(5)
  let stopped = false
  const p = s.stop({ settleMs: 5000 }).then(() => { stopped = true })
  await sleep(20)
  t.absent(stopped, 'waits on the running item')
  await g.release('A/slow')
  await p
  t.ok(stopped)
  t.absent(g.started.includes('A/never'), 'nothing starts after stop')
})

test('pendingRelPaths lists queued and running paths for a share', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1 })
  s.enqueue(spec('A', 'one'))
  s.enqueue(spec('A', 'two'))
  s.enqueue(spec('A', 'other', { shareId: 'else' }))
  await sleep(5)
  t.alike(s.pendingRelPaths('A', 'sh').sort(), ['one', 'two'])
  t.alike(s.pendingRelPaths('A', 'else'), ['other'])
  t.alike(s.pendingRelPaths('B', 'sh'), [])
  await g.releaseAll()
})

test('queuedAddPaths lists only the publishes still waiting for a slot', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1 })
  s.enqueue(spec('A', 'running', { size: 1 }))
  s.enqueue(spec('A', 'waiting', { size: 42 }))
  s.enqueue(spec('A', 'leaving', { op: OP.RETIRE }))
  s.enqueue(spec('A', 'other', { shareId: 'else' }))
  await sleep(5)
  t.alike(g.started, ['A/running'], 'precondition: one slot, held')
  t.alike(s.queuedAddPaths('A', 'sh'), ['waiting'], 'not the running item, not a retire')
  t.alike(s.queuedAddPaths('B', 'sh'), [])
  await g.releaseAll()
})

// REGRESSION (FIX-INDEX-START): the scheduler reported progress only from run()'s finally, so while
// a multi-GB hash held a slot nobody had been told the item started — every consumer of statusFor()
// went on describing a queue that had already moved on, for as long as the hash took.
test('REGRESSION (FIX-INDEX-START): an item that STARTS is reported, not only one that settles', async (t) => {
  const g = gate()
  const reports = []
  const s = createPublishScheduler({
    execute: g.execute,
    concurrency: () => 1,
    onProgress: (spaceId, shareId) => reports.push(s.statusFor(spaceId, shareId)),
  })
  s.beginShare('s1', 'sh1', 2)
  s.enqueue({ spaceId: 's1', shareId: 'sh1', relPath: 'a.bin', op: OP.PUBLISH, size: 10, priority: PRIORITY.BULK })
  s.enqueue({ spaceId: 's1', shareId: 'sh1', relPath: 'b.bin', op: OP.PUBLISH, size: 20, priority: PRIORITY.BULK })
  await sleep(0)

  const latest = () => reports[reports.length - 1]
  t.is(g.started.length, 1, 'precondition: one item runs and holds the only slot, one waits')
  t.ok(reports.length > 0, 'the lane reported without waiting for anything to settle')
  t.is(latest().running, 1, 'the held item is reported as running')
  t.is(latest().queued, 1, 'and the one that started nothing is reported as waiting')

  await g.release('s1/a.bin')
  t.is(latest().running, 1, 'the second item is now the running one')
  await g.releaseAll()
  await sleep(0)
  t.is(reports[reports.length - 1].running, 0, 'a drained lane reports nothing running')
  t.is(reports[reports.length - 1].queued, 0)
})

// REGRESSION (FIX-INDEX-RETIRE): the per-share counters had no notion of op, so a retire — enqueued
// with the departing file's size as its sort key — was reported as work to add, with bytes to read.
test('REGRESSION (FIX-INDEX-RETIRE): retires are not counted as additions', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1 })
  s.beginShare('s1', 'sh1', 0)
  s.enqueueMany([
    { spaceId: 's1', shareId: 'sh1', relPath: 'gone-a.bin', op: OP.RETIRE, size: 1024 * 1024, priority: PRIORITY.BULK },
    { spaceId: 's1', shareId: 'sh1', relPath: 'gone-b.bin', op: OP.RETIRE, size: 2048 * 1024, priority: PRIORITY.BULK },
  ])
  await sleep(0)

  const deleting = s.statusFor('s1', 'sh1')
  t.is(deleting.queued + deleting.running, 2, 'the lane still reports the work it holds')
  t.is(deleting.adding, 0, 'but none of it is an addition')
  t.is(deleting.bytesQueued, 0, 'and a retire reads no bytes')

  s.enqueue({ spaceId: 's1', shareId: 'sh1', relPath: 'new.bin', op: OP.PUBLISH, size: 4096, priority: PRIORITY.BULK })
  const mixed = s.statusFor('s1', 'sh1')
  t.is(mixed.adding, 1, 'a publish alongside them counts exactly once')
  t.is(mixed.bytesQueued, 4096, 'and contributes only its own bytes')
  await g.releaseAll()
})

// REGRESSION (FIX-INDEX-CANCEL): cancelShare empties the queue, but with no item of that share
// holding a slot there is no settle behind it — so the last report anyone saw was the pre-cancel
// depth, and a view driven by it stayed latched on work that no longer exists.
test('REGRESSION (FIX-INDEX-CANCEL): cancelling a share reports the emptied lane', async (t) => {
  const g = gate()
  const reports = []
  const s = createPublishScheduler({
    execute: g.execute,
    concurrency: () => 1,
    onProgress: (spaceId, shareId) => reports.push(s.statusFor(spaceId, shareId)),
  })
  // Another space holds the only slot, so nothing of sh1's ever runs — the case with no settle.
  s.enqueue({ spaceId: 'other', shareId: 'sh0', relPath: 'hog.bin', op: OP.PUBLISH, size: 1, priority: PRIORITY.BULK })
  await sleep(0)
  s.enqueueMany([
    { spaceId: 's1', shareId: 'sh1', relPath: 'a.bin', op: OP.PUBLISH, size: 10, priority: PRIORITY.BULK },
    { spaceId: 's1', shareId: 'sh1', relPath: 'b.bin', op: OP.PUBLISH, size: 20, priority: PRIORITY.BULK },
  ])
  await sleep(0)
  t.is(s.statusFor('s1', 'sh1').adding, 2, 'precondition: two files queued behind another space')

  const before = reports.length
  s.cancelShare('s1', 'sh1')
  t.ok(reports.length > before, 'the cancel reported')
  t.is(reports[reports.length - 1].adding, 0, 'and reported the lane as empty')
  await g.releaseAll()
})

const WINDOW = 10 * 60 * 1000

test('an item that never settles is reported stalled once the window passes', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 2 })
  s.enqueue(spec('A', 'a.bin'))
  await sleep(10)

  t.alike(s.stalledItems({ windowMs: WINDOW }), [], 'an item that just started is not a wedged one')
  const rows = s.stalledItems({ now: Date.now() + WINDOW + 1, windowMs: WINDOW })
  t.alike(rows.map((r) => r.relPath), ['a.bin'])
  t.is(rows[0].shareId, 'sh', 'the row names the unit for the worker log')
  t.ok(rows[0].detail.startsWith('no progress for'))
  await g.releaseAll()
})

test('an item that beats is never stalled, however long its hash takes', async (t) => {
  const beats = []
  const holds = []
  const execute = (item, { beat }) => { beats.push(beat); return new Promise((resolve) => holds.push(resolve)) }
  const s = createPublishScheduler({ execute, concurrency: () => 1 })
  s.enqueue(spec('A', 'big.bin'))
  await sleep(10)
  t.is(beats.length, 1, 'the executor is handed its item\'s heartbeat')

  t.is(s.stalledItems({ now: Date.now() + WINDOW + 1, windowMs: WINDOW }).length, 1,
    'a pass that has reported nothing is wedged')
  beats[0]()
  t.alike(s.stalledItems({ now: Date.now() + WINDOW - 1000, windowMs: WINDOW }), [],
    'one beat re-armed the window — a multi-gigabyte hash is slow, not stuck')
  for (const resolve of holds) resolve({ outcome: 'published' })
  await sleep(10)
})

// REGRESSION (FIX-PUBLISH-WEDGE: three items that never settled held both bulk slots and the
// express lane, so publishing stopped for EVERY space until the app restarted. No crash, no log
// line, health() said ok — the only cure was a restart.)
test('REGRESSION (FIX-PUBLISH-WEDGE): evicting one wedged item resumes the lane for every space', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 2 })
  s.enqueue(spec('A', 'bulk-1'))
  s.enqueue(spec('A', 'bulk-2'))
  await sleep(10)
  s.enqueue(spec('A', 'watched', { priority: PRIORITY.INTERACTIVE }))
  await sleep(10)
  t.is(g.started.length, 3, 'both bulk slots and the express lane, all held by items that never settle')

  s.enqueue(spec('B', 'other', { priority: PRIORITY.INTERACTIVE }))
  await sleep(10)
  t.absent(g.started.includes('B/other'), 'and nothing else can start, in any space')

  t.is(s.evict(publishSlotKey('A', 'sh', 'watched')), true)
  await sleep(10)
  t.ok(g.started.includes('B/other'), 'the reclaimed slot went to the space that was starved')
  await g.releaseAll()
})

test('an evicted item keeps its path guarded until its executor returns', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 2 })
  const ticket = s.enqueue(spec('A', 'a'))
  await sleep(10)

  t.is(s.evict(publishSlotKey('A', 'sh', 'a')), true)
  t.alike(await ticket.settled, { outcome: 'cancelled', reason: CANCEL_REASON.STALLED }, 'callers waiting on this run are released now, told why')

  s.enqueue(spec('A', 'a'))
  await sleep(10)
  t.is(g.started.filter((p) => p === 'A/a').length, 1, 'the path never gets a second executor')

  await g.release('A/a')
  await sleep(10)
  t.is(g.started.filter((p) => p === 'A/a').length, 2, 'its one queued rerun starts once the zombie returns')
  await g.releaseAll()
})

test('an evicted item is reported stalled, not as queued work nothing is doing', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 2 })
  s.enqueue(spec('A', 'a'))
  await sleep(10)
  t.alike([s.statusFor('A', 'sh').running, s.statusFor('A', 'sh').stalled, s.statusFor('A', 'sh').queued], [1, 0, 0])

  s.evict(publishSlotKey('A', 'sh', 'a'))
  const after = s.statusFor('A', 'sh')
  t.alike([after.running, after.stalled, after.queued], [0, 1, 0], 'it holds no slot and has not returned')
  await g.releaseAll()
  await sleep(10)
  t.alike([s.statusFor('A', 'sh').running, s.statusFor('A', 'sh').stalled], [0, 0], 'and is gone once it does')
})

test('evicting a key that is not running is a no-op', (t) => {
  const s = createPublishScheduler({ execute: async () => ({ outcome: 'published' }) })
  t.is(s.evict(publishSlotKey('A', 'sh', 'nope')), false)
})

// REGRESSION (FIX-EVICTED-ADDING: the queue's `adding` counter is decremented only by settle(),
// which an evicted item's never-returning executor never reaches. statusFor therefore reported the
// self-contradictory { running: 0, queued: 0, stalled: 1, adding: 1 }, and both owner-side announce
// paths gate on `adding > 0` — so the share re-broadcast "indexing 1 file" to every member every
// five seconds for the life of the process, for a file the recovery had given up on.)
test('REGRESSION (FIX-EVICTED-ADDING): an evicted item stops counting as work still being added', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 2 })
  s.enqueue(spec('A', 'a'))
  await sleep(10)
  t.is(s.statusFor('A', 'sh').adding, 1, 'a running publish is work being added')

  s.evict(publishSlotKey('A', 'sh', 'a'))
  const after = s.statusFor('A', 'sh')
  t.is(after.adding, 0, 'an evicted one is not — the indexing indicator must be able to stop')
  t.is(after.stalled, 1, 'it is reported as stalled instead, which is what it is')
  await g.releaseAll()
})

test('a retire evicted from its slot never counted as an addition anyway', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 2 })
  s.enqueue(spec('A', 'gone', { op: OP.RETIRE }))
  await sleep(10)
  t.is(s.statusFor('A', 'sh').adding, 0)
  s.evict(publishSlotKey('A', 'sh', 'gone'))
  t.is(s.statusFor('A', 'sh').adding, 0, 'and the discount cannot push it negative')
  await g.releaseAll()
})

// REGRESSION (FIX-SLOT-KEY-SPACE: the lane's liveness map is one map across every space, but it was
// keyed on the item's own key — shareId + relPath — which carries no space. Every space's loose
// files share the one LOOSE_SHARE_ID, so two spaces holding a same-named loose file collided on a
// single entry: one space's settle deleted the other's heartbeat, and the still-running item then
// read healthy forever. That is the precise defect this feature exists to catch, reintroduced.)
test('REGRESSION (FIX-SLOT-KEY-SPACE): a same-named path in two spaces is two units, not one', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 4 })
  const loose = '__loose__'
  s.enqueue({ spaceId: 'A', shareId: loose, relPath: 'notes.txt', op: OP.PUBLISH, size: 1 })
  s.enqueue({ spaceId: 'B', shareId: loose, relPath: 'notes.txt', op: OP.PUBLISH, size: 1 })
  await sleep(10)
  t.is(g.started.length, 2, 'both spaces are publishing their own copy')

  // A settles; B is still running and must keep its own heartbeat.
  await g.release('A/notes.txt')
  await sleep(10)

  const far = Date.now() + WINDOW + 1
  const rows = s.stalledItems({ now: far, windowMs: WINDOW })
  t.is(rows.length, 1, 'B is still visible as a unit after A settled under the same path')
  t.is(rows[0]?.spaceId, 'B')
  t.not(rows[0]?.key, publishSlotKey('A', loose, 'notes.txt'), 'the two spaces never shared a key')
  await g.releaseAll()
})

// REGRESSION (FIX-EVICTED-ROW: an evicted item was dropped from the reported units the moment it
// was evicted. The supervision policy prunes the counters of any unit nobody reports any more, so
// the recovery budget reset on every attempt — maxRecoveries could never be reached and the error
// line naming the stuck file could never print. health() flipped back to ok in the same breath,
// while the executor was still holding the file.)
test('REGRESSION (FIX-EVICTED-ROW): an evicted item stays reported until its executor returns', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 2 })
  s.enqueue(spec('A', 'a'))
  await sleep(10)
  const key = publishSlotKey('A', 'sh', 'a')
  t.is(s.evict(key), true)

  // Reported without consulting the heartbeat: the point is that it is still out there, and a
  // zombie that resumes beating must not erase its own record.
  const rows = s.stalledItems({ windowMs: WINDOW })
  t.is(rows.length, 1, 'still one unit, immediately after eviction and inside the window')
  t.is(rows[0]?.key, key)
  t.is(rows[0]?.evicted, true, 'flagged so the service can report it as beyond recovery')

  await g.releaseAll()
  await sleep(10)
  t.alike(s.stalledItems({ windowMs: WINDOW }), [], 'and it leaves only when the executor returns')
})

// An executor that can be released per invocation, not per path: the eviction cases run two
// executors over the SAME path (a zombie and its replacement), which a path-keyed gate cannot hold.
function invocations() {
  const started = []
  const holds = []
  const execute = async (item) => {
    started.push(item.spaceId + '/' + item.relPath)
    await new Promise((resolve) => holds.push(resolve))
    return { outcome: 'published' }
  }
  return {
    execute,
    started,
    releaseFirst: async () => { holds.shift()?.(); await sleep(0) },
    releaseAll: async () => { for (const r of holds.splice(0)) r(); await sleep(0) },
  }
}

// REGRESSION (FIX-EVICT-CEILING: nothing bounded how many executors could be abandoned. Before this
// verb a wedged item held its slot, which capped the stuck executors at the width of the lane;
// freeing slots without a ceiling let a dead mount accumulate one more — with its file handle and
// its read buffers — every stall window, for the life of the process.)
test('REGRESSION (FIX-EVICT-CEILING): the lane never abandons more executors than it has slots', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 2 })
  s.enqueue(spec('A', 'a'))
  s.enqueue(spec('A', 'b'))
  await sleep(10)
  s.enqueue(spec('A', 'c', { priority: PRIORITY.INTERACTIVE }))
  await sleep(10)
  t.is(g.started.length, 3, 'both bulk slots and the express lane')

  t.is(s.evict(publishSlotKey('A', 'sh', 'a')), true)
  t.is(s.evict(publishSlotKey('A', 'sh', 'b')), true)
  t.is(s.evict(publishSlotKey('A', 'sh', 'c')), false, 'at the ceiling the item keeps its slot')

  const rows = s.stalledItems({ now: Date.now() + WINDOW + 1, windowMs: WINDOW })
  t.is(rows.length, 3, 'and it is still reported, so the supervisor spends its budget and gives up')
  t.is(rows.filter((r) => r.evicted).length, 2)
  await g.releaseAll()
})

// REGRESSION (FIX-DRAIN-EVICTED: stop() and cancelSpace() watch `running`, which an evicted item
// has already left — so a drain reported itself complete while that item's executor was still
// reading the file. PublishService._close returned at once and the lifecycle closed the store
// underneath a live read.)
test('REGRESSION (FIX-DRAIN-EVICTED): stop() waits for an evicted executor too', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 2 })
  s.enqueue(spec('A', 'a'))
  await sleep(10)
  s.evict(publishSlotKey('A', 'sh', 'a'))

  let drained = false
  s.stop({ settleMs: 3000 }).then(() => { drained = true })
  await sleep(40)
  t.absent(drained, 'the executor is still on the file, so the lane has not drained')

  await g.releaseAll()
  await sleep(20)
  t.ok(drained, 'and it drains the moment the executor returns')
})

test('cancelSpace waits for an evicted executor of that space', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 2 })
  s.enqueue(spec('A', 'a'))
  await sleep(10)
  s.evict(publishSlotKey('A', 'sh', 'a'))

  let done = false
  s.cancelSpace('A', { settleMs: 3000 }).then(() => { done = true })
  await sleep(40)
  t.absent(done, 'the space is not clear while its executor is still out there')
  await g.releaseAll()
  await sleep(20)
  t.ok(done)
})

// REGRESSION (FIX-SETTLE-OWN-QUEUE: the settle in run()'s finally looked the queue up by space, but
// cancelSpace DELETES a space's queue. A late-returning item then settled against the queue that
// replaced it — decrementing counters for work that queue never admitted, and deleting the byKey
// entry of the live item holding that same path, which is the guard that makes one path one
// executor.)
test('REGRESSION (FIX-SETTLE-OWN-QUEUE): a late item settles against the queue it was taken from', async (t) => {
  const inv = invocations()
  const s = createPublishScheduler({ execute: inv.execute, concurrency: () => 2 })
  s.enqueue(spec('A', 'a'))
  await sleep(10)
  // Awaited alongside a ref'd timer: cancelSpace's settle timer is unref'd, so awaiting it while
  // the only other pending work is a promise would empty the event loop.
  const cancelled = s.cancelSpace('A', { settleMs: 10 })
  await sleep(40)
  await cancelled                                  // the space's queue is dropped, 'a' still runs

  s.enqueue(spec('A', 'a'))                        // a fresh queue, a fresh item for the same path
  await sleep(10)
  t.is(inv.started.length, 2, 'the new item started')
  t.ok(s.isPending('A', 'sh', 'a'), 'and owns the path')

  await inv.releaseFirst()                         // the ZOMBIE returns
  await sleep(10)
  t.ok(s.isPending('A', 'sh', 'a'), 'the late settle did not delete the live item holding that path')
  await inv.releaseAll()
})

// ── a sliced fill ────────────────────────────────────────────────────────────────────────────

const bulk = (relPath, over = {}) => ({ spaceId: 's1', shareId: 'sh1', relPath, op: OP.PUBLISH, size: 10, priority: PRIORITY.BULK, ...over })

test('a fill starts nothing until it ends, then the lane picks from the whole pass', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1, order: () => 'smallest-first' })
  s.beginShare('s1', 'sh1', 3)
  const fill = s.beginFill('s1', 'sh1')
  fill.add([bulk('big.bin', { size: 900 }), bulk('mid.bin', { size: 500 })])
  await sleep(0)
  t.is(g.started.length, 0, 'a slice on its own starts no executor')
  t.is(s.statusFor('s1', 'sh1').queued, 2, 'but its items are queued and reported')
  fill.add([bulk('small.bin', { size: 1 })])
  fill.end()
  await sleep(0)
  t.alike(g.started, ['s1/small.bin'], 'the first item is the best of every slice, as one enqueueMany would pick it')
  await g.releaseAll()
})

test('a fill ends like enqueueMany: the same items, the same tally', async (t) => {
  const specs = Array.from({ length: 7 }, (_, i) => bulk(`f${i}.bin`, { size: 10 + i }))
  const drained = { many: [], fill: [] }
  const run = async (name, admit) => {
    const s = createPublishScheduler({
      execute: async (item) => ({ outcome: item.op === OP.RETIRE ? 'retired' : 'published' }),
      concurrency: () => 2,
      onShareDrained: (spaceId, shareId, tally) => drained[name].push({ ...tally }),
    })
    s.beginShare('s1', 'sh1', specs.length)
    admit(s)
    return await s.whenDrained('s1', 'sh1')
  }
  const many = await run('many', (s) => s.enqueueMany(specs))
  const sliced = await run('fill', (s) => {
    const fill = s.beginFill('s1', 'sh1')
    fill.add(specs.slice(0, 3))
    fill.add(specs.slice(3))
    fill.end()
  })
  t.alike(sliced, many, 'the pass collects the same counts')
  t.is(sliced.uploaded, 7)
  t.alike(drained.fill, drained.many, 'and the share is reported drained the same number of times, with the same counts')
})

// Retires settle without any real I/O, so every item of a slice can settle before the next slice
// is added. That is a slice finishing, never the pass.
test('a slice that settles before the next one arrives does not report the share drained', async (t) => {
  const g = gate()
  const drained = []
  const idle = []
  const s = createPublishScheduler({
    execute: g.execute,
    concurrency: () => 1,
    onShareDrained: (spaceId, shareId, tally) => drained.push({ ...tally }),
    onSpaceIdle: (spaceId) => idle.push(spaceId),
  })
  // An item of an earlier pass still holds a slot, so the lane runs while the fill is open.
  s.beginShare('s1', 'sh1', 3)
  s.enqueue(bulk('earlier.bin'))
  await sleep(0)
  t.alike(g.started, ['s1/earlier.bin'], 'precondition: an earlier item is running')

  const fill = s.beginFill('s1', 'sh1')
  fill.add([bulk('a.bin')])
  await g.release('s1/earlier.bin')
  await g.release('s1/a.bin')
  t.is(s.statusFor('s1', 'sh1').queued + s.statusFor('s1', 'sh1').running, 0, 'precondition: everything added so far has settled')
  t.alike(drained, [], 'the share is not reported drained while the fill is open')
  t.alike(idle, [], 'and its batch is not closed under the slices still to come')

  fill.add([bulk('b.bin')])
  fill.end()
  await sleep(0)
  t.alike(drained, [], 'ending a fill with work pending reports nothing either')
  await g.release('s1/b.bin')
  t.is(drained.length, 1, 'the share drains once, when the whole pass has settled')
  t.is(drained[0].uploaded, 3, 'with every slice counted')
  t.alike(await s.whenDrained('s1', 'sh1'), { uploaded: 3, deleted: 0, failed: 0, totalOnDisk: 3 })
})

test('a fill whose last slice already settled reports the held drain when it ends', async (t) => {
  const g = gate()
  const drained = []
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1, onShareDrained: (spaceId, shareId, tally) => drained.push({ ...tally }) })
  s.beginShare('s1', 'sh1', 2)
  s.enqueue(bulk('earlier.bin'))
  await sleep(0)
  const fill = s.beginFill('s1', 'sh1')
  fill.add([bulk('a.bin')])
  await g.release('s1/earlier.bin')
  await g.release('s1/a.bin')
  t.alike(drained, [])
  fill.end()
  t.is(drained.length, 1, 'the drain the fill held back is delivered at its end')
  t.is(drained[0].uploaded, 2)
  fill.end()
  t.is(drained.length, 1, 'ending twice delivers nothing twice')
})

test('an empty fill reports no drain', async (t) => {
  const drained = []
  const s = createPublishScheduler({ execute: gate().execute, onShareDrained: () => drained.push(1) })
  s.beginShare('s1', 'sh1', 0)
  s.beginFill('s1', 'sh1').end()
  await sleep(0)
  t.alike(drained, [], 'nothing settled, so nothing drained')
  t.alike(await s.whenDrained('s1', 'sh1'), { uploaded: 0, deleted: 0, failed: 0, totalOnDisk: 0 }, 'and the pass still collects its tally')
})

test('a cancel during a fill empties what the fill admitted', async (t) => {
  const g = gate()
  const s = createPublishScheduler({ execute: g.execute, concurrency: () => 1 })
  s.beginShare('s1', 'sh1', 4)
  const fill = s.beginFill('s1', 'sh1')
  fill.add([bulk('a.bin'), bulk('b.bin')])
  t.is(s.cancelShare('s1', 'sh1'), 2, 'both queued items are released')
  fill.end()
  await sleep(0)
  t.is(g.started.length, 0, 'and ending the fill starts none of them')
  t.is(s.statusFor('s1', 'sh1').adding, 0)
})
