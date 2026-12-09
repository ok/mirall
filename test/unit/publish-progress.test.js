import test from 'brittle'
import { initPublishProgress, resetPublishProgress, makePublishProgress } from '../../src/shared/transfer/overlay/publish-progress.js'

function wired(t) {
  const emitted = []
  const broadcasts = []
  initPublishProgress({ emit: (name, payload) => emitted.push([name, payload]), broadcast: (spaceId, payload) => broadcasts.push([spaceId, payload]) })
  t.teardown(resetPublishProgress)
  return { emitted, broadcasts }
}

const KEY = { spaceId: 'S', shareId: 'sh', relPath: 'a.bin', decoKey: 'sh:a.bin' }

test('a bar that was never raised emits no terminal frame', (t) => {
  const { emitted, broadcasts } = wired(t)
  const progress = makePublishProgress(KEY)
  progress.onProgress(10)
  progress.done()
  t.is(emitted.length, 0)
  t.is(broadcasts.length, 0)
})

test('a raised bar ticks as publishing on both sides and terminates on both', (t) => {
  const { emitted, broadcasts } = wired(t)
  const progress = makePublishProgress(KEY)
  progress.onAdvertised(100)
  progress.onProgress(10)
  t.alike(emitted[0][0], 'event:decoration')
  t.alike(emitted[0][1], { channel: 'transfer', spaceId: 'S', key: 'sh:a.bin', phase: 'publishing', bytes: 10, total: 100, speed: emitted[0][1].speed, eta: emitted[0][1].eta })
  t.alike(broadcasts[0], ['S', { shareId: 'sh', relPath: 'a.bin', bytes: 10, total: 100, eta: broadcasts[0][1].eta }])
  progress.done()
  t.alike(emitted.at(-1), ['event:decoration', { channel: 'transfer', spaceId: 'S', key: 'sh:a.bin', done: true }])
  t.alike(broadcasts.at(-1), ['S', { shareId: 'sh', relPath: 'a.bin', done: true }])
})

// REGRESSION (FIX-792: every published file sent a progress frame and a terminal frame, however
// small, so a folder of thousands of small files put twice as many frames on the wire as it has
// files and outran the budget a peer meters them against.)
test('files published at once raise one bar between them, not one each', (t) => {
  const { emitted, broadcasts } = wired(t)
  let clock = 1000
  const publish = (i) => {
    const progress = makePublishProgress({ ...KEY, relPath: 'f' + i, decoKey: 'sh:f' + i }, { now: () => clock })
    progress.onAdvertised(100)
    progress.onProgress(100)
    progress.done()
  }
  for (let i = 0; i < 5000; i++) { publish(i); clock += 1 }
  // 5,000 files over five seconds: a first handful of immediate bars and one more per tick, each
  // with its terminal frame.
  t.ok(broadcasts.length <= 2 * (8 + 20), 'peers get frames for the ticks, not for the files: ' + broadcasts.length)
  t.is(emitted.length, broadcasts.length, 'and the window the same')
  t.is(broadcasts.filter(([, p]) => p.done).length * 2, broadcasts.length, 'every bar raised is taken down')
})

test('a file still hashing a tick after it was advertised raises its bar, even in a burst', (t) => {
  const { broadcasts } = wired(t)
  let clock = 1000
  for (let i = 0; i < 8; i++) makePublishProgress({ ...KEY, relPath: 'f' + i }, { now: () => clock }).onAdvertised(100)
  const slow = makePublishProgress({ ...KEY, relPath: 'slow.bin', decoKey: 'sh:slow.bin' }, { now: () => clock })
  slow.onAdvertised(1000)
  slow.onProgress(10)
  t.is(broadcasts.length, 0, 'not at once: the immediate bars were taken')
  clock += 300
  slow.onProgress(10)
  t.alike(broadcasts.map(([, p]) => [p.relPath, p.bytes]), [['slow.bin', 20]])
  slow.done()
  t.is(broadcasts.at(-1)[1].done, true)
})

test('an unwired reporter is inert rather than throwing', (t) => {
  resetPublishProgress()
  const progress = makePublishProgress(KEY)
  progress.onAdvertised(5)
  progress.onProgress(5)
  progress.done()
  t.pass('no emitter, no broadcast, no throw')
})
