// A selection over a folder share, held as a rule rather than a list of names: the window ticks
// files it has not loaded, and a folder may hold more names than a request can carry.
//
// Three kinds of mark, most specific first: a file by its path; a run of the files directly in one
// folder, between two names in listing order; a folder with everything below it. Each mark carries
// the filter terms it was made under and speaks only for the files all of them keep, so a folder
// ticked while filtering is those matches and not the folder. A file is covered when the most
// specific mark that speaks for it is on: its own, else a run it sits in, else the nearest marked
// folder above it.
//
// A folder marked under a filter replaces what was marked below it for the files the filter shows
// alone. Where marks for the others remain, they go under it as an earlier layer, which is asked
// about a file only when no mark above it speaks.
//
// Pure and shared: the window edits the rule, the worker resolves it against the catalog.
import { foldSearchText } from './text-fold.js'

/** @typedef {{ on: boolean, needles: string[] }} SelectionMark */
/** @typedef {SelectionMark & { dir: string, from: string | null, to: string | null }} SelectionRun */
/** @typedef {{ dirs: Record<string, SelectionMark>, files: Record<string, SelectionMark>, runs: SelectionRun[] }} SelectionLayer */
/** @typedef {SelectionLayer & { earlier?: SelectionLayer[] }} SelectionRule `earlier` is newest first */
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
const speaksOf = (mark, relPath) => mark.needles.every((needle) => needleKeeps(needle, relPath))

/** @param {SelectionRule} rule @returns {SelectionLayer[]} newest first */
const layersOf = (rule) => [rule, ...(rule.earlier ?? [])]

/** @param {SelectionLayer} layer @returns {boolean} */
const saysNothing = ({ dirs, files, runs }) => !runs.length && !Object.keys(dirs).length && !Object.keys(files).length

/** @param {SelectionLayer[]} layers @returns {SelectionRule} */
function ruleOf([{ dirs, files, runs }, ...rest]) {
  const earlier = rest.filter((layer) => !saysNothing(layer)).map((layer) => ({ dirs: layer.dirs, files: layer.files, runs: layer.runs }))
  return earlier.length ? { dirs, files, runs, earlier } : { dirs, files, runs }
}

/** The marked folders from `dir` up, nearest first. @param {SelectionLayer} layer @param {string} dir @returns {SelectionMark[]} */
function dirMarksFrom(layer, dir) {
  const marks = []
  for (let up = dir; ; up = parentOf(up)) {
    if (layer.dirs[up]) marks.push(layer.dirs[up])
    if (up === '') return marks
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
  for (const layer of layersOf(rule)) {
    const mark = markFor(layer, relPath, compare)
    if (mark) return mark.on
  }
  return false
}

/**
 * @param {SelectionLayer} layer @param {string} relPath @param {(a: string, b: string) => number} compare
 * @returns {SelectionMark | null}
 */
function markFor(layer, relPath, compare) {
  const own = layer.files[relPath]
  if (own && speaksOf(own, relPath)) return own
  const dir = parentOf(relPath)
  const name = nameOf(relPath)
  // The run made last is the one that speaks: a later gesture over the same files replaces an earlier one.
  for (let i = layer.runs.length - 1; i >= 0; i--) {
    const run = layer.runs[i]
    if (runHolds(run, dir, name, compare) && speaksOf(run, relPath)) return run
  }
  return dirMarksFrom(layer, dir).find((mark) => speaksOf(mark, relPath)) ?? null
}

/** @param {SelectionRule} rule @returns {boolean} */
export function ruleIsEmpty(rule) {
  return !layersOf(rule).some(({ dirs, files, runs }) => [...Object.values(dirs), ...Object.values(files), ...runs].some((mark) => mark.on))
}

/**
 * @template T
 * @param {Record<string, T>} record @param {(key: string) => boolean} keep
 * @returns {Record<string, T>}
 */
const pick = (record, keep) => Object.fromEntries(Object.entries(record).filter(([key]) => keep(key)))

/** The marks at or below a folder. @param {SelectionLayer} layer @param {string} dir @returns {SelectionMark[]} */
const marksWithin = (layer, dir) => [
  ...Object.entries(layer.dirs).filter(([path]) => path === dir || isBelow(dir, path)).map(([, mark]) => mark),
  ...Object.entries(layer.files).filter(([path]) => isBelow(dir, path)).map(([, mark]) => mark),
  ...layer.runs.filter((run) => run.dir === dir || isBelow(dir, run.dir)),
]

/**
 * A layer without the marks at or below a folder that speak only for files the filter shows.
 * @param {SelectionLayer} layer @param {string} dir @param {string} needle @returns {SelectionLayer}
 */
function clearedWithin(layer, dir, needle) {
  /** @param {SelectionMark} mark */
  const shownOnly = (mark) => needle === '' || mark.needles.includes(needle)
  return {
    dirs: pick(layer.dirs, (path) => !((path === dir || isBelow(dir, path)) && shownOnly(layer.dirs[path]))),
    files: pick(layer.files, (path) => !(isBelow(dir, path) && needleKeeps(needle, path))),
    runs: layer.runs.filter((run) => !((run.dir === dir || isBelow(dir, run.dir)) && shownOnly(run))),
  }
}

/**
 * Tick or untick a folder with everything below it that the filter in force shows. The folder now
 * speaks for those files; marks below it stay for the ones the filter hides. An untick with nothing
 * left on that could reach them needs no mark.
 * @param {SelectionRule} rule @param {string} dir @param {boolean} on @param {string} needle
 * @returns {SelectionRule}
 */
export function markFolder(rule, dir, on, needle) {
  const layers = layersOf(rule).map((layer) => clearedWithin(layer, dir, needle))
  const reached = layers.some((layer) => [...dirMarksFrom(layer, dir), ...marksWithin(layer, dir)].some((mark) => mark.on))
  if (!on && !reached) return ruleOf(layers)
  const dirs = { [dir]: { on, needles: needlesFor(needle) } }
  const [top, ...earlier] = layers
  if (marksWithin(top, dir).length) return ruleOf([{ dirs, files: {}, runs: [] }, top, ...earlier])
  return ruleOf([{ ...top, dirs: { ...top.dirs, ...dirs } }, ...earlier])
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
 * folder's first or last file. Marks on single files in it that the filter shows go: the run speaks
 * for them.
 * @param {SelectionRule} rule @param {{ dir: string, from: string | null, to: string | null }} span @param {string} needle
 * @param {(a: string, b: string) => number} compare
 * @returns {SelectionRule}
 */
export function markRun(rule, { dir, from, to }, needle, compare) {
  const run = { dir, from, to, on: true, needles: needlesFor(needle) }
  const files = pick(rule.files, (path) => !(parentOf(path) === dir && runHolds(run, dir, nameOf(path), compare) && needleKeeps(needle, path)))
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
  return ruleOf(layersOf(rule).map((layer) => ({
    dirs: Object.fromEntries(Object.entries(layer.dirs).map(([path, mark]) => [path, narrow(mark)])),
    files: pick(layer.files, (path) => !layer.files[path].on || needleKeeps(needle, path)),
    runs: layer.runs.map(narrow),
  })))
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
  // Down to the first mark on the folder, or above it, that speaks for every file shown.
  /** @type {SelectionMark[]} */
  const partial = []
  let on = false
  for (const layer of layersOf(rule)) {
    const reaching = dirMarksFrom(layer, dir)
    const whole = reaching.findIndex((mark) => speaksFor(mark, needle))
    partial.push(...marksWithin(layer, dir).filter((mark) => mark !== layer.dirs[dir]))
    partial.push(...(whole < 0 ? reaching : reaching.slice(0, whole)))
    if (whole < 0) continue
    on = reaching[whole].on
    break
  }
  return partial.some((mark) => mark.on !== on) ? 'mixed' : on ? 'on' : 'off'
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

/** @param {unknown} layer @returns {layer is SelectionLayer} */
function isLayer(layer) {
  const l = /** @type {SelectionLayer | null} */ (layer)
  return typeof l === 'object' && l !== null && isMarkRecord(l.dirs) && isMarkRecord(l.files) && Array.isArray(l.runs) && l.runs.every(isRun)
}

/**
 * A rule that crossed a process boundary as JSON, or null when it is not one.
 * @param {string} text @returns {SelectionRule | null}
 */
export function readRule(text) {
  /** @type {SelectionRule | null} */
  let rule
  try { rule = JSON.parse(text) } catch { return null }
  if (!isLayer(rule)) return null
  const { earlier = [] } = /** @type {SelectionRule} */ (rule)
  if (!Array.isArray(earlier) || !earlier.every(isLayer)) return null
  return ruleOf([rule, ...earlier])
}
