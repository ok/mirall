// How the data layer tells the tips service what the person did, without importing it: the service
// installs the receiver when it starts, and a hint with no receiver installed is dropped.
export const TIP_HINT = Object.freeze({
  FILE_CHECKED: 'file-checked',
  LIMIT_SET: 'limit-set',
  SINGLE_DOWNLOAD: 'single-download',
  TRANSFER: 'transfer',
})

/** @typedef {{ spaceId?: string, shareId?: string, folder?: string, bytes?: number, activeMs?: number }} TipHintDetail */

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
