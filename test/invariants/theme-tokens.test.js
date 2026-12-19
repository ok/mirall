import test from 'brittle'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { THEME_FAMILIES } from '../../src/shared/contract/themes.js'
import { themeTokenSets, contrast, linear, rgb } from '../helpers/theme-tokens.js'

const SETS = themeTokenSets()
const MIRALL = Object.fromEntries(SETS.filter((s) => s.family === 'mirall').map((s) => [s.version, s]))

test('a theme is data: every family and version sets exactly the token names Mirall sets', (t) => {
  const names = [...MIRALL.light.declared].sort()
  t.alike([...MIRALL.dark.declared].sort(), names, 'Mirall dark sets what Mirall light sets')
  for (const set of SETS) t.alike([...set.declared].sort(), names, set.label)
})

test('the theme stylesheet holds a block for each family version and for nothing else', (t) => {
  const css = readFileSync(fileURLToPath(new URL('../../src/renderer/styles/themes.css', import.meta.url)), 'utf8')
  const found = new Set([...css.matchAll(/^(:root|\.dark)\[data-theme="([\w-]+)"\],$/gm)].map((m) => `${m[2]} ${m[1] === '.dark' ? 'dark' : 'light'}`))
  const expected = new Set(SETS.filter((s) => s.family !== 'mirall').map((s) => s.label))
  t.alike([...found].sort(), [...expected].sort())
})

test('the native window background of every family version equals its stylesheet background', (t) => {
  for (const family of THEME_FAMILIES) {
    for (const version of family.versions) {
      const set = SETS.find((s) => s.family === family.id && s.version === version)
      t.is(family.background[version], set.tokens.background, `${set.label}: background`)
      t.is(set.tokens.surface, set.tokens.background, `${set.label}: the screen is painted in the background`)
    }
  }
})

// The contrast bar every theme meets: 4.5:1 for text on each ground it is painted on, 3:1 for a
// mark that carries meaning without text. The pairs are the ones the components paint.
const GROUNDS = ['surface', 'surface-container-lowest', 'surface-container-low', 'surface-container', 'surface-container-highest']
const TEXT_PAIRS = [
  ...['on-surface', 'on-surface-variant', 'accent'].flatMap((fg) => [...GROUNDS, 'surface-container-high', 'surface-control', 'surface-control-hover'].map((bg) => [fg, bg])),
  ...['secondary', 'error'].flatMap((fg) => GROUNDS.map((bg) => [fg, bg])),
  ['on-primary', 'primary'], ['on-primary', 'primary-hover'], ['on-secondary', 'secondary'],
  ['on-secondary-container', 'secondary-container'], ['on-icon-tile', 'icon-tile'],
  ['on-success', 'success'], ['accent', 'success'], ['on-info', 'info'], ['accent', 'info'],
  ['on-warning', 'warning'], ['on-warning-container', 'warning-container'],
  ['on-error-container', 'error-container'], ['on-error-container', 'error-container-hover'], ['accent', 'error-container'],
  ['on-info-container', 'info-container'],
]
const MARK_PAIRS = [
  ['online', 'surface'], ['online', 'surface-container-low'],
  ['primary', 'surface'], ['primary', 'surface-container-low'],
  ['secondary', 'surface'], ['secondary', 'surface-container-low'], ['secondary', 'surface-container-lowest'],
  ['on-surface-variant', 'surface-container-low'],
]

test('every theme meets the contrast bar: 4.5:1 for text, 3:1 for a mark', (t) => {
  for (const set of SETS) {
    for (const [pairs, bar] of [[TEXT_PAIRS, 4.5], [MARK_PAIRS, 3]]) {
      for (const [fg, bg] of pairs) {
        const c = contrast(set.tokens[fg], set.tokens[bg])
        t.ok(c >= bar, `${set.label}: ${fg} on ${bg} = ${c.toFixed(2)}:1`)
      }
    }
  }
})

function hue(hex) {
  const [r, g, b] = rgb(hex).map((c) => c / 255)
  const max = Math.max(r, g, b), d = max - Math.min(r, g, b)
  if (d === 0) return 0
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return (h * 60 + 360) % 360
}
const hueGap = (a, b) => { const d = Math.abs(hue(a) - hue(b)); return Math.min(d, 360 - d) }

// A status reads the same in every theme: its colour may be tuned, but it stays in the hue Mirall
// gives it. These are the saturated tokens that carry each status.
const STATUS_TOKENS = ['on-success', 'on-info', 'warning', 'error', 'online']
const HUE_TOLERANCE = 50

test('status colours keep their hue family in every theme', (t) => {
  for (const set of SETS) {
    for (const token of STATUS_TOKENS) {
      const gap = hueGap(set.tokens[token], MIRALL[set.version].tokens[token])
      t.ok(gap <= HUE_TOLERANCE, `${set.label}: ${token} is ${gap.toFixed(0)}° from Mirall's`)
    }
  }
})

// Colour-blind separation of the chart series: neighbours in the fixed series order stay apart
// under simulated protanopia and deuteranopia (Machado et al. 2009, full severity), measured as
// the CIE76 distance in Lab.
const CVD = {
  protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
}
function lab([r, g, b]) {
  const f = (v) => (v > 0.008856 ? Math.cbrt(v) : 7.787 * v + 16 / 116)
  const x = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047)
  const y = f(0.2126 * r + 0.7152 * g + 0.0722 * b)
  const z = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883)
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)]
}
const seen = (hex, m) => lab(m.map((row) => Math.min(1, Math.max(0, row.reduce((sum, k, i) => sum + k * linear(hex)[i], 0)))))
const CHART_MIN_DISTANCE = 8

test('neighbouring chart series stay apart for colour-blind viewers in every theme', (t) => {
  for (const set of SETS) {
    const series = [1, 2, 3, 4, 5, 6, 7].map((n) => set.tokens[`chart-${n}`])
    for (const [kind, m] of Object.entries(CVD)) {
      for (let i = 0; i < series.length - 1; i++) {
        const d = Math.hypot(...seen(series[i], m).map((v, k) => v - seen(series[i + 1], m)[k]))
        t.ok(d >= CHART_MIN_DISTANCE, `${set.label}: chart-${i + 1} and chart-${i + 2} under ${kind} = ${d.toFixed(1)}`)
      }
    }
  }
})
