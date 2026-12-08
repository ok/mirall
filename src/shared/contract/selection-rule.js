// A selection over a folder share, held as a rule rather than a list of names: the window ticks
// files it has not loaded, and a folder may hold more names than a request can carry.
//
// Three kinds of mark, most specific first: a file by its path; a run of the files directly in one
// folder, between two names in listing order; a folder with everything below it. A file is covered
// when the most specific mark that reaches it is on: its own, else a run it sits in, else the
// nearest marked folder above it. Each mark carries the filter terms it was made under, and covers
// only what all of them keep, so a folder ticked while filtering is those matches and not the
// folder.
//
// Pure and shared: the window edits the rule, the worker resolves it against the catalog.
import { foldSearchText } from './text-fold.js'

/** @typedef {{ on: boolean, needles: string[] }} SelectionMark */
/** @typedef {SelectionMark & { dir: string, from: string | null, to: string | null }} SelectionRun */
/** @typedef {{ dirs: Record<string, SelectionMark>, files: Record<string, SelectionMark>, runs: SelectionRun[] }} SelectionRule */
/** @typedef {'on' | 'off' | 'mixed'} BoxState */

/** @type {Readonly<SelectionRule>} */
export const EMPTY_RULE = Object.freeze({ dirs: {}, files: {}, runs: [] })

/** @param {string} path @returns {string} */
const parentOf = (path) => path.slice(0, Math.max(path.lastIndexOf('/'), 0))

/** @param {string} path @returns {string} */
const nameOf = (path) => path.slice(path.lastIndexOf('/') + 1)

/** @param {string} term @returns {string} */
export const needleOf = (term) => foldSearchText(String(term || '').trim())

/** @param {string} needle @returns {string[]} */
const needlesFor = (needle) => (needle === '' ? [] : [needle])

/** @param {string} dir @param {string} path @returns {boolean} */
const isBelow = (dir, path) => dir === '' || path.startsWith(dir + '/')

/**
 * Whether a filter term shows a file: its name matches, or the name of a folder above it does.
 * @param {string} needle @param {string} relPath @returns {boolean}
 */
export function needleKeeps(needle, relPath) {
  return needle === '' || relPath.split('/').some((segment) => foldSearchText(segment).includes(needle))
}

/** @param {SelectionMark} mark @param {string} relPath @returns {boolean} */
const markCovers = (mark, relPath) => mark.on && mark.needles.every((needle) => needleKeeps(needle, relPath))

/** @param {SelectionRule} rule @param {string} dir @returns {SelectionMark | null} */
function nearestDirMark(rule, dir) {
  for (let up = dir; ; up = parentOf(up)) {
    const mark = rule.dirs[up]
    if (mark) return mark
    if (up === '') return null
  }
}

/**
 * @param {SelectionRun} run @param {string} dir @param {string} name
 * @param {(a: string, b: string) => number} compare
 * @returns {boolean}
 */
function runHolds(run, dir, name, compare) {
  return run.dir === dir && (run.from === null || compare(run.from, name) <= 0) && (run.to === null || compare(name, run.to) <= 0)
}

/**
 * Whether the rule covers a file. `compare` is the listing's order of names, which is what a run's
 * two ends are read in.
 * @param {SelectionRule} rule @param {string} relPath @param {(a: string, b: string) => number} compare
 * @returns {boolean}
 */
export function ruleCovers(rule, relPath, compare) {
  const own = rule.files[relPath]
  if (own) return markCovers(own, relPath)
  const dir = parentOf(relPath)
  const name = nameOf(relPath)
  // The run made last is the one that speaks: a later gesture over the same files replaces an earlier one.
  for (let i = rule.runs.length - 1; i >= 0; i--) {
    if (runHolds(rule.runs[i], dir, name, compare)) return markCovers(rule.runs[i], relPath)
  }
  const above = nearestDirMark(rule, dir)
  return above !== null && markCovers(above, relPath)
}

/** @param {SelectionRule} rule @returns {boolean} */
export function ruleIsEmpty(rule) {
  return ![...Object.values(rule.dirs), ...Object.values(rule.files), ...rule.runs].some((mark) => mark.on)
}

/**
 * @template T
 * @param {Record<string, T>} record @param {(key: string) => boolean} keep
 * @returns {Record<string, T>}
 */
const pick = (record, keep) => Object.fromEntries(Object.entries(record).filter(([key]) => keep(key)))

/**
 * Tick or untick a folder with everything below it, under the filter in force. Every mark below it
 * goes: the folder now speaks for them. An untick that leaves nothing above it on needs no mark.
 * @param {SelectionRule} rule @param {string} dir @param {boolean} on @param {string} needle
 * @returns {SelectionRule}
 */
export function markFolder(rule, dir, on, needle) {
  const outside = (/** @type {string} */ path) => !isBelow(dir, path)
  const dirs = pick(rule.dirs, (path) => path !== dir && outside(path))
  const files = pick(rule.files, outside)
  const runs = rule.runs.filter((run) => run.dir !== dir && outside(run.dir))
  const above = dir === '' ? null : nearestDirMark({ ...rule, dirs }, parentOf(dir))
  if (on || above?.on) dirs[dir] = { on, needles: needlesFor(needle) }
  return { dirs, files, runs }
}

/**
 * Tick or untick one file.
 * @param {SelectionRule} rule @param {string} relPath @param {boolean} on @param {string} needle
 * @returns {SelectionRule}
 */
export function markFile(rule, relPath, on, needle) {
  return { ...rule, files: { ...rule.files, [relPath]: { on, needles: on ? needlesFor(needle) : [] } } }
}

/**
 * Tick the files directly in a folder from one name to another, both included; null stands for the
 * folder's first or last file. Marks on single files inside the folder go: the run speaks for them.
 * @param {SelectionRule} rule @param {{ dir: string, from: string | null, to: string | null }} span @param {string} needle
 * @param {(a: string, b: string) => number} compare
 * @returns {SelectionRule}
 */
export function markRun(rule, { dir, from, to }, needle, compare) {
  const run = { dir, from, to, on: true, needles: needlesFor(needle) }
  const files = pick(rule.files, (path) => !(parentOf(path) === dir && runHolds(run, dir, nameOf(path), compare)))
  return { ...rule, files, runs: [...rule.runs, run] }
}

/**
 * "Deselect hidden": every mark that is on keeps only what the filter in force shows.
 * @param {SelectionRule} rule @param {string} needle @returns {SelectionRule}
 */
export function restrictRule(rule, needle) {
  if (needle === '') return rule
  /** @template {SelectionMark} M @param {M} mark @returns {M} */
  const narrow = (mark) => (mark.on && !mark.needles.includes(needle) ? { ...mark, needles: [...mark.needles, needle] } : mark)
  return {
    dirs: Object.fromEntries(Object.entries(rule.dirs).map(([path, mark]) => [path, narrow(mark)])),
    files: pick(rule.files, (path) => !rule.files[path].on || needleKeeps(needle, path)),
    runs: rule.runs.map(narrow),
  }
}

/** @param {SelectionMark} mark @param {string} needle @returns {boolean} */
const speaksFor = (mark, needle) => mark.needles.every((own) => own === needle)

/**
 * What a folder's box shows under the filter in force: on when the folder is covered whole and
 * nothing below says otherwise, off when nothing in it is covered, mixed in between. Read from the
 * marks alone, so files ticked one by one never turn their folder's box fully on.
 * @param {SelectionRule} rule @param {string} dir @param {string} needle @returns {BoxState}
 */
export function folderBoxState(rule, dir, needle) {
  const above = nearestDirMark(rule, dir)
  const on = above !== null && above.on
  const below = [
    ...Object.entries(rule.dirs).filter(([path]) => path !== dir && isBelow(dir, path)).map(([, mark]) => mark),
    ...Object.entries(rule.files).filter(([path]) => isBelow(dir, path)).map(([, mark]) => mark),
    ...rule.runs.filter((run) => run.dir === dir || isBelow(dir, run.dir)),
  ]
  if (!on) return below.some((mark) => mark.on) ? 'mixed' : 'off'
  if (!speaksFor(/** @type {SelectionMark} */ (above), needle)) return 'mixed'
  return below.some((mark) => !mark.on || !speaksFor(mark, needle)) ? 'mixed' : 'on'
}

/** @param {unknown} mark @returns {mark is SelectionMark} */
function isMark(mark) {
  const m = /** @type {SelectionMark | null} */ (mark)
  return typeof m === 'object' && m !== null && typeof m.on === 'boolean' && Array.isArray(m.needles) && m.needles.every((n) => typeof n === 'string')
}

/** @param {unknown} record @returns {record is Record<string, SelectionMark>} */
const isMarkRecord = (record) => typeof record === 'object' && record !== null && !Array.isArray(record) && Object.values(record).every(isMark)

/** @param {unknown} run @returns {boolean} */
function isRun(run) {
  const r = /** @type {SelectionRun} */ (run)
  const end = (/** @type {unknown} */ name) => name === null || typeof name === 'string'
  return isMark(run) && typeof r.dir === 'string' && end(r.from) && end(r.to)
}

/**
 * A rule that crossed a process boundary as JSON, or null when it is not one.
 * @param {string} text @returns {SelectionRule | null}
 */
export function readRule(text) {
  /** @type {SelectionRule | null} */
  let rule
  try { rule = JSON.parse(text) } catch { return null }
  if (typeof rule !== 'object' || rule === null) return null
  if (!isMarkRecord(rule.dirs) || !isMarkRecord(rule.files) || !Array.isArray(rule.runs) || !rule.runs.every(isRun)) return null
  return { dirs: rule.dirs, files: rule.files, runs: rule.runs }
}
