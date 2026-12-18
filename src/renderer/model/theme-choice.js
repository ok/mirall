// What the Appearance screen shows for a stored theme choice: the families offered today, the one
// in effect, and the mode control's segments. A family that comes in one version locks the other
// segments and shows its own as selected; the stored mode is not touched, so a family with both
// versions shows it again.
import { THEME_MODES, offeredFamilies, effectiveFamily, onlyVersion } from '../../shared/contract/themes.js'
/** @import { ThemeFamily, ThemeMode, ThemeVersion } from '../../shared/contract/themes.js' */

/**
 * @typedef {object} ThemeChoiceView
 * @property {ThemeFamily[]} families
 * @property {ThemeFamily} selected
 * @property {ThemeVersion | null} only The one version the selected family comes in, if so.
 * @property {{ mode: ThemeMode, selected: boolean, locked: boolean }[]} segments
 */

/**
 * @param {{ mode: ThemeMode, family: string, now: Date, families?: readonly ThemeFamily[] }} choice
 * @returns {ThemeChoiceView}
 */
export function themeChoiceView({ mode, family, now, families }) {
  const selected = effectiveFamily(family, now, families)
  const only = onlyVersion(selected)
  return {
    families: offeredFamilies(now, families),
    selected,
    only,
    segments: THEME_MODES.map((m) => ({
      mode: m,
      selected: only ? m === only : m === mode,
      locked: only !== null && m !== only,
    })),
  }
}

/**
 * A seasonal family's last day as a local date, for the card's badge.
 * @param {ThemeFamily} family
 * @returns {Date | null}
 */
export function lastDayOf(family) {
  if (!family.lastDay) return null
  const [y, m, d] = family.lastDay.split('-').map(Number)
  return new Date(y, m - 1, d)
}
