import test from 'brittle'
import { createFolderFollow, createRereadPacer, createChangeAsker, createListingFollower, heldPage, REREAD_SPACING_MS } from '../../src/renderer/model/folder-follow.js'

const file = (relPath, over = {}) => ({ relPath, size: 1, hash: 'h', mtime: 1, status: 'available', localPath: null, verified: false, mirrored: false, pendingBytes: 0, errorCode: null, transferId: null, ...over })
const folder = (path, over = {}) => ({ name: path.split('/').pop(), path, fileCount: 1, totalBytes: 1, folderCount: 0, preparing: 0, onDevice: 0, downloading: 0, ...over })
const page = (dir, entries, folders = [], numbers = {}) => ({ dir, folders, entries, offset: 0, count: entries.length, complete: true, total: 10, totalBytes: 100, onDevice: 0, onDeviceBytes: 0, ...numbers })
const answer = (over = {}) => ({ token: 'j.1', kind: 'rows', rows: [], folders: [], relisted: [], total: 10, totalBytes: 100, onDevice: 0, onDeviceBytes: 0, ...over })

test('a changed row covers the page that holds it, and every other row keeps its object', (t) => {
  const follow = createFolderFollow()
  const a = file('reel/a.mov')
  const b = file('reel/b.mov')
  const held = page('reel', [a, b], [folder('reel/cuts')])
  const startedAt = follow.stamp()

  t.is(follow.cover(held, startedAt), held, 'nothing changed: the very page')

  const changed = file('reel/b.mov', { status: 'downloaded' })
  const cuts = folder('reel/cuts', { onDevice: 1 })
  t.alike(follow.take(answer({ rows: [changed], folders: [cuts], onDevice: 1, onDeviceBytes: 1 })), [], 'no page is read again for a changed row')

  const covered = follow.cover(held, startedAt)
  t.is(covered.entries[0], a, 'the row that did not change is the same object')
  t.is(covered.entries[1], changed, 'the changed row is the answer\'s')
  t.is(covered.folders[0], cuts, 'and so is the folder row above it')
  t.alike([covered.onDevice, covered.onDeviceBytes, covered.total], [1, 1, 10], 'the share\'s numbers come with the answer')
  t.is(held.entries[1], b, 'the page that was read is left as it was')
})

test('an answer says which pages to read again: those of a folder where something came or went, or all', (t) => {
  const follow = createFolderFollow()
  t.alike(follow.take(answer({ rows: [file('reel/new.mov')], relisted: ['reel'] })), ['reel'])
  t.is(follow.take(answer({ kind: 'many' })), 'all', 'more changed than one answer lists')
  t.is(follow.take(answer({ kind: 'unknown', token: '' })), 'all', 'the listing cannot be followed')
})

// The order rule. A page and an answer cross on the wire, and either can hold the older state.
test('a change covers only the pages whose read started before it landed', (t) => {
  const follow = createFolderFollow()
  const old = file('a.txt', { size: 1 })
  const startedBefore = follow.stamp()
  follow.take(answer({ rows: [file('a.txt', { size: 2 })] }))
  const startedAfter = follow.stamp()

  t.is(follow.cover(page('', [old]), startedBefore).entries[0].size, 2, 'a page read before the change is covered')
  const fresh = page('', [file('a.txt', { size: 3 })])
  t.is(follow.cover(fresh, startedAfter), fresh, 'a page read after it already holds that change or a later one')

  follow.take(answer({ rows: [file('a.txt', { size: 4 })] }))
  t.is(follow.cover(fresh, startedAfter).entries[0].size, 4, 'and the next change covers it in turn')
})

test('changes no held page needs are forgotten', (t) => {
  const follow = createFolderFollow()
  follow.take(answer({ rows: [file('a.txt')], folders: [folder('x')] }))
  follow.take(answer({ rows: [file('b.txt')] }))
  t.is(follow.size(), 3)
  follow.prune(1)
  t.is(follow.size(), 1, 'every page was read after the first answer')
  follow.prune(0)
  t.is(follow.size(), 1, 'a page read before the second still needs it')
})

function fakeTimers() {
  let due = null
  return {
    setTimer: (fn, ms) => { due = { fn, ms }; return due },
    clearTimer: (timer) => { if (due === timer) due = null },
    fire: () => { const { fn } = due; due = null; fn() },
    waiting: () => due,
  }
}

test('re-reads run at once, then together once per interval, with one last read as it settles', (t) => {
  const timers = fakeTimers()
  const runs = []
  const pacer = createRereadPacer({ run: (reread) => runs.push(reread), setTimer: timers.setTimer, clearTimer: timers.clearTimer })

  pacer.ask([])
  t.alike(runs, [], 'nothing to read is no read')
  t.is(timers.waiting(), null)

  pacer.ask(['reel'])
  t.alike(runs, [['reel']], 'the first is read at once')
  t.is(timers.waiting().ms, REREAD_SPACING_MS)

  pacer.ask(['reel'])
  pacer.ask(['cuts'])
  t.is(runs.length, 1, 'a burst inside the interval reads nothing yet')
  timers.fire()
  t.alike(runs[1], ['reel', 'cuts'], 'and is read as one when the interval ends')

  pacer.ask(['a'])
  pacer.ask('all')
  timers.fire()
  t.is(runs[2], 'all', 'everything outweighs a folder')

  timers.fire()
  t.is(runs.length, 3, 'a quiet interval reads nothing')
  t.is(timers.waiting(), null, 'and the next change is read at once again')

  pacer.ask(['b'])
  pacer.ask(['c'])
  pacer.stop()
  t.is(timers.waiting(), null, 'a stopped pacer has nothing pending')
  t.is(runs.length, 4)
})

function manualAsk() {
  const asks = []
  const ask = (since) => new Promise((resolve, reject) => asks.push({ since, resolve, reject }))
  return { ask, asks }
}
const turn = () => new Promise((resolve) => setTimeout(resolve, 0))

test('changes are asked for one ask at a time, each from the token the last answer gave', async (t) => {
  const { ask, asks } = manualAsk()
  const answers = []
  const asker = createChangeAsker({ ask, onAnswer: (a) => answers.push(a) })

  asker.nudge()
  asker.nudge()
  asker.nudge()
  await turn()
  t.alike(asks.map((a) => a.since), [''], 'the first ask has no token, and nudges during it do not ask again')

  asks[0].resolve(answer({ kind: 'unknown', token: 'j.5' }))
  await turn()
  t.alike(asks.map((a) => a.since), ['', 'j.5'], 'the nudges became one more ask, from the new token')

  asks[1].reject(new Error('timed out'))
  await turn()
  t.is(answers[1], null, 'a failed ask is reported as such')
  asker.nudge()
  await turn()
  t.is(asks[2].since, 'j.5', 'and the token stays where it was')

  asks[2].resolve(answer({ token: 'j.9' }))
  await turn()
  asker.restart()
  asker.nudge()
  await turn()
  t.is(asks[3].since, '', 'a restart asks from no token')

  asker.stop()
  asks[3].resolve(answer({ token: 'j.10' }))
  await turn()
  t.is(answers.length, 3, 'an answer after the stop reaches no one')
  asker.nudge()
  await turn()
  t.is(asks.length, 4)
})

test('a held page is the store\'s answer folded over the one held, then covered; the same object when nothing moved', (t) => {
  const follow = createFolderFollow()
  const raw = page('', [file('a.txt'), file('b.txt')])
  const first = heldPage(undefined, raw, { follow, covers: true, startedAt: follow.stamp() })
  t.is(first.page, raw)
  t.is(heldPage(first, raw, { follow, covers: true }), first, 'nothing arrived: the held page itself')
  t.is(heldPage(undefined, null, { follow, covers: true }), null, 'nothing read and nothing held')

  follow.take(answer({ rows: [file('b.txt', { size: 9 })] }))
  const second = heldPage(first, raw, { follow, covers: true })
  t.is(second.page.entries[1].size, 9, 'the change covers it')
  t.is(second.page.entries[0], raw.entries[0])

  follow.take(answer({ rows: [file('a.txt', { size: 7 })] }))
  const third = heldPage(second, raw, { follow, covers: true })
  t.alike(third.page.entries.map((row) => row.size), [7, 9], 'an earlier change stays when a later one arrives: the page is not folded from its raw answer again')

  const uncovered = heldPage(first, raw, { follow, covers: false })
  t.is(uncovered, first, 'a page that is not followed is never covered')

  const partial = { ...page('', [file('a.txt')]), complete: false }
  const kept = heldPage(third, partial, { follow, covers: true, startedAt: follow.stamp() })
  t.alike(kept.page.entries.map((row) => row.size), [7, 9], 'an incomplete answer does not replace a complete page, which stays as current as it was')

  const reread = page('', [file('a.txt', { size: 7 }), file('b.txt', { size: 9 }), file('c.txt')])
  const fresh = heldPage(kept, reread, { follow, covers: true, startedAt: follow.stamp() })
  t.is(fresh.page.entries.length, 3, 'a complete answer does')
  t.is(fresh.page.entries[0], third.page.entries[0], 'and rows that did not change keep their objects')
})

test('one follower: the first answer is asked for at the start, a hint asks again, re-reads are spaced, a resync starts over', async (t) => {
  const { ask, asks } = manualAsk()
  const timers = fakeTimers()
  const rereads = []
  let answered = 0
  const follower = createListingFollower({
    ask,
    reread: (due) => rereads.push(due),
    oldestInView: (newest) => newest,
    onAnswer: () => { answered++ },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  })
  follower.start()
  await turn()
  asks[0].resolve(answer({ kind: 'unknown', token: 'j.1' }))
  await turn()
  t.is(answered, 1)
  t.alike(rereads, ['all'], 'the first answer names no rows: what was read before it is read again')

  follower.hint({ resync: false })
  await turn()
  t.is(asks[1].since, 'j.1')
  asks[1].resolve(answer({ token: 'j.2', rows: [file('a.txt', { size: 2 })] }))
  await turn()
  t.is(rereads.length, 1, 'a changed row reads nothing')
  t.is(follower.follow.cover(page('', [file('a.txt')]), 0).entries[0].size, 2)

  follower.hint({ resync: false })
  await turn()
  asks[2].resolve(answer({ token: 'j.3', relisted: ['reel'] }))
  await turn()
  t.is(rereads.length, 1, 'a folder to read again waits for the interval the first read opened')
  timers.fire()
  t.alike(rereads[1], ['reel'])

  follower.hint({ resync: false })
  await turn()
  asks[3].reject(new Error('timed out'))
  await turn()
  timers.fire()
  t.is(rereads[2], 'all', 'a failed ask reads everything again')

  follower.hint({ resync: true })
  await turn()
  t.is(asks[4].since, '', 'after a resync no earlier token is used')
  follower.stop()
})
