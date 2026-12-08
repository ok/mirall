// What a mirrored folder's row on the transfers page shows: its badge, its verb, its bar and the
// sentence under its name. The state is the worker's; the numbers are the folder's own count, and
// are absent until that count has been read.
//
// A folder row shows how much of the folder is here, never a speed or a time remaining: a mirror
// fetches one file at a time, so a rate describes that file and not the folder.
import { TRANSFER_MIRROR_STATE } from '../../shared/contract/statuses.js'
import { badgeStyle } from './status-badge.js'
/** @import { TransferMirror } from '../../shared/contract/responses.js' */
/** @import { TransferMirrorState } from '../../shared/contract/statuses.js' */
/** @import { MirrorSyncSummary } from './mirror-sync.js' */
/** @import { BadgeAppearance } from './status-badge.js' */

/** @typedef {'pause' | 'resume' | 'enable' | 'retry'} MirrorVerb */
/** @typedef {{ key: string, count?: number, owner?: string, bytes?: number }} MirrorPhrase */
/**
 * @typedef {object} MirrorRowView
 * @property {BadgeAppearance} badge
 * @property {MirrorVerb} verb
 * @property {'pause' | 'play_arrow' | 'refresh'} icon
 * @property {string} verbLabelKey
 * @property {number} pct
 * @property {boolean} indeterminate
 * @property {MirrorPhrase[]} phrases
 * @property {{ key: string, count?: number, faultCode?: string } | null} alert
 */

/** @type {Readonly<Record<TransferMirrorState, BadgeAppearance>>} */
const BADGE = {
  syncing: { classes: badgeStyle('downloading').classes, labelKey: 'folder.statusSyncing' },
  waiting: badgeStyle('owner-offline'),
  paused: { classes: badgeStyle('paused').classes, labelKey: 'folder.statusPaused' },
  fault: { classes: badgeStyle('error').classes, labelKey: 'folder.statusFault' },
}

const PAUSE = /** @type {const} */ ({ verb: 'pause', icon: 'pause', verbLabelKey: 'shortcuts.folderPause' })
const RESUME = /** @type {const} */ ({ verb: 'resume', icon: 'play_arrow', verbLabelKey: 'shortcuts.folderResume' })

// A local fault is lifted by enabling the mirror again, as the folder screen's Try again does;
// files the mirror gave up on are asked for again while it keeps running.
/** @param {TransferMirror} mirror */
function verbOf(mirror) {
  if (mirror.state === TRANSFER_MIRROR_STATE.PAUSED) return RESUME
  if (mirror.state !== TRANSFER_MIRROR_STATE.FAULT) return PAUSE
  return { verb: /** @type {MirrorVerb} */ (mirror.faultCode ? 'enable' : 'retry'), icon: /** @type {const} */ ('refresh'), verbLabelKey: 'transfers.mirrorRetryNamed' }
}

/** @param {TransferMirror} mirror @param {number | null} files @param {number} bytes @returns {Array<MirrorPhrase | null>} */
function phrasesOf(mirror, files, bytes) {
  const owner = mirror.ownerName
  const left = files === null ? null : { key: 'transfers.mirrorFilesLeft', count: files }
  switch (mirror.state) {
    case TRANSFER_MIRROR_STATE.SYNCING:
      if (files === null) return [{ key: 'transfers.mirrorSyncingFrom', owner }]
      return [{ key: 'folder.syncingSummaryPeer', count: files, owner }, bytes > 0 ? { key: 'folder.syncingFetchSize', bytes } : null]
    case TRANSFER_MIRROR_STATE.WAITING:
      return [left, { key: 'transfers.mirrorOwnerOffline', owner }]
    case TRANSFER_MIRROR_STATE.PAUSED:
      return [{ key: 'folder.statusPaused' }, files === null ? null : { key: 'transfers.mirrorFilesLeftFrom', count: files, owner }]
    default:
      return [left]
  }
}

/** @param {TransferMirror} mirror */
function alertOf(mirror) {
  if (mirror.state !== TRANSFER_MIRROR_STATE.FAULT) return null
  if (mirror.blocked > 0) return { key: 'transfers.mirrorBlocked', count: mirror.blocked }
  return { key: 'transfers.mirrorStopped', faultCode: mirror.faultCode ?? '' }
}

/**
 * @param {TransferMirror} mirror
 * @param {MirrorSyncSummary | null} sync the folder's count, with the mirror taken as enabled
 * @returns {MirrorRowView}
 */
export function mirrorRowView(mirror, sync) {
  const counted = !!sync && sync.active
  const files = counted ? sync.files : null
  const phrases = phrasesOf(mirror, files, counted ? sync.bytesRemaining : 0).filter((p) => p !== null)
  const measured = counted && sync.pct !== null
  return {
    badge: BADGE[mirror.state],
    ...verbOf(mirror),
    pct: measured ? /** @type {number} */ (sync.pct) : 0,
    indeterminate: !measured,
    phrases,
    alert: alertOf(mirror),
  }
}
