import test from 'brittle'
import { curveChart, detailsTiming, transferFigures } from '../../src/renderer/model/transfer-details.js'

const MB = 1000 * 1000
const timing = (over = {}) => ({ startedAt: 0, endedAt: 120000, activeMs: 100000, bytes: 100 * MB, pauses: 1, peakRate: 2 * MB, curve: null, ...over })
const entry = (over = {}) => ({ kind: 'transfer.completed', outcome: 'ok', timing: timing(), ...over })

test('Transfer Details is offered on a timed transfer row only', (t) => {
  t.ok(detailsTiming(entry()))
  t.ok(detailsTiming(entry({ kind: 'serve.completed' })))
  t.ok(detailsTiming(entry({ kind: 'transfer.failed', outcome: 'error' })))
  t.is(detailsTiming(entry({ timing: null })), null, 'a row recorded before timing has none')
  t.is(detailsTiming(entry({ timing: undefined })), null)
  t.is(detailsTiming(entry({ kind: 'member.joined' })), null)
  t.is(detailsTiming(entry({ timing: timing({ activeMs: 0 }) })), null)
})

test('the average is over the active time, not the time it took', (t) => {
  const f = transferFigures(timing())
  t.is(f.tookMs, 120000)
  t.is(f.rate, MB)
})

test('the curve breaks at a pause and marks it', (t) => {
  const rates = [MB, MB, null, null, 2 * MB, 2 * MB]
  const chart = curveChart({ rates, gaps: [[40000, 80000]] }, timing(), MB, { width: 600, height: 100, top: 0, bottom: 0 })
  t.is(chart.lines.length, 2, 'two runs of line')
  t.is(chart.gaps.length, 1)
  t.is(chart.gaps[0].x, 200)
  t.is(chart.gaps[0].width, 200)
  t.is(chart.maxRate, 2 * MB)
  t.is(chart.averageY, 50, 'the average sits at its height on the scale')
})
