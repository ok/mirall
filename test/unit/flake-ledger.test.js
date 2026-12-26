import test from 'brittle'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'
import { evaluateLedger, describeLedger, suiteOf } from '../../scripts/ci/flake-ledger.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const budgetPaths = ['flow-flake-budget.json', 'bare-flake-budget.json'].map((f) => path.join(here, '..', f))
const shard = (n, files) => ({ shard: n, files })
const SHARDS = 5
// The given reports, and a clean one from every other shard.
const full = (...reports) => Array.from({ length: SHARDS }, (_, i) => reports.find((r) => r.shard === i + 1) || shard(i + 1, []))

// A pass-on-retry used to leave a `::warning` and nothing else. An annotation is not a measurement:
// nothing aggregates it, so "is this suite getting flakier" had no answer, and the failed attempt's
// output — which the warning text itself told you to read — was never saved anywhere. These are the
// ledger's rules, exercised on fixtures so the gate is proven without spending a CI run on it.
test('the flake ledger fails a run that exceeds its budget', (t) => {
  const budget = { maxTotal: 1, perFile: {} }

  t.ok(evaluateLedger(full(shard(1, [])), budget, SHARDS).ok, 'a clean run passes')
  t.is(evaluateLedger(full(shard(1, [])), budget, SHARDS).total, 0, 'and counts nothing')

  const one = evaluateLedger(full(shard(3, [{ file: 'test/flow/a.test.js', attempts: 2, passedOnRetry: true }])), budget, SHARDS)
  t.ok(one.ok, 'a single flake is within the budget')
  t.is(one.total, 1, 'and is counted')
  t.alike(one.unbudgeted, ['test/flow/a.test.js'], 'and is named, so it can become a table entry')

  const two = evaluateLedger(full(
    shard(3, [{ file: 'test/flow/a.test.js', attempts: 2, passedOnRetry: true }]),
    shard(5, [{ file: 'test/flow/b.test.js', attempts: 2, passedOnRetry: true }]),
  ), budget, SHARDS)
  t.absent(two.ok, 'two flakes in one run exceed a budget of one')
  t.ok(two.overTotal, 'and the aggregate is what failed')
  t.ok(describeLedger(two, 'test/flow-flake-budget.json').includes('FAIL: 2 pass-on-retry exceeds'),
    'the summary says which rule failed')

  // A hard failure is the shard job's business, never the ledger's: the two must not be
  // confusable, or a broken change reads as a flaky suite.
  const hard = evaluateLedger(full(shard(2, [{ file: 'test/flow/c.test.js', attempts: 2, passedOnRetry: false }])), budget, SHARDS)
  t.ok(hard.ok, 'a file that failed BOTH attempts is not a flake')
  t.is(hard.total, 0, 'and is not counted as one')

  const named = { maxTotal: 3, perFile: { 'test/flow/a.test.js': { max: 1, why: 'known hyperdht bind race under a 2-vCPU runner' } } }
  t.ok(evaluateLedger(full(shard(1, [{ file: 'test/flow/a.test.js', attempts: 2, passedOnRetry: true }])), named, SHARDS).ok,
    'a named offender may flake up to its own cap')
  const repeat = evaluateLedger(full(
    shard(1, [{ file: 'test/flow/a.test.js', attempts: 2, passedOnRetry: true }]),
    shard(2, [{ file: 'test/flow/a.test.js', attempts: 2, passedOnRetry: true }]),
  ), named, SHARDS)
  t.absent(repeat.ok, 'a repeat offender cannot hide inside the aggregate')
  t.alike(repeat.over, ['test/flow/a.test.js flaked 2x, budget 1'], 'and the ledger names it')
})

// A shard whose report never arrived may have retried anything, so its silence is not a clean run.
test('REGRESSION (FIX-LEDGER-MISSING): a shard without a report fails the ledger', (t) => {
  const budget = { maxTotal: 1, perFile: {} }
  const budgetPath = 'test/flow-flake-budget.json'

  t.ok(evaluateLedger([shard(1, []), shard('2', [])], budget, 2).ok, 'every shard reported, numbered or as text')

  const partial = evaluateLedger([shard(1, []), shard(3, [])], budget, 3)
  t.absent(partial.ok, 'one absent report is enough')
  t.alike(partial.missing, [2], 'and the shard is named')
  const text = describeLedger(partial, budgetPath)
  t.ok(text.includes('FAIL: no report from shard 2'), 'the summary says which one')
  t.absent(text.includes('No retries.'), 'and does not call the run clean')

  t.alike(evaluateLedger([], budget, 2).missing, [1, 2], 'no reports at all is every shard missing')

  const extra = evaluateLedger([shard(1, []), shard(2, [])], budget, 1)
  t.absent(extra.ok, 'a shard beyond the expected count fails too, so the count follows the matrix')
  t.ok(describeLedger(extra, budgetPath).includes('FAIL: unexpected shard 2'), 'and is named')
})

// The committed budgets are the ratchet — one per suite that retries. A number nobody can read the
// reason for is a snapshot.
test('every committed flake budget is well formed', (t) => {
  for (const budgetPath of budgetPaths) {
    const suite = suiteOf(budgetPath)
    const budget = JSON.parse(readFileSync(budgetPath, 'utf8'))
    t.is(typeof budget.maxTotal, 'number', `${suite}: the aggregate ceiling is a number`)
    t.ok(budget.maxTotal >= 0, `${suite}: and not negative`)
    t.ok(budget._comment.length > 100, `${suite}: the file explains what the numbers mean and which way they move`)
    for (const [file, entry] of Object.entries(budget.perFile)) {
      t.is(typeof entry.max, 'number', `${file} caps its flakes`)
      t.ok(typeof entry.why === 'string' && entry.why.length > 20, `${file} says why it is listed`)
    }
  }
})
