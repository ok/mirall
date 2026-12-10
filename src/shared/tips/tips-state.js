// What the tips remember on this device: which were shown and dismissed, and the few facts about the
// person's own use their conditions read. Kept beside the store and never sent anywhere; written
// whole and atomically. A file that cannot be read is a fresh start: at worst a tip shows again.
import fs from 'bare-fs'
import path from 'bare-path'
import b4a from 'b4a'
import { writeFileAtomic } from '../core/atomic-file.js'
import { freshState } from './tip-rules.js'
/** @import { TipsState, DayCount } from './tip-rules.js' */

export const TIPS_STATE_FILE = 'tips-state.json'
const VERSION = 1
const FLAGS = /** @type {const} */ (['paletteOpened', 'fileChecked', 'limitSet', 'largeReceived', 'longTransfer'])

/** @param {string} storagePath */
const stateFile = (storagePath) => path.join(path.dirname(storagePath), TIPS_STATE_FILE)
/** @param {unknown} value @returns {value is number} */
const isTime = (value) => typeof value === 'number' && Number.isFinite(value)
/** @param {unknown} value @returns {value is Record<string, any>} */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
/** @param {unknown} value @returns {value is DayCount} */
const isDayCount = (value) => isObject(value) && Number.isInteger(value.count) && value.count >= 0 && isTime(value.last)

/** @template T @param {unknown} record @param {(value: unknown) => T | null} read @returns {Record<string, T>} */
function entriesOf(record, read) {
  /** @type {Record<string, T>} */
  const out = {}
  if (!isObject(record)) return out
  for (const [key, value] of Object.entries(record)) {
    const kept = read(value)
    if (kept !== null) out[key] = kept
  }
  return out
}

/** @param {unknown} value */
function readFolderDownloads(value) {
  if (!isObject(value) || !Number.isInteger(value.count) || typeof value.spaceId !== 'string') return null
  return { count: value.count, spaceId: value.spaceId, folder: typeof value.folder === 'string' ? value.folder : '' }
}

/** @param {unknown} parsed @returns {TipsState} */
function parse(parsed) {
  const out = freshState()
  if (!isObject(parsed) || parsed.v !== VERSION) return out
  if (isTime(parsed.firstSeenAt)) out.firstSeenAt = parsed.firstSeenAt
  out.shown = entriesOf(parsed.shown, (ts) => (isTime(ts) ? ts : null))
  if (Array.isArray(parsed.dismissed)) out.dismissed = parsed.dismissed.filter((id) => typeof id === 'string')
  if (isDayCount(parsed.days)) out.days = { count: parsed.days.count, last: parsed.days.last }
  out.spaceOpens = entriesOf(parsed.spaceOpens, (v) => (isDayCount(v) ? { count: v.count, last: v.last } : null))
  out.singleDownloads = entriesOf(parsed.singleDownloads, readFolderDownloads)
  for (const flag of FLAGS) out[flag] = parsed[flag] === true
  return out
}

/** @param {string} storagePath @returns {TipsState} */
export function loadTipsState(storagePath) {
  try {
    return parse(JSON.parse(fs.readFileSync(stateFile(storagePath), 'utf-8')))
  } catch {
    return freshState()
  }
}

/** @param {string} storagePath @param {TipsState} state */
export async function saveTipsState(storagePath, state) {
  await writeFileAtomic(stateFile(storagePath), b4a.from(JSON.stringify({ v: VERSION, ...state })))
}
