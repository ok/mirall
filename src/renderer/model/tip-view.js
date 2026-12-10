// What each feature tip says and the one action that leads to its feature. The worker decides which
// tip is due; this only words it. A tip the table does not know reads as no tip, so a worker newer
// than this window never produces an empty card.
import { TIP } from '../../shared/contract/tips.js'
/** @import { TipStatus } from '../../shared/contract/responses.js' */

export const TIP_ACTIONS = /** @type {const} */ ({
  FAVORITE: 'favorite',
  PALETTE: 'palette',
  OPEN_SPACE: 'open-space',
  ACTIVITY_LOG: 'activity-log',
  NETWORK_SETTINGS: 'network-settings',
})

/** @typedef {(typeof TIP_ACTIONS)[keyof typeof TIP_ACTIONS]} TipActionKind */
/** @typedef {{ titleKey: string, bodyKey: string, actionKey: string, action: TipActionKind }} TipWording */

/** @type {Record<string, TipWording>} */
const WORDING = {
  [TIP.FAVORITES]: { titleKey: 'tips.favoritesTitle', bodyKey: 'tips.favoritesBody', actionKey: 'space.addFavorite', action: TIP_ACTIONS.FAVORITE },
  [TIP.PALETTE]: { titleKey: 'tips.paletteTitle', bodyKey: 'tips.paletteBody', actionKey: 'shortcuts.openPalette', action: TIP_ACTIONS.PALETTE },
  [TIP.MIRROR]: { titleKey: 'tips.mirrorTitle', bodyKey: 'tips.mirrorBody', actionKey: 'tips.openSpace', action: TIP_ACTIONS.OPEN_SPACE },
  [TIP.CHECK_FILE]: { titleKey: 'tips.checkFileTitle', bodyKey: 'tips.checkFileBody', actionKey: 'shortcuts.openActivityLog', action: TIP_ACTIONS.ACTIVITY_LOG },
  [TIP.LIMITS]: { titleKey: 'tips.limitsTitle', bodyKey: 'tips.limitsBody', actionKey: 'shortcuts.openNetworkSettings', action: TIP_ACTIONS.NETWORK_SETTINGS },
}

/**
 * @typedef {TipWording & { id: NonNullable<TipStatus['tip']>, spaceId: string | null, params: { space: string, folder: string } }} TipView
 */

/**
 * The tip to render, or null: none is due, tips are switched off, or the preference has not loaded.
 * @param {TipStatus | undefined} status
 * @param {boolean | undefined} showTips
 * @returns {TipView | null}
 */
export function tipView(status, showTips) {
  if (showTips !== true || !status?.tip) return null
  const wording = WORDING[status.tip]
  if (!wording) return null
  const { spaceId = null, spaceName = '', folder = '' } = status.context
  // A tip about a space is nothing without the space to act on.
  const needsSpace = wording.action === TIP_ACTIONS.FAVORITE || wording.action === TIP_ACTIONS.OPEN_SPACE
  if (needsSpace && !spaceId) return null
  return { ...wording, id: status.tip, spaceId, params: { space: spaceName, folder } }
}
