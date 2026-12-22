// Selecting on a folder listing the window holds only a slice of. The selection is a rule
// (shared/contract/selection-rule.js), so a ticked folder or a Shift range covers files that were
// never loaded, and the worker works out what the rule covers. This is the gesture table over that
// rule; the gestures keep the meaning they have on the space screen (batch-selection.js).
// Pure, so test/unit drives it under plain Node.
import {
  EMPTY_RULE, folderBoxState, markFile, markFolder, markRun, restrictRule, ruleCovers,
} from '../../shared/contract/selection-rule.js'
import { TOP_BOX, dirId } from './batch-selection.js'

/** @import { SelectionRule } from '../../shared/contract/selection-rule.js' */
/** @import { Gesture } from './batch-selection.js' */
/** @import { Segment } from './folder-rows.js' */

/** @typedef {{ id: string, index: number, name: string | null }} RowRef a row at the moment it was clicked */
/** @typedef {{ mode: boolean, rule: SelectionRule, anchor: RowRef | null }} RuleSelection */
/**
 * @typedef {object} RuleContext
 * @property {string} needle the filter in force
 * @property {(a: string, b: string) => number} compare the listing's order of names
 * @property {readonly Segment[]} segments
 * @property {(id: string) => RowRef | null} locate where a clicked row sits now; null when it is not shown
 * @property {(id: string) => boolean} selectable whether a file row has anything a batch could act on
 */

const DIR_PREFIX = dirId('')

/** @type {RuleSelection} */
export const RULE_AT_REST = Object.freeze({ mode: false, rule: EMPTY_RULE, anchor: null })

/** @param {string} id @returns {string | null} */
const folderOf = (id) => (id.startsWith(DIR_PREFIX) ? id.slice(DIR_PREFIX.length) : null)

/** @param {string} dir @param {string} path */
const isAtOrBelow = (dir, path) => path === dir || dir === '' || path.startsWith(dir + '/')

/**
 * Every row from one clicked row to another, turned on: a folder row with everything below it, a
 * run of file rows as the files between two names. Only the two ends are known by name, which is
 * all a run needs: a stretch that reaches its folder's first or last file is open at that end.
 * @param {SelectionRule} rule @param {RowRef} a @param {RowRef} b @param {RuleContext} ctx
 * @returns {SelectionRule}
 */
export function markRange(rule, a, b, { segments, needle, compare }) {
  const [lo, hi] = a.index <= b.index ? [a, b] : [b, a]
  /** @type {string[]} */
  const taken = []
  let next = rule
  for (const s of segments) {
    if (s.start > hi.index) break
    if (s.start + s.size <= lo.index || s.kind === 'pending') continue
    const dir = s.kind === 'folder' ? s.row.path : s.dir
    if (taken.some((path) => isAtOrBelow(path, dir))) continue
    if (s.kind === 'folder') {
      next = markFolder(next, dir, true, needle)
      taken.push(dir)
      continue
    }
    const first = Math.max(lo.index, s.start)
    const last = Math.min(hi.index, s.start + s.size - 1)
    const from = first === s.start ? null : lo.name
    const to = last === s.start + s.size - 1 ? null : hi.name
    // An end inside the stretch is a clicked row, so it has a name; without one there is no run.
    if ((first !== s.start && from === null) || (last !== s.start + s.size - 1 && to === null)) continue
    next = markRun(next, { dir, from, to }, needle, compare)
  }
  return next
}

/** @param {SelectionRule} rule @param {string} id @param {RuleContext} ctx @returns {SelectionRule | null} */
function toggled(rule, id, ctx) {
  const folder = folderOf(id)
  if (folder !== null) return markFolder(rule, folder, folderBoxState(rule, folder, ctx.needle) !== 'on', ctx.needle)
  if (!ctx.selectable(id)) return null
  return markFile(rule, id, !ruleCovers(rule, id, ctx.compare), ctx.needle)
}

/**
 * The next state for a gesture on one row, or null when it is not a selection gesture there, so
 * the caller runs the row's own click. At rest the top control opens the column; once open it
 * ticks or clears everything the filter shows. At rest only a modified click opens the column;
 * while selecting a plain click toggles and a Shift click extends from the last toggled row.
 * @param {RuleSelection} state @param {string} id @param {Gesture} gesture @param {RuleContext} ctx
 * @returns {RuleSelection | null}
 */
export function nextRuleSelection(state, id, gesture, ctx) {
  if (id === TOP_BOX) {
    if (!state.mode) return { ...state, mode: true }
    const on = folderBoxState(state.rule, '', ctx.needle) !== 'on'
    return { ...state, rule: markFolder(state.rule, '', on, ctx.needle) }
  }
  if (!state.mode && gesture !== 'toggle-mod') return null
  const target = ctx.locate(id)
  // An anchor that is not shown any more is at no known row, so the target is toggled alone.
  const anchor = state.mode && gesture === 'range' && state.anchor && ctx.locate(state.anchor.id)
  if (anchor && target) {
    return { ...state, rule: markRange(state.rule, anchor, target, ctx) }
  }
  const rule = toggled(state.rule, id, ctx)
  if (!rule) return null
  return { mode: true, rule, anchor: target }
}

/** @param {RuleSelection} state @param {string} needle @returns {RuleSelection} */
export function selectAllShown(state, needle) {
  return { ...state, mode: true, rule: markFolder(state.rule, '', true, needle) }
}

/** "Deselect hidden": keep only what the filter shows. @param {RuleSelection} state @param {string} needle @returns {RuleSelection} */
export function keepShown(state, needle) {
  return { ...state, rule: restrictRule(state.rule, needle) }
}
