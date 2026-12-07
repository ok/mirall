// How long one transfer took and how fast it went, kept with the transfer while it runs and summed
// up into its Activity Log row when it ends. A transfer is one or more runs: time counts as active
// from a run's start to its last byte, and the time between runs (a pause, a stall, a restart) is a
// gap, never slow bytes. The saved state is plain data, so a pending row can carry it across a
// restart. Pure: every call takes its own time.
/** @import { TransferTiming } from '../contract/responses.js' */

const SAMPLE_STEP_MS = 5000
const MAX_SAMPLES = 96
const MAX_GAPS = 24
const PEAK_WINDOW_MS = 5000
const CURVE_POINTS = 48
const CURVE_MIN_MS = 60000

function copyOf(saved) {
  if (!saved || !Number.isFinite(saved.startedAt) || !Array.isArray(saved.samples)) return null
  return { ...saved, samples: saved.samples.map(([t, b]) => [t, b]), gaps: (saved.gaps || []).map(([a, b]) => [a, b]) }
}

// Thinning keeps the samples on a gap's edges, so bytes are never spread into a pause.
function pushSample(state, t) {
  const last = state.samples[state.samples.length - 1]
  if (last && last[0] === t) { last[1] = state.bytes; return }
  state.samples.push([t, state.bytes])
  if (state.samples.length <= MAX_SAMPLES) return
  const edges = new Set(state.gaps.flat())
  const end = state.samples.length - 1
  state.samples = state.samples.filter(([at], i) => i === 0 || i === end || i % 2 === 0 || edges.has(at))
  state.step *= 2
}

function addGap(state, from, to) {
  state.gaps.push([from, to])
  if (state.gaps.length <= MAX_GAPS) return
  const length = ([a, b]) => b - a
  const shortest = state.gaps.reduce((best, gap, i) => (length(gap) < length(state.gaps[best]) ? i : best), 0)
  state.gaps.splice(shortest, 1)
}

function bytesAt(samples, t) {
  if (t <= samples[0][0]) return samples[0][1]
  for (let i = 0; i < samples.length - 1; i++) {
    const [t0, b0] = samples[i]
    const [t1, b1] = samples[i + 1]
    if (t <= t1) return t1 === t0 ? b1 : b0 + ((b1 - b0) * (t - t0)) / (t1 - t0)
  }
  return samples[samples.length - 1][1]
}

// A step's rate is over the part of it that was not paused; a step mostly paused is a gap.
function curveOf(state) {
  const samples = [...state.samples, [state.lastAt, state.bytes]]
  const width = (state.lastAt - state.startedAt) / CURVE_POINTS
  const paused = (from, to) => state.gaps.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(b, to) - Math.max(a, from)), 0)
  const rates = []
  for (let i = 0; i < CURVE_POINTS; i++) {
    const from = state.startedAt + i * width
    const active = width - paused(from, from + width)
    const moved = bytesAt(samples, from + width) - bytesAt(samples, from)
    rates.push(active < width / 2 ? null : Math.max(0, Math.round((moved * 1000) / active)))
  }
  return { rates, gaps: state.gaps.map(([a, b]) => [a, b]) }
}

/** @returns {TransferTiming | null} */
export function timingSummary(state) {
  if (!state || state.bytes <= 0 || state.activeMs <= 0) return null
  return {
    startedAt: state.startedAt,
    endedAt: state.lastAt,
    activeMs: state.activeMs,
    bytes: state.bytes,
    pauses: state.pauses,
    peakRate: state.peakRate > 0 ? Math.round(state.peakRate) : null,
    curve: state.lastAt - state.startedAt >= CURVE_MIN_MS ? curveOf(state) : null,
  }
}

// `begin(t, bytes)` opens a run whose byte counter stands at `bytes`, or at a value not known yet
// (null): then the first report sets it rather than counting as moved.
export function createTransferClock(saved) {
  let state = copyOf(saved)
  let run = null
  let window = []

  function openRun(t) {
    if (!state) {
      state = { startedAt: t, lastAt: t, activeMs: 0, bytes: 0, pauses: 0, peakRate: 0, step: SAMPLE_STEP_MS, samples: [[t, 0]], gaps: [] }
    } else {
      addGap(state, state.lastAt, t)
      state.pauses += 1
      pushSample(state, state.lastAt)
      pushSample(state, t)
    }
    window = [[t, state.bytes]]
  }

  // The best rate over any PEAK_WINDOW_MS stretch of one run.
  function notePeak(t) {
    window.push([t, state.bytes])
    while (window.length > 2 && t - window[1][0] >= PEAK_WINDOW_MS) window.shift()
    const [t0, b0] = window[0]
    if (t - t0 >= PEAK_WINDOW_MS) state.peakRate = Math.max(state.peakRate, ((state.bytes - b0) * 1000) / (t - t0))
  }

  return {
    begin(t, bytes) {
      run = { t, bytes, open: false }
    },
    note(t, bytes) {
      if (!run) return
      if (run.bytes === null) { run.bytes = bytes; run.t = t; return }
      const delta = bytes - run.bytes
      if (delta <= 0) return
      if (!run.open) { openRun(run.t); run.open = true }
      state.activeMs += t - run.t
      state.bytes += delta
      state.lastAt = t
      run.t = t
      run.bytes = bytes
      notePeak(t)
      if (t - state.samples[state.samples.length - 1][0] >= state.step) pushSample(state, t)
    },
    get saved() { return state },
    summary() { return timingSummary(state) },
  }
}
