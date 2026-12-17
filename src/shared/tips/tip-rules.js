// When the app offers a feature tip, and when it stays quiet. At most one a week, each tip once, none
// while the backup question is due, none before there is a space or in the first week of use. A tip
// that was shown stays for its week unless it is dismissed or its feature gets used, and never
// returns. Two tips drawn from the same signal are kept a month apart.
// Pure: the worker keeps the record and passes the clock and the live facts in.
import { TIP, TIP_ORDER } from '../contract/tips.js'
import { DAY_MS } from './tip-record.js'
import { CONDITIONS } from './tip-conditions.js'
/** @import { TipsState } from './tip-record.js' */
/** @import { TipFacts, TipContext } from './tip-conditions.js' */

export const TIP_EVERY_MS = 7 * DAY_MS
export const FIRST_USE_QUIET_MS = 7 * DAY_MS
export const SPACED_MS = 28 * DAY_MS

/** @type {Record<string, string>} */
const SAME_SIGNAL = {
  [TIP.CHECK_FILE]: TIP.TRANSFER_DETAILS,
  [TIP.TRANSFER_DETAILS]: TIP.CHECK_FILE,
}

/** @typedef {{ id: string, context: TipContext }} DueTip */

/** @param {string} id @param {TipsState} state @param {TipFacts} facts @param {number} now @returns {DueTip | null} */
function holding(id, state, facts, now) {
  const context = CONDITIONS[id]?.(state, facts, now)
  return context ? { id, context } : null
}

/** People who used the app before it kept this record count from their oldest space. @param {TipsState} state @param {TipFacts} facts @param {number} now */
function firstUse(state, facts, now) {
  const since = facts.spaces.map((s) => s.since).filter((t) => typeof t === 'number')
  return Math.min(state.firstSeenAt ?? now, ...since)
}

/** @param {string} id @param {TipsState} state @param {number} now */
function tooSoonAfterItsPair(id, state, now) {
  const pairShownAt = state.shown[SAME_SIGNAL[id]]
  return pairShownAt != null && now - pairShownAt < SPACED_MS
}

/**
 * @param {{ now: number, state: TipsState, facts: TipFacts }} input
 * @returns {DueTip | null}
 */
export function dueTip({ now, state, facts }) {
  if (facts.backupPromptDue || facts.spaces.length === 0) return null
  if (now - firstUse(state, facts, now) < FIRST_USE_QUIET_MS) return null
  const [latest] = Object.entries(state.shown).sort((a, b) => b[1] - a[1])
  if (latest && now - latest[1] < TIP_EVERY_MS) {
    return state.dismissed.includes(latest[0]) ? null : holding(latest[0], state, facts, now)
  }
  for (const id of TIP_ORDER) {
    const tip = id in state.shown || tooSoonAfterItsPair(id, state, now) ? null : holding(id, state, facts, now)
    if (tip) return tip
  }
  return null
}
