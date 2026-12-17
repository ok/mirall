// What the tips remember on this device: which were shown and dismissed, and the few facts about the
// person's own use their conditions read. Kept beside the store and never sent anywhere; written
// whole and atomically. A file that cannot be read is a fresh start: at worst a tip shows again.
import fs from 'bare-fs'
import path from 'bare-path'
import b4a from 'b4a'
import { writeFileAtomic } from '../core/atomic-file.js'
import { freshState, TIP_FLAGS, TIP_COUNTS, TIP_DAY_COUNTS, TIP_PLACES } from './tip-record.js'
/** @import { TipsState, DayCount, TipPlace } from './tip-record.js' */
/** @import { JsonValue } from '../contract/request-args.js' */

export const TIPS_STATE_FILE = 'tips-state.json'
const VERSION = 1

/** @param {string} storagePath */
const stateFile = (storagePath) => path.join(path.dirname(storagePath), TIPS_STATE_FILE)
/** @param {JsonValue | undefined} value @returns {value is number} */
const isTime = (value) => typeof value === 'number' && Number.isFinite(value)
/** @param {JsonValue | undefined} value @returns {value is number} */
const isCount = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 0
/** @param {JsonValue | undefined} value @returns {value is { [key: string]: JsonValue }} */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
/** @param {JsonValue | undefined} value @returns {value is DayCount} */
const isDayCount = (value) => isObject(value) && isCount(value.count) && isTime(value.last)

/** @template T @param {JsonValue | undefined} record @param {(value: JsonValue | undefined) => T | null} read @returns {Record<string, T>} */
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

/** @param {JsonValue | undefined} value */
const readCount = (value) => (isCount(value) ? value : null)
/** @param {JsonValue | undefined} value */
const readDayCount = (value) => (isDayCount(value) ? { count: value.count, last: value.last } : null)
/** @param {JsonValue | undefined} value */
const readStrings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [])

/** @param {JsonValue | undefined} value @returns {TipPlace | null} */
function readPlace(value) {
  if (!isObject(value) || typeof value.spaceId !== 'string') return null
  return typeof value.shareId === 'string' ? { spaceId: value.spaceId, shareId: value.shareId } : { spaceId: value.spaceId }
}

/** @param {JsonValue | undefined} value */
function readAddGoes(value) {
  if (!isObject(value) || !isCount(value.count) || !isTime(value.last) || typeof value.spaceId !== 'string') return null
  return { count: value.count, last: value.last, spaceId: value.spaceId }
}

/** @template T @param {JsonValue | undefined} record @param {readonly string[]} names @param {(value: JsonValue | undefined) => T | null} read */
function named(record, names, read) {
  const all = entriesOf(record, read)
  return Object.fromEntries(Object.entries(all).filter(([key]) => names.includes(key)))
}

/** @param {JsonValue | undefined} value */
function readInvite(value) {
  if (!isObject(value) || typeof value.spaceId !== 'string' || !isTime(value.at) || !isCount(value.members)) return null
  return { spaceId: value.spaceId, at: value.at, members: value.members }
}

/** @param {JsonValue | undefined} value */
function readFolderDownloads(value) {
  if (!isObject(value) || !isCount(value.count) || typeof value.spaceId !== 'string') return null
  return { count: value.count, spaceId: value.spaceId, folder: typeof value.folder === 'string' ? value.folder : '' }
}

/** @param {JsonValue | undefined} parsed @returns {TipsState} */
function parse(parsed) {
  const out = freshState()
  if (!isObject(parsed) || parsed.v !== VERSION) return out
  if (isTime(parsed.firstSeenAt)) out.firstSeenAt = parsed.firstSeenAt
  out.shown = entriesOf(parsed.shown, (ts) => (isTime(ts) ? ts : null))
  out.dismissed = readStrings(parsed.dismissed)
  if (isDayCount(parsed.days)) out.days = { count: parsed.days.count, last: parsed.days.last }
  out.spaceOpens = entriesOf(parsed.spaceOpens, readDayCount)
  out.singleDownloads = entriesOf(parsed.singleDownloads, readFolderDownloads)
  out.counts = named(parsed.counts, TIP_COUNTS, readCount)
  out.dayCounts = named(parsed.dayCounts, TIP_DAY_COUNTS, readDayCount)
  out.places = named(parsed.places, TIP_PLACES, readPlace)
  out.addGoes = entriesOf(parsed.addGoes, readAddGoes)
  out.folderUnshares = entriesOf(parsed.folderUnshares, (at) => (isTime(at) ? at : null))
  out.sharedSpaces = readStrings(parsed.sharedSpaces)
  out.downloadSpaces = readStrings(parsed.downloadSpaces)
  out.looseDownloads = entriesOf(parsed.looseDownloads, readCount)
  if (isObject(parsed.approvals) && isCount(parsed.approvals.count) && isTime(parsed.approvals.last)) out.approvals = { count: parsed.approvals.count, last: parsed.approvals.last }
  out.invite = readInvite(parsed.invite)
  out.soleOwnerSince = entriesOf(parsed.soleOwnerSince, (at) => (isTime(at) ? at : null))
  if (isObject(parsed.notified) && isCount(parsed.notified.day) && isCount(parsed.notified.count)) out.notified = { day: parsed.notified.day, count: parsed.notified.count }
  for (const flag of TIP_FLAGS) out[flag] = parsed[flag] === true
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
