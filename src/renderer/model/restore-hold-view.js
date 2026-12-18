// What the app may do while a restore is being confirmed or another installation stopped its writes,
// from the worker's identity status. Pure, so the rules are the same wherever a control asks. A held
// profile or a twin blocks every profile write; a space whose own catalog is held blocks sharing in that
// space. The worker refuses the same writes (restore-guard.js).

import { RESTORE_VERDICT } from '../../shared/contract/restore-verdict.js'

/** @import { RestoreStatus, TwinStatus } from '../../shared/contract/responses.js' */
/** @typedef {{ active: boolean, twin: boolean, source: 'backup' | 'key' | null, progress: RestoreStatus['profile'], heldSpaceIds: string[], canWriteProfile: boolean, canShareIn: (spaceId: string) => boolean }} RestoreHoldView */

/** @param {RestoreStatus | null} restore @param {TwinStatus | null} [twin] @returns {RestoreHoldView} */
export function restoreHoldView(restore, twin = null) {
  const progress = restore?.profile ?? null
  // Released but not yet restarted still refuses in the worker, for the seconds the restart takes.
  const profileHeld = progress !== null
  const stopped = twin !== null
  const held = new Set(restore?.heldSpaceIds ?? [])
  return {
    active: profileHeld,
    twin: stopped,
    source: restore?.source ?? null,
    progress,
    heldSpaceIds: [...held],
    canWriteProfile: !profileHeld && !stopped,
    canShareIn: (spaceId) => !profileHeld && !stopped && !held.has(spaceId),
  }
}

/** @param {RestoreHoldView} view @returns {{ lead: string, detail: string, waiting: boolean }} */
export function restoreBannerCopy(view) {
  const key = view.source === 'key'
  return {
    lead: key ? 'restore.bannerKeyLead' : 'restore.bannerBackupLead',
    detail: key ? 'restore.bannerKeyDetail' : 'restore.bannerBackupDetail',
    waiting: view.progress?.verdict === RESTORE_VERDICT.NO_HOLDER && !view.progress.released,
  }
}
