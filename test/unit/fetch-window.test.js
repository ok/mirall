import test from 'brittle'
import { createFetchWindow } from '../../src/shared/folders/fetch-window.js'

const turn = () => new Promise((r) => setImmediate(r))
const never = () => false

function harness(width = 24) {
  const window = createFetchWindow({ width: () => width })
  const open = []
  const state = { live: 0, peak: 0, open }
  // Starts fetches for as long as there is room, the way the walk does.
  async function feed(n, small = true) {
    for (let i = 0; i < n; i++) {
      if (!(await window.room(small, never))) return
      state.live++
      state.peak = Math.max(state.peak, state.live)
      window.start(small, () => new Promise((resolve) => open.push((ok) => { state.live--; resolve(ok) })))
    }
  }
  return { window, state, feed }
}

test('one file until one lands, then one more for each that does', async (t) => {
  const { state, feed } = harness()
  feed(50)
  await turn()
  t.is(state.live, 1)
  state.open.shift()(true); await turn()
  t.is(state.live, 2)
  state.open.shift()(true); await turn()
  t.is(state.live, 3)
})

test('files that do not land keep it at one', async (t) => {
  const { state, feed } = harness()
  feed(10)
  for (let i = 0; i < 9; i++) { await turn(); state.open.shift()(false) }
  await turn()
  t.is(state.peak, 1)
})

test('it never passes the width, and has one large file beside the small ones', async (t) => {
  const { state, feed } = harness(4)
  const small = feed(30)
  for (let i = 0; i < 26; i++) { await turn(); state.open.shift()(true) }
  await small
  t.is(state.peak, 4)
  feed(2, false)
  await turn()
  t.is(state.live, 5, 'the second large file waits')
})

test('a halted walk gets no room, and idle waits for what is under way', async (t) => {
  const { window, state, feed } = harness()
  await feed(1)
  let halted = false
  const room = window.room(true, () => halted)
  halted = true
  let idle = false
  window.idle().then(() => { idle = true })
  await turn()
  t.absent(idle)
  state.open.shift()(true)
  t.is(await room, false)
  await turn()
  t.ok(idle)
})
