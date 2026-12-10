// The feature tips' vocabulary: which tips exist and what a client can answer one with. The order of
// TIP_ORDER is the order tips are offered in.
export const TIP = Object.freeze({
  FAVORITES: 'favorites',
  PALETTE: 'palette',
  MIRROR: 'mirror',
  CHECK_FILE: 'check-file',
  LIMITS: 'limits',
})

export const TIP_ORDER = Object.freeze(/** @type {const} */ ([TIP.FAVORITES, TIP.PALETTE, TIP.MIRROR, TIP.CHECK_FILE, TIP.LIMITS]))
/** @typedef {(typeof TIP_ORDER)[number]} TipId */

export const TIP_ACTION = Object.freeze({ SHOWN: 'shown', DISMISS: 'dismiss' })
