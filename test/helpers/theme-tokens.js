// Every theme family and version as the tokens its stylesheet block sets, for the tests that hold
// each of them to the same bar. Mirall is read from tailwind.css, the others from themes.css.
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { THEME_FAMILIES } from '../../src/shared/contract/themes.js'

const read = (p) => readFileSync(fileURLToPath(new URL('../../' + p, import.meta.url)), 'utf8')

function block(css, selector) {
  const start = css.indexOf(selector + ' {')
  if (start < 0) return null
  return css.slice(start, css.indexOf('}', start))
}

function selectorFor(family, version) {
  if (family.id === 'mirall') return version === 'dark' ? '.dark' : ':root'
  // A one-version family has a single block, on the light selector.
  const scope = version === 'dark' && family.versions.length > 1 ? '.dark' : ':root'
  return `${scope} [data-theme="${family.id}"]`
}

/** @returns {{ label: string, family: string, version: string, declared: string[], tokens: Record<string, string>, prefixed: Record<string, string> }[]} */
export function themeTokenSets() {
  const sheets = { mirall: read('src/renderer/styles/tailwind.css'), other: read('src/renderer/styles/themes.css') }
  const sets = []
  for (const family of THEME_FAMILIES) {
    for (const version of family.versions) {
      const css = block(family.id === 'mirall' ? sheets.mirall : sheets.other, selectorFor(family, version))
      const set = { label: `${family.id} ${version}`, family: family.id, version, declared: [], tokens: {}, prefixed: {} }
      for (const m of (css ?? '').matchAll(/(--[\w-]+):\s*([^;]+);/g)) {
        set.declared.push(m[1])
        if (!/^#[0-9a-fA-F]{6}$/.test(m[2]) || !m[1].startsWith('--color-')) continue
        set.tokens[m[1].slice('--color-'.length)] = m[2]
        set.prefixed[m[1].slice(2)] = m[2]
      }
      sets.push(set)
    }
  }
  return sets
}

const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }
export const rgb = (hex) => [0, 2, 4].map((i) => parseInt(hex.replace('#', '').slice(i, i + 2), 16))
export const linear = (hex) => rgb(hex).map(lin)
export const luminance = (hex) => { const [r, g, b] = linear(hex); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
export const contrast = (a, b) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }
