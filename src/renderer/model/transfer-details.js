// What Transfer Details shows for one Activity Log row: its figures and the shape of its speed
// curve. Pure; the dialog draws what this returns.
/** @import { AuditEntry, TransferCurve, TransferTiming } from '../../shared/contract/responses.js' */
import { roundRateUp } from './speed-chart.js'

const TIMED_KINDS = new Set(['transfer.completed', 'transfer.failed', 'serve.completed'])

/** @param {AuditEntry} entry @returns {TransferTiming | null} */
export function detailsTiming(entry) {
  const timing = entry.timing
  return TIMED_KINDS.has(entry.kind) && timing && timing.activeMs > 0 && timing.bytes > 0 ? timing : null
}

// The size of the file the row is about. The timing counts only the bytes its clock saw move,
// which is less than the file after a resume or when this device served a part of it.
/** @param {AuditEntry} entry @param {TransferTiming} timing */
export function detailsSize(entry, timing) {
  const size = entry.subject?.bytes
  return typeof size === 'number' && size > 0 ? size : timing.bytes
}

/**
 * @param {TransferTiming} timing
 * @returns {{ tookMs: number, activeMs: number, pauses: number, rate: number, peakRate: number | null, startedAt: number, endedAt: number }}
 */
export function transferFigures(timing) {
  return {
    tookMs: timing.endedAt - timing.startedAt,
    activeMs: timing.activeMs,
    pauses: timing.pauses,
    rate: Math.round((timing.bytes * 1000) / timing.activeMs),
    peakRate: timing.peakRate,
    startedAt: timing.startedAt,
    endedAt: timing.endedAt,
  }
}

/**
 * @typedef {{ width: number, height: number, top: number, bottom: number }} CurveBox
 * @typedef {{ lines: string[], areas: string[], gaps: { x: number, width: number }[], averageY: number, maxRate: number }} CurveChart
 */

/**
 * The curve as runs of line between its pauses, on a round scale, with the average marked. A step
 * is drawn at its middle; a pause leaves a gap in the line.
 * @param {TransferCurve} curve @param {TransferTiming} timing @param {number} average @param {CurveBox} box
 * @returns {CurveChart}
 */
export function curveChart(curve, timing, average, box) {
  const innerH = box.height - box.top - box.bottom
  const baseY = box.top + innerH
  const maxRate = roundRateUp(Math.max(average, ...curve.rates.map((r) => r ?? 0)))
  const yOf = (/** @type {number} */ rate) => baseY - (Math.min(rate, maxRate) / maxRate) * innerH
  const step = box.width / curve.rates.length
  /** @type {{ x: number, y: number }[][]} */
  const runs = []
  /** @type {{ x: number, y: number }[]} */
  let run = []
  curve.rates.forEach((rate, i) => {
    if (rate === null) { if (run.length) runs.push(run); run = []; return }
    run.push({ x: step * i + step / 2, y: yOf(rate) })
  })
  if (run.length) runs.push(run)
  const span = Math.max(1, timing.endedAt - timing.startedAt)
  const xAt = (/** @type {number} */ t) => ((Math.min(Math.max(t, timing.startedAt), timing.endedAt) - timing.startedAt) / span) * box.width
  const lineOf = (/** @type {{ x: number, y: number }[]} */ points) => points.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ')
  return {
    lines: runs.map(lineOf),
    areas: runs.map((points) => `${lineOf(points)} L${points[points.length - 1].x.toFixed(1)} ${baseY} L${points[0].x.toFixed(1)} ${baseY} Z`),
    gaps: curve.gaps.map(([from, to]) => ({ x: xAt(from), width: Math.max(2, xAt(to) - xAt(from)) })),
    averageY: yOf(average),
    maxRate,
  }
}
