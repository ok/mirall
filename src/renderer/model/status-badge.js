// Status → badge lookup tables: every file status the worker reports maps to a badge style
// (Tailwind classes) plus an i18n label key, for both file-row kinds, and share role badges (mine /
// browse / mirrored). Pure data + lookups so the mapping is unit-testable.
import { FILE_STATUS } from '../../shared/contract/statuses.js'
/** @import { BadgeStatus, FileStatus, ShareRole } from '../types/types.js' */
/** @typedef {{ classes: string, labelKey: string }} BadgeAppearance */

/** @type {Readonly<Record<BadgeStatus, BadgeAppearance>>} */
const STYLES = {
  mine: { classes: 'bg-success text-accent', labelKey: 'status.mine' },
  'on-device': { classes: 'bg-success text-accent', labelKey: 'status.downloaded' },
  modified: { classes: 'bg-warning text-on-warning', labelKey: 'status.modified' },
  available: { classes: 'bg-surface-container-highest text-accent', labelKey: 'status.remote' },
  downloading: { classes: 'bg-info text-accent', labelKey: 'status.downloading' },
  waiting: { classes: 'bg-surface-container-highest text-accent', labelKey: 'status.waiting' },
  verifying: { classes: 'bg-info text-accent animate-pulse', labelKey: 'status.verifying' },
  preparing: { classes: 'bg-info text-accent animate-pulse', labelKey: 'status.preparing' },
  queued: { classes: 'bg-surface-container-highest text-accent', labelKey: 'status.queued' },
  publishing: { classes: 'bg-info text-accent', labelKey: 'status.publishing' },
  paused: { classes: 'bg-warning text-on-warning', labelKey: 'status.pausedInterrupted' },
  'owner-offline': { classes: 'bg-surface-container-highest text-accent', labelKey: 'status.ownerOffline' },
  unavailable: { classes: 'bg-surface-container-highest text-accent', labelKey: 'status.unavailable' },
  error: { classes: 'bg-error-container text-accent', labelKey: 'status.failed' },
  detached: { classes: 'bg-surface-container-highest text-accent', labelKey: 'status.detached' },
  missing: { classes: 'bg-warning text-on-warning', labelKey: 'status.sourceMissing' },
  // Not available, in the missing folder card's tone: the owner is here, its copy is not.
  unreachable: { classes: 'bg-warning text-on-warning', labelKey: 'status.unavailable' },
}

/** @type {Readonly<Record<FileStatus, BadgeStatus>>} */
const STATUS_TO_BADGE = {
  remote: 'available',
  preparing: 'preparing',
  downloading: 'downloading',
  waiting: 'waiting',
  verifying: 'verifying',
  queued: 'queued',
  publishing: 'publishing',
  downloaded: 'on-device',
  synced: 'on-device',
  modified: 'modified',
  unavailable: 'unavailable',
  'paused-interrupted': 'paused',
  'paused-offline': 'owner-offline',
  error: 'error',
  detached: 'detached',
  'source-missing': 'unreachable',
}

/** @type {Readonly<Record<ShareRole, BadgeAppearance>>} */
const ROLE_STYLES = {
  mine: { classes: 'bg-surface-container-highest text-accent', labelKey: 'share.badgeMine' },
  browse: { classes: 'bg-surface-container-highest text-accent', labelKey: 'share.badgeBrowse' },
  mirrored: { classes: 'bg-surface-container-highest text-accent', labelKey: 'share.badgeMirrored' },
}

// A synced copy is on this disk whoever owns it; the pill says whose it is, which the status does not.
// A missing source is the owner's to fix, so only the owner reads it as missing; anyone else just
// cannot get the file.
/** @param {FileStatus} status @param {boolean} isOwn @returns {BadgeStatus} */
export function statusToBadge(status, isOwn) {
  if (isOwn && status === FILE_STATUS.SYNCED) return 'mine'
  if (isOwn && status === FILE_STATUS.SOURCE_MISSING) return 'missing'
  return STATUS_TO_BADGE[status]
}

/** @param {BadgeStatus} badgeStatus */
export function badgeStyle(badgeStatus) {
  return STYLES[badgeStatus]
}

/** @param {ShareRole} role @param {{ paused?: boolean, missing?: boolean, unavailable?: boolean, fault?: boolean }} [opts] @returns {BadgeAppearance} */
export function roleBadge(role, opts) {
  if (opts && opts.missing) return { classes: STYLES.paused.classes, labelKey: 'share.mountPointGone' }
  // Another member's folder its owner cannot read: Not available, in the missing folder's tone.
  if (opts && opts.unavailable) return { classes: STYLES.paused.classes, labelKey: 'status.unavailable' }
  // Above the pause: an auto-paused mirror is paused AND faulted, and "Paused" is the half that
  // makes it look like the user's own doing.
  if (opts && opts.fault) return { classes: STYLES.error.classes, labelKey: 'folder.statusFault' }
  if (opts && opts.paused) return { classes: STYLES.paused.classes, labelKey: 'folder.paused' }
  return ROLE_STYLES[role] ?? ROLE_STYLES.browse
}
