import test from 'brittle'
import {
  THEME_FAMILIES, DEFAULT_THEME_FAMILY, offeredFamilies, effectiveFamily, onlyVersion, themeVersion, windowBackground,
} from '../../src/shared/contract/themes.js'
import { themeChoiceView, lastDayOf } from '../../src/renderer/model/theme-choice.js'

// Local time, as the app reads it: the last day ends at local midnight.
const LAST_MOMENT = new Date(2027, 0, 3, 23, 59, 59)
const DAY_AFTER = new Date(2027, 0, 4, 0, 0, 0)
const ids = (families) => families.map((f) => f.id)

test('the season: six themes are offered, with Winter in Rosé Pine\'s place through its last day', (t) => {
  t.alike(ids(offeredFamilies(new Date(2026, 11, 20))), ['mirall', 'solarized', 'catppuccin', 'winter', 'gruvbox', 'contrast'])
  t.alike(ids(offeredFamilies(LAST_MOMENT)), ['mirall', 'solarized', 'catppuccin', 'winter', 'gruvbox', 'contrast'])
})

test('the season: from the day after, Rosé Pine stands where Winter stood, without a release', (t) => {
  t.alike(ids(offeredFamilies(DAY_AFTER)), ['mirall', 'solarized', 'catppuccin', 'rosepine', 'gruvbox', 'contrast'])
  t.alike(ids(offeredFamilies(new Date(2027, 11, 20))), ids(offeredFamilies(DAY_AFTER)), 'the season does not come back by itself')
})

test('the season: whoever had Winter picked lands on Mirall, not on the theme that replaced it', (t) => {
  t.is(effectiveFamily('winter', LAST_MOMENT).id, 'winter')
  t.is(effectiveFamily('winter', DAY_AFTER).id, DEFAULT_THEME_FAMILY)
  t.is(effectiveFamily('rosepine', LAST_MOMENT).id, DEFAULT_THEME_FAMILY, 'not offered yet')
  t.is(effectiveFamily('rosepine', DAY_AFTER).id, 'rosepine')
  for (const junk of ['nope', '', null, undefined, 7]) t.is(effectiveFamily(junk, LAST_MOMENT).id, DEFAULT_THEME_FAMILY)
})

test('every seasonal family names a known family to stand in for, and only Winter has an effect', (t) => {
  for (const f of THEME_FAMILIES) {
    if (f.lastDay) {
      t.ok(/^\d{4}-\d{2}-\d{2}$/.test(f.lastDay), `${f.id}: lastDay is a date`)
      t.ok(THEME_FAMILIES.some((o) => o.id === f.standsFor && !o.lastDay), `${f.id}: stands for a lasting family`)
    }
    t.ok(f.versions.length >= 1 && f.versions.every((v) => v === 'light' || v === 'dark'), `${f.id}: versions`)
  }
  t.alike(ids(THEME_FAMILIES.filter((f) => f.effect)), ['winter'])
  t.alike(lastDayOf(THEME_FAMILIES.find((f) => f.id === 'winter')), new Date(2027, 0, 3))
  t.is(lastDayOf(THEME_FAMILIES[0]), null)
})

// No shipped family comes in one version; the state is built and held by a family only tests know.
const DARK_ONLY = Object.freeze({ id: 'night', name: 'Night', versions: ['dark'], background: { light: '#000000', dark: '#000000' } })
const WITH_DARK_ONLY = [...THEME_FAMILIES, DARK_ONLY]

test('a family with both versions follows the mode; a one-version family ignores it', (t) => {
  const mirall = THEME_FAMILIES[0]
  t.is(onlyVersion(mirall), null)
  t.is(themeVersion(mirall, 'light', true), 'light')
  t.is(themeVersion(mirall, 'system', true), 'dark')
  t.is(themeVersion(mirall, 'system', false), 'light')
  t.is(onlyVersion(DARK_ONLY), 'dark')
  for (const mode of ['light', 'system', 'dark']) t.is(themeVersion(DARK_ONLY, mode, false), 'dark')
})

test('the one-version state: the mode control shows the version and locks the rest, keeping the stored mode', (t) => {
  const now = new Date(2026, 11, 20)
  const locked = themeChoiceView({ mode: 'light', family: 'night', now, families: WITH_DARK_ONLY })
  t.is(locked.selected.id, 'night')
  t.is(locked.only, 'dark')
  t.alike(locked.segments, [
    { mode: 'light', selected: false, locked: true },
    { mode: 'system', selected: false, locked: true },
    { mode: 'dark', selected: true, locked: false },
  ])
  const free = themeChoiceView({ mode: 'light', family: 'gruvbox', now, families: WITH_DARK_ONLY })
  t.is(free.only, null)
  t.alike(free.segments.map((s) => [s.selected, s.locked]), [[true, false], [false, false], [false, false]])
  t.alike(ids(themeChoiceView({ mode: 'dark', family: 'winter', now: DAY_AFTER }).families), ids(offeredFamilies(DAY_AFTER)))
  t.is(themeChoiceView({ mode: 'dark', family: 'winter', now: DAY_AFTER }).selected.id, 'mirall')
})

test('the native window background follows the family in effect and its version', (t) => {
  const now = new Date(2026, 11, 20)
  t.is(windowBackground({ family: 'gruvbox', mode: 'dark', systemDark: false, now }), '#282828')
  t.is(windowBackground({ family: 'gruvbox', mode: 'system', systemDark: false, now }), '#fbf1c7')
  t.is(windowBackground({ family: 'winter', mode: 'dark', systemDark: false, now }), '#101a2b')
  t.is(windowBackground({ family: 'winter', mode: 'dark', systemDark: false, now: DAY_AFTER }), '#282c34', 'after the season: Mirall')
  t.is(windowBackground({ family: undefined, mode: 'light', systemDark: true, now }), '#fbf9f5')
})
