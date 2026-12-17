// How the data layer tells the tips service what the person did, without importing it: the service
// installs the receiver when it starts, and a hint with no receiver installed is dropped.
export const TIP_HINT = Object.freeze({
  FILE_CHECKED: 'file-checked',
  LIMIT_SET: 'limit-set',
  SINGLE_DOWNLOAD: 'single-download',
  LOOSE_DOWNLOAD: 'loose-download',
  MANY_DOWNLOADED: 'many-downloaded',
  DOWNLOADS_AT_ONCE: 'downloads-at-once',
  CANCELLED_WAITING: 'cancelled-waiting',
  TRANSFER: 'transfer',
  FILE_ADDED: 'file-added',
  UNSHARED: 'unshared',
  FOLDER_SHARED: 'folder-shared',
  FOLDER_UNSHARED: 'folder-unshared',
  FOLDER_RELOCATED: 'folder-relocated',
  MIRROR_EDITED: 'mirror-edited',
  REVEALED: 'revealed',
  DOWNLOAD_FOLDER_SET: 'download-folder-set',
  INVITED: 'invited',
  APPROVED: 'approved',
})

/**
 * @typedef {{
 *   spaceId?: string, shareId?: string, folder?: string, path?: string, name?: string,
 *   bytes?: number, activeMs?: number, startedAt?: number, received?: boolean, autoAdmit?: boolean,
 * }} TipHintDetail
 */

/** @type {((kind: string, detail: TipHintDetail) => void) | null} */
let receiver = null

/** @param {(kind: string, detail: TipHintDetail) => void} fn */
export function initTipHints(fn) {
  receiver = fn
}

export function resetTipHints() {
  receiver = null
}

/** @param {string} kind @param {TipHintDetail} [detail] */
export function tipHint(kind, detail = {}) {
  receiver?.(kind, detail)
}
