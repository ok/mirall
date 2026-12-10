// The feature tips as this worker runs them: the record of what was shown and what the person did,
// and the answer to "which tip is due". The decision is made on each read from the record and the
// live facts (tip-rules.js); nothing here is written to the Activity Log or leaves the device.
import { listSpaces } from '../shared/spaces/space.js'
import { listForeignMounts } from '../shared/folders/mount-store.js'
import { getBandwidthLimits } from '../shared/core/runtime-config.js'
import { AppError } from '../shared/core/errors.js'
import { CODES } from '../shared/contract/errors.js'
import { TIP_ACTION, TIP_ORDER } from '../shared/contract/tips.js'
import { loadTipsState, saveTipsState } from '../shared/tips/tips-state.js'
import { initTipHints, TIP_HINT } from '../shared/tips/tip-hints.js'
import {
  dueTip, noteDay, noteSpaceOpened, noteSingleDownload, noteTransfer, noteUsed, tipShown, tipDismissed,
} from '../shared/tips/tip-rules.js'
/** @import { TipsState, TipFacts } from '../shared/tips/tip-rules.js' */
/** @import { TipHintDetail } from '../shared/tips/tip-hints.js' */
/** @import { TipStatus } from '../shared/contract/responses.js' */
/** @import { TipId } from '../shared/contract/tips.js' */

/** @type {TipStatus} */
const NONE = Object.freeze({ tip: null, context: Object.freeze({}) })

/**
 * @param {{
 *   storagePath: string,
 *   backupPromptDue: () => Promise<boolean>,
 *   log: { warn: (...args: unknown[]) => void },
 * }} deps
 */
export function createTips({ storagePath, backupPromptDue, log }) {
  let state = noteDay(loadTipsState(storagePath), Date.now())
  let saving = Promise.resolve()

  /** One write at a time, each of the newest record. @param {TipsState} next */
  function keep(next) {
    if (next === state) return saving
    state = next
    saving = saving.then(() => saveTipsState(storagePath, state)).catch((err) => log.warn('could not save the tips record:', err.message))
    return saving
  }

  /** @param {(state: TipsState, now: number) => TipsState} change */
  function note(change) {
    const now = Date.now()
    return keep(change(noteDay(state, now), now))
  }

  /** @returns {Promise<TipFacts>} */
  async function facts() {
    const spaces = (await listSpaces()).filter((s) => s.status !== 'pending' && !s.left && !s.leaving)
    const limits = getBandwidthLimits()
    return {
      backupPromptDue: await backupPromptDue(),
      spaces: spaces.map((s) => ({ spaceId: s.spaceId, name: s.name, favorite: s.favorite === true, since: s.joined ?? s.created ?? null })),
      mirrors: (await listForeignMounts()).length,
      limited: limits.download > 0 || limits.upload > 0,
    }
  }

  /** @returns {Promise<TipStatus>} */
  async function due() {
    const tip = dueTip({ now: Date.now(), state, facts: await facts() })
    return tip ? { tip: /** @type {TipId} */ (tip.id), context: tip.context } : NONE
  }

  /** @param {string} kind @param {TipHintDetail} detail */
  function onHint(kind, detail) {
    if (kind === TIP_HINT.FILE_CHECKED) void note((s) => noteUsed(s, 'fileChecked'))
    else if (kind === TIP_HINT.LIMIT_SET) void note((s) => noteUsed(s, 'limitSet'))
    else if (kind === TIP_HINT.TRANSFER) void note((s) => noteTransfer(s, { bytes: detail.bytes ?? 0, activeMs: detail.activeMs ?? 0 }))
    else if (kind === TIP_HINT.SINGLE_DOWNLOAD && detail.spaceId && detail.shareId) {
      const { spaceId, shareId, folder = '' } = detail
      void note((s) => noteSingleDownload(s, { spaceId, shareId, folder }))
    }
  }
  initTipHints(onHint)
  void keep(state)

  return {
    due,
    /** A tip that is not the one due is answered with the current state and changes nothing. @param {string} tip @param {string} action */
    async answer(tip, action) {
      if (!TIP_ORDER.some((id) => id === tip) || (action !== TIP_ACTION.SHOWN && action !== TIP_ACTION.DISMISS)) {
        throw new AppError(CODES.INVALID_ARGUMENT, `tips: no ${action} for the ${tip} tip`)
      }
      if ((await due()).tip === tip) {
        await note((s, now) => (action === TIP_ACTION.DISMISS ? tipDismissed(s, tip, now) : tipShown(s, tip, now)))
      }
      return due()
    },
    /** @param {string} spaceId */
    spaceOpened: (spaceId) => note((s, now) => noteSpaceOpened(s, spaceId, now)),
    paletteOpened: () => note((s) => noteUsed(s, 'paletteOpened')),
    flush: () => saving,
  }
}
