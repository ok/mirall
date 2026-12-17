// @ts-check
// The feature tips as this worker runs them: the record of what was shown and what the person did,
// and the answer to "which tip is due". The decision is made on each read from the record and the
// live facts (tip-rules.js); nothing here is written to the Activity Log or leaves the device.
import path from 'bare-path'
import { listSpaces } from '../shared/spaces/space.js'
import { roleStanding } from '../shared/spaces/member-registry.js'
import { getProfile, getLocalPublicKeyHex } from '../shared/spaces/profile.js'
import { listForeignMounts, listOwnedMounts } from '../shared/folders/mount-store.js'
import { storageBytes } from '../shared/storage/storage.js'
import { getBandwidthLimits, isTipsPreview } from '../shared/core/runtime-config.js'
import { AppError } from '../shared/core/errors.js'
import { CODES } from '../shared/contract/errors.js'
import { TIP_ACTION, TIP_ORDER, TIP_NOTE } from '../shared/contract/tips.js'
import { loadTipsState, saveTipsState } from '../shared/tips/tips-state.js'
import { initTipHints, TIP_HINT } from '../shared/tips/tip-hints.js'
import {
  DAY_MS, keyOf, noteDay, noteDayOf, noteCount, notePlace, noteSpaceOpened, noteSingleDownload, noteLooseDownload,
  noteTransfer, noteUsed, noteFileAdded, noteFolderShared, noteFolderUnshared, noteApproval, noteInvite, noteNotified,
  noteSoleOwners, tipShown, tipDismissed,
} from '../shared/tips/tip-record.js'
import { LARGE_SPACE_MEMBERS } from '../shared/tips/tip-conditions.js'
import { dueTip } from '../shared/tips/tip-rules.js'
/** @import { TipsState } from '../shared/tips/tip-record.js' */
/** @import { TipFacts, TipSpace } from '../shared/tips/tip-conditions.js' */
/** @import { TipHintDetail } from '../shared/tips/tip-hints.js' */
/** @import { TipStatus } from '../shared/contract/responses.js' */
/** @import { TipId } from '../shared/contract/tips.js' */
/** @import { Logger } from '../shared/core/logger.js' */

/** @type {TipStatus} */
const NONE = Object.freeze({ tip: null, context: Object.freeze({}) })
const DEFAULT_SPACE_ICON = 'folder'
// A member's copy that starts this soon after Mirall started was waiting for it to come online.
const WAITED_WINDOW_MS = 10 * 60 * 1000
const STORAGE_MEASURE_EVERY_MS = DAY_MS

/**
 * @typedef {{ openAtLogin?: boolean | null, deliveredAlerts?: boolean | null }} WindowFacts
 * @typedef {{ spaceId?: string | null, shareId?: string | null }} WindowPlace
 * @typedef {(state: TipsState, detail: TipHintDetail, now: number) => TipsState} HintNote
 * @typedef {(state: TipsState, place: WindowPlace, now: number) => TipsState} WindowNote
 */

/** @param {(state: TipsState, spaceId: string) => TipsState} change @returns {HintNote} */
const inSpace = (change) => (state, detail) => (detail.spaceId ? change(state, detail.spaceId) : state)

/** @type {Record<string, HintNote>} */
const HINT_NOTES = {
  [TIP_HINT.FILE_CHECKED]: (s) => noteUsed(s, 'fileChecked'),
  [TIP_HINT.LIMIT_SET]: (s) => noteUsed(s, 'limitSet'),
  [TIP_HINT.SINGLE_DOWNLOAD]: (s, { spaceId, shareId, folder = '' }) => (spaceId && shareId ? noteSingleDownload(s, { spaceId, shareId, folder }) : s),
  [TIP_HINT.LOOSE_DOWNLOAD]: inSpace(noteLooseDownload),
  [TIP_HINT.MANY_DOWNLOADED]: (s) => noteUsed(s, 'manyDownloaded'),
  [TIP_HINT.DOWNLOADS_AT_ONCE]: (s) => noteUsed(s, 'concurrent'),
  [TIP_HINT.CANCELLED_WAITING]: (s) => noteUsed(s, 'cancelledWaiting'),
  [TIP_HINT.FILE_ADDED]: (s, { spaceId, path: filePath }, now) => (spaceId && filePath ? noteFileAdded(s, { spaceId, dirKey: keyOf(path.dirname(filePath)) }, now) : s),
  [TIP_HINT.UNSHARED]: (s) => noteUsed(s, 'unshared'),
  [TIP_HINT.FOLDER_SHARED]: (s, { spaceId, name }, now) => (spaceId && name ? noteFolderShared(s, { spaceId, nameKey: keyOf(name) }, now) : s),
  [TIP_HINT.FOLDER_UNSHARED]: (s, { name }, now) => noteUsed(name ? noteFolderUnshared(s, keyOf(name), now) : s, 'unshared'),
  [TIP_HINT.FOLDER_RELOCATED]: (s) => noteUsed(s, 'relocated'),
  [TIP_HINT.MIRROR_EDITED]: (s, { spaceId, shareId }) => (spaceId && shareId ? notePlace(s, 'mirrorEdit', { spaceId, shareId }) : s),
  [TIP_HINT.REVEALED]: (s) => noteCount(s, 'reveals'),
  [TIP_HINT.DOWNLOAD_FOLDER_SET]: (s) => noteUsed(s, 'downloadFolderSet'),
  [TIP_HINT.APPROVED]: (s, { spaceId }, now) => (spaceId ? noteApproval(s, spaceId, now) : s),
}

/** @param {(state: TipsState) => TipsState} change @returns {WindowNote} */
const plain = (change) => (state) => change(state)

/** @type {Record<string, WindowNote>} */
const WINDOW_NOTES = {
  [TIP_NOTE.SHARE_DROPPED]: plain((s) => noteUsed(s, 'shareDropped')),
  [TIP_NOTE.SHARE_PICKED]: (s, { spaceId }) => noteCount(spaceId ? notePlace(s, 'sharePicked', { spaceId }) : s, 'sharePicked'),
  [TIP_NOTE.RECIPIENTS_OPENED]: plain((s) => noteCount(s, 'recipientsOpened')),
  [TIP_NOTE.DETAILS_OPENED]: plain((s) => noteUsed(s, 'detailsOpened')),
  [TIP_NOTE.TRANSFERS_OPENED]: plain((s) => noteUsed(s, 'transfersOpened')),
  [TIP_NOTE.SHORTCUTS_OPENED]: plain((s) => noteUsed(s, 'shortcutsOpened')),
  [TIP_NOTE.LARGE_FOLDER_OPENED]: (s, { spaceId, shareId }, now) => (spaceId && shareId ? noteDayOf(notePlace(s, 'largeFolder', { spaceId, shareId }), 'largeFolder', now) : s),
  [TIP_NOTE.FOLDER_FILTERED]: plain((s) => noteUsed(s, 'folderFiltered')),
  [TIP_NOTE.ACTIVITY_OPENED]: (s, _place, now) => noteDayOf(s, 'activity', now),
  [TIP_NOTE.ACTIVITY_SEARCHED]: plain((s) => noteUsed(s, 'activitySearched')),
  [TIP_NOTE.NOTIFICATION_SETTINGS_OPENED]: plain((s) => noteUsed(s, 'notificationSettingsOpened')),
  [TIP_NOTE.STORAGE_SETTINGS_OPENED]: plain((s) => noteUsed(s, 'storageSettingsOpened')),
  [TIP_NOTE.NOTIFIED]: (s, _place, now) => noteNotified(s, now),
  [TIP_NOTE.WEB_LINK_MADE]: plain((s) => noteUsed(s, 'webLinkUsed')),
}

/** @param {{ spaceId: string }} space @param {string | null} self */
function roleFacts(space, self) {
  const standing = roleStanding(space.spaceId)
  if (!standing) return { members: 0, soleOwner: false }
  return { members: standing.members.size, soleOwner: !!self && standing.owners.size === 1 && standing.owners.has(self) }
}

/**
 * @param {{
 *   storagePath: string,
 *   backupPromptDue: () => Promise<boolean>,
 *   log: Pick<Logger, 'warn'>,
 * }} deps
 */
export function createTips({ storagePath, backupPromptDue, log }) {
  const startedAt = Date.now()
  let state = noteDay(loadTipsState(storagePath), startedAt)
  let saving = Promise.resolve()
  /** @type {WindowFacts} */
  let windowFacts = {}
  /** @type {{ at: number, bytes: number | null, measuring: boolean }} */
  const storage = { at: 0, bytes: null, measuring: false }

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

  /** Measured at most once a day, in the background: a read never waits for it. */
  function storageFact() {
    if (!storage.measuring && Date.now() - storage.at >= STORAGE_MEASURE_EVERY_MS) {
      storage.measuring = true
      storageBytes()
        .then((bytes) => { storage.bytes = bytes })
        .catch((err) => log.warn('could not measure storage for tips:', err.message))
        .finally(() => { storage.at = Date.now(); storage.measuring = false })
    }
    return storage.bytes
  }

  /** @returns {Promise<TipFacts>} */
  async function facts() {
    const self = getLocalPublicKeyHex()
    const spaces = await liveSpaces()
    const limits = getBandwidthLimits()
    /** @type {TipSpace[]} */
    const tipSpaces = spaces.map((s) => ({
      spaceId: s.spaceId,
      name: s.name,
      favorite: s.favorite === true,
      since: s.joined ?? s.created ?? null,
      defaultIcon: (s.icon || DEFAULT_SPACE_ICON) === DEFAULT_SPACE_ICON,
      downloadFolder: s.downloadFolder || '',
      ...roleFacts(s, self),
    }))
    return {
      backupPromptDue: await backupPromptDue(),
      spaces: tipSpaces,
      mirrors: (await listForeignMounts()).length,
      limited: limits.download > 0 || limits.upload > 0,
      ownedFolders: (await listOwnedMounts()).length,
      hasPicture: !!(await getProfile())?.avatar,
      storageBytes: storageFact(),
      openAtLogin: windowFacts.openAtLogin ?? null,
      deliveredAlerts: windowFacts.deliveredAlerts ?? null,
    }
  }

  async function liveSpaces() {
    return (await listSpaces()).filter((s) => s.status !== 'pending' && !s.left && !s.leaving)
  }

  /** Every tip in order, each until it is dismissed, about the first space and its first own folder. @returns {Promise<TipStatus>} */
  async function preview() {
    const tip = TIP_ORDER.find((id) => !state.dismissed.includes(id))
    const [space] = await liveSpaces()
    if (!tip || !space) return NONE
    const folder = (await listOwnedMounts()).find((m) => m.spaceId === space.spaceId)
    const place = folder ? { shareId: folder.shareId, folder: path.basename(folder.mountPath) } : {}
    return { tip, context: { spaceId: space.spaceId, spaceName: space.name, ...place } }
  }

  /** @returns {Promise<TipStatus>} */
  async function due() {
    if (isTipsPreview()) return preview()
    const now = Date.now()
    const current = await facts()
    const soleOwned = current.spaces.filter((s) => s.soleOwner && s.members >= LARGE_SPACE_MEMBERS).map((s) => s.spaceId)
    void keep(noteSoleOwners(state, soleOwned, now))
    const tip = dueTip({ now, state, facts: current })
    return tip ? { tip: /** @type {TipId} */ (tip.id), context: tip.context } : NONE
  }

  /** @param {TipHintDetail} detail */
  function waitedOn(detail) {
    return !detail.received && detail.startedAt != null && detail.startedAt >= startedAt && detail.startedAt - startedAt <= WAITED_WINDOW_MS
  }

  /** @param {string} spaceId @param {boolean} autoAdmit */
  async function invited(spaceId, autoAdmit) {
    const standing = roleStanding(spaceId)
    const members = standing?.members.size ?? 0
    await note((s, now) => noteInvite(s, { spaceId, autoAdmit, members }, now))
  }

  /** @param {string} kind @param {TipHintDetail} detail */
  function onHint(kind, detail) {
    if (kind === TIP_HINT.TRANSFER) {
      const { bytes = 0, activeMs = 0, received = false, spaceId } = detail
      void note((s) => {
        const next = noteTransfer(s, { bytes, activeMs, received, spaceId })
        return waitedOn(detail) ? noteUsed(next, 'waitedOn') : next
      })
    } else if (kind === TIP_HINT.INVITED && detail.spaceId) {
      void invited(detail.spaceId, detail.autoAdmit === true)
    } else {
      const change = HINT_NOTES[kind]
      if (change) void note((s, now) => change(s, detail, now))
    }
  }
  initTipHints(onHint)
  void keep(state)

  return {
    /** @param {WindowFacts} [fromWindow] */
    async due(fromWindow) {
      if (fromWindow) windowFacts = fromWindow
      return due()
    },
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
    paletteOpened: () => note((s, now) => noteDayOf(noteUsed(s, 'paletteOpened'), 'palette', now)),
    /** @param {string} kind @param {WindowPlace} place */
    noted(kind, place) {
      const change = WINDOW_NOTES[kind]
      if (!change) throw new AppError(CODES.INVALID_ARGUMENT, `tips: no note ${kind}`)
      return note((s, now) => change(s, place, now))
    },
    flush: () => saving,
  }
}
