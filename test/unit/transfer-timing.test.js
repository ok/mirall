import test from 'brittle'
import { createTransferClock } from '../../src/shared/transfer/transfer-timing.js'

const MB = 1000 * 1000

// Drives one run at a steady rate, one report a second, from `from` for `seconds`.
function steady(clock, { from, bytes0, seconds, rate }) {
  for (let s = 1; s <= seconds; s++) clock.note(from + s * 1000, bytes0 + s * rate)
  return { at: from + seconds * 1000, bytes: bytes0 + seconds * rate }
}

test('one run: took, active time and average follow the bytes it moved', (t) => {
  const clock = createTransferClock(null)
  clock.begin(1000, 0)
  steady(clock, { from: 1000, bytes0: 0, seconds: 30, rate: 2 * MB })
  const s = clock.summary()
  t.is(s.startedAt, 1000)
  t.is(s.endedAt, 31000)
  t.is(s.activeMs, 30000)
  t.is(s.bytes, 60 * MB)
  t.is(s.pauses, 0)
  t.is(s.peakRate, 2 * MB, 'the best five seconds of a steady run is its rate')
  t.is(s.curve, null, 'a transfer under a minute has no curve')
})

test('nothing moved is no timing', (t) => {
  const clock = createTransferClock(null)
  t.is(clock.summary(), null)
  clock.begin(0, 0)
  clock.note(1000, 0)
  t.is(clock.summary(), null)
})

test('a pause between runs is a gap: it counts toward took, never toward active time', (t) => {
  const first = createTransferClock(null)
  first.begin(0, 0)
  steady(first, { from: 0, bytes0: 0, seconds: 40, rate: MB })
  const saved = JSON.parse(JSON.stringify(first.saved))

  const second = createTransferClock(saved)
  second.begin(100000, 40 * MB)
  steady(second, { from: 100000, bytes0: 40 * MB, seconds: 40, rate: MB })
  const s = second.summary()
  t.is(s.endedAt - s.startedAt, 140000, 'took runs from the first byte to the last')
  t.is(s.activeMs, 80000, 'the sixty paused seconds are left out')
  t.is(s.bytes, 80 * MB)
  t.is(s.pauses, 1)
  t.alike(s.curve.gaps, [[40000, 100000]])
  t.is(s.curve.rates.length, 48)
  const paused = s.curve.rates.filter((r) => r === null).length
  t.ok(paused >= 18 && paused <= 22, 'the steps inside the pause are empty, not slow')
  for (const r of s.curve.rates) if (r !== null) t.ok(Math.abs(r - MB) <= MB * 0.05, 'the active steps read the run\'s rate')
})

test('a resumed run whose counter is unknown does not count the bytes already on disk', (t) => {
  const first = createTransferClock(null)
  first.begin(0, 0)
  steady(first, { from: 0, bytes0: 0, seconds: 10, rate: MB })
  const second = createTransferClock(first.saved)
  second.begin(20000, null)
  second.note(20250, 10 * MB)
  second.note(21250, 11 * MB)
  const s = second.summary()
  t.is(s.bytes, 11 * MB, 'only the megabyte this run moved is added')
  t.is(s.activeMs, 11000)
})

test('the fastest figure is the best five-second stretch, not one burst', (t) => {
  const clock = createTransferClock(null)
  clock.begin(0, 0)
  let at = steady(clock, { from: 0, bytes0: 0, seconds: 10, rate: MB })
  clock.note(at.at + 500, at.bytes + 5 * MB)
  at = { at: at.at + 500, bytes: at.bytes + 5 * MB }
  steady(clock, { from: at.at, bytes0: at.bytes, seconds: 10, rate: MB })
  const peak = clock.summary().peakRate
  t.ok(peak < 3 * MB, 'a half-second burst is averaged over five seconds')
  t.ok(peak > MB, 'but it does raise the best stretch')
})

test('a long transfer keeps its saved state small', (t) => {
  const clock = createTransferClock(null)
  clock.begin(0, 0)
  for (let s = 1; s <= 6 * 3600; s++) clock.note(s * 1000, s * MB)
  t.ok(clock.saved.samples.length <= 96, `${clock.saved.samples.length} samples after six hours`)
  const s = clock.summary()
  t.is(s.curve.rates.length, 48)
  for (const r of s.curve.rates) t.ok(Math.abs(r - MB) <= MB * 0.05)
})

test('many pauses keep at most a bounded number of gaps', (t) => {
  let saved = null
  let bytes = 0
  for (let run = 0; run < 40; run++) {
    const clock = createTransferClock(saved)
    const from = run * 20000
    clock.begin(from, bytes)
    bytes = steady(clock, { from, bytes0: bytes, seconds: 5, rate: MB }).bytes
    saved = clock.saved
  }
  t.is(saved.pauses, 39)
  t.ok(saved.gaps.length <= 24)
})
