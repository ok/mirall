import test from 'brittle'
import { carriedLifts, MAX_NAMED_REMOVALS } from '../../src/shared/spaces/membership/removal-notice.js'

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const cut = (length) => ({ length, fork: 0 })

test('a first readmission lifts the standing removals, from where the member resumes', (t) => {
  t.alike(carriedLifts(null, [{ by: A, seq: 10, cut: cut(5) }], cut(25)), [{ by: A, seq: 10, cut: cut(5), resume: cut(25) }])
})

// REGRESSION (FIX-3: letting a member back in a second time forgot the first removal it lifted)
test('the next readmission keeps what the one it replaces lifted, each with its own stretch', (t) => {
  const earlier = { lifts: [{ by: B, seq: 10, cut: cut(5), resume: cut(25) }], resume: cut(25) }
  t.alike(carriedLifts(earlier, [{ by: A, seq: 40, cut: cut(38) }], cut(45)), [
    { by: B, seq: 10, cut: cut(5), resume: cut(25) },
    { by: A, seq: 40, cut: cut(38), resume: cut(45) },
  ])
})

test('a lift written without its own resume takes its readmission\'s, and a malformed one is dropped', (t) => {
  const earlier = { lifts: [{ by: B, seq: 10 }, { by: 'nobody', seq: 1 }, null, { by: A, seq: 'x' }], resume: cut(25) }
  t.alike(carriedLifts(earlier, [], cut(45)), [{ by: B, seq: 10, cut: null, resume: cut(25) }])
})

test('a removal still standing that was lifted before is lifted once, anew', (t) => {
  const earlier = { lifts: [{ by: B, seq: 10, cut: cut(5), resume: cut(25) }], resume: cut(25) }
  t.alike(carriedLifts(earlier, [{ by: B, seq: 10, cut: cut(5) }], cut(45)), [{ by: B, seq: 10, cut: cut(5), resume: cut(45) }])
})

test('past the most a readmission names, a removal its author replaced since goes first', (t) => {
  const lifts = [{ by: B, seq: 1, cut: cut(1), resume: cut(2) }]
  for (let i = 0; i < MAX_NAMED_REMOVALS - 1; i++) lifts.push({ by: A, seq: 10 + i, cut: cut(10 + i), resume: cut(11 + i) })
  const next = carriedLifts({ lifts, resume: cut(99) }, [{ by: A, seq: 500, cut: cut(500) }], cut(501))
  t.is(next.length, MAX_NAMED_REMOVALS)
  t.ok(next.some((l) => l.by === B && l.seq === 1), 'the only removal by another owner stays lifted')
  t.absent(next.some((l) => l.by === A && l.seq === 10), 'the oldest replaced one went')
  t.ok(next.some((l) => l.seq === 500))
})
