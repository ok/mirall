// What a shared folder leaves out, as the preview and the Activity Log both say it: one total and
// the reasons that make it up, in a fixed order, a reason with nothing in it left unsaid. Both
// places read this, so they cannot disagree on the number or the split.

/** @import { LeftOut } from '../../shared/contract/responses.js' */

const REASONS = /** @type {const} */ (['links', 'special', 'unreadable', 'names'])

/** @param {unknown} v */
const count = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)

/**
 * @param {Partial<LeftOut> | null | undefined} leftOut
 * @returns {{ total: number, reasons: { key: string, count: number }[] }}
 */
export function leftOutSplit(leftOut) {
  const reasons = REASONS
    .map((reason) => ({ key: 'leftOut.' + reason, count: count(leftOut?.[reason]) }))
    .filter((reason) => reason.count > 0)
  return { total: reasons.reduce((sum, reason) => sum + reason.count, 0), reasons }
}

// The numbers as an Activity Log entry stores them: flat, because a subject holds no objects.
/** @param {Record<string, unknown>} subject @returns {LeftOut} */
export function leftOutOfSubject(subject) {
  return {
    links: count(subject.leftOutLinks),
    special: count(subject.leftOutSpecial),
    unreadable: count(subject.leftOutUnreadable),
    names: count(subject.leftOutNames),
  }
}
