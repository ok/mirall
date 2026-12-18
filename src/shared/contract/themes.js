// The theme families the app offers, and the rules for which one is in effect. A family is a set of
// colours with a light and a dark version; Light / System / Dark picks the version. The colours
// themselves live in the renderer's themes.css, one block per family and version, and each block's
// `--color-background` equals the `background` here, which the main process paints the window with
// before the renderer loads.
//
// A family may come in one version only: it then shows in that version whatever the mode says.
// A family may name one effect, a layer the app shell draws while the family is in effect.
// A seasonal family is offered through its last day (local time) in the list position of the family
// it stands for, which takes the position back the day after.

/** @typedef {'light' | 'dark'} ThemeVersion */
/** @typedef {'light' | 'dark' | 'system'} ThemeMode */
/** @typedef {'snow'} ThemeEffect */
/**
 * @typedef {object} ThemeFamily
 * @property {string} id
 * @property {string} name The family's own name, shown untranslated unless the app words it itself.
 * @property {readonly ThemeVersion[]} versions
 * @property {Readonly<Partial<Record<ThemeVersion, string>>>} background
 * @property {ThemeEffect} [effect]
 * @property {string} [lastDay] `YYYY-MM-DD`, the last local day a seasonal family is offered.
 * @property {string} [standsFor] The family whose list position a seasonal family takes.
 */

export const THEME_MODES = Object.freeze(/** @type {const} */ (['light', 'system', 'dark']))
export const DEFAULT_THEME_FAMILY = 'mirall'

const BOTH = Object.freeze(/** @type {const} */ (['light', 'dark']))

/** @type {readonly ThemeFamily[]} */
export const THEME_FAMILIES = Object.freeze(/** @type {ThemeFamily[]} */ ([
  { id: 'mirall', name: 'Mirall', versions: BOTH, background: { light: '#fbf9f5', dark: '#282c34' } },
  { id: 'solarized', name: 'Solarized', versions: BOTH, background: { light: '#fdf6e3', dark: '#002b36' } },
  { id: 'catppuccin', name: 'Catppuccin', versions: BOTH, background: { light: '#eff1f5', dark: '#1e1e2e' } },
  { id: 'winter', name: 'Winter', versions: BOTH, background: { light: '#e6eef6', dark: '#101a2b' }, effect: 'snow', lastDay: '2027-01-06', standsFor: 'rosepine' },
  { id: 'rosepine', name: 'Rosé Pine', versions: BOTH, background: { light: '#faf4ed', dark: '#191724' } },
  { id: 'gruvbox', name: 'Gruvbox', versions: BOTH, background: { light: '#fbf1c7', dark: '#282828' } },
  { id: 'contrast', name: 'High contrast', versions: BOTH, background: { light: '#ffffff', dark: '#0a0a0a' } },
]).map((f) => Object.freeze(f)))

/** @param {Date} now @returns {string} The local calendar day, `YYYY-MM-DD`. */
function localDay(now) {
  const pad = (/** @type {number} */ n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/**
 * The families the picker lists today, in order.
 * @param {Date} now
 * @param {readonly ThemeFamily[]} [families]
 * @returns {ThemeFamily[]}
 */
export function offeredFamilies(now, families = THEME_FAMILIES) {
  const today = localDay(now)
  const inSeason = families.filter((f) => !f.lastDay || today <= f.lastDay)
  const stoodFor = new Set(inSeason.map((f) => f.standsFor))
  return inSeason.filter((f) => !stoodFor.has(f.id))
}

/**
 * The family in effect for a stored choice. A choice that is not offered today (a season that
 * ended, an id this version does not know) is the default family.
 * @param {string | null | undefined} stored
 * @param {Date} now
 * @param {readonly ThemeFamily[]} [families]
 * @returns {ThemeFamily}
 */
export function effectiveFamily(stored, now, families = THEME_FAMILIES) {
  const offered = offeredFamilies(now, families)
  return offered.find((f) => f.id === stored) ?? offered.find((f) => f.id === DEFAULT_THEME_FAMILY) ?? offered[0]
}

/**
 * The one version a family comes in, or null when the mode picks it.
 * @param {ThemeFamily} family
 * @returns {ThemeVersion | null}
 */
export function onlyVersion(family) {
  return family.versions.length === 1 ? family.versions[0] : null
}

/**
 * @param {ThemeFamily} family
 * @param {ThemeMode} mode
 * @param {boolean} systemDark
 * @returns {ThemeVersion}
 */
export function themeVersion(family, mode, systemDark) {
  const only = onlyVersion(family)
  if (only) return only
  if (mode === 'system') return systemDark ? 'dark' : 'light'
  return mode
}

/**
 * The colour the native window is painted with behind the renderer.
 * @param {{ family: string | null | undefined, mode: ThemeMode, systemDark: boolean, now: Date }} choice
 * @returns {string}
 */
export function windowBackground({ family, mode, systemDark, now }) {
  const fam = effectiveFamily(family, now)
  return /** @type {string} */ (fam.background[themeVersion(fam, mode, systemDark)])
}
