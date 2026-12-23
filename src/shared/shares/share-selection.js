// What a selection rule covers in a member's share, worked out against the catalog in one pass that
// keeps no rows: the window ticks folders whose files it never loaded. A file its owner is still
// preparing has no row a batch could act on, so no rule covers it.
import { throwIfAborted } from '../core/cancellation.js'
import { ruleCovers, needleOf, needleKeeps } from '../contract/selection-rule.js'
import { compareListingOrder } from '../contract/listing-order.js'
import { readShareCatalog, heldBy, listingDeps } from './share-listing.js'

/** @import { SelectionRule } from '../contract/selection-rule.js' */
/** @import { CancellationSignal } from '../core/cancellation.js' */
/** @import { ShareSelectionSummary } from '../contract/responses.js' */

/**
 * `hidden` counts the covered files the filter in force does not show. `onDevice` goes by this
 * device's download records, and `download` is what a batch would still ask for: covered, not held
 * and not already under way. `cut` says the read ended before the list did, so `relPaths` misses
 * files the rule covers. `preparing` counts the files it reaches that their owner is still preparing.
 * @param {string} spaceId
 * @param {import('./share-listing.js').StoredShare} share
 * @param {typeof import('../transfer/overlay/index.js').overlayBackend} backend
 * @param {{ rule: SelectionRule, filter?: string, signal?: CancellationSignal | null }} selection
 * @param {typeof listingDeps} [deps]
 * @returns {Promise<ShareSelectionSummary & { relPaths: string[], cut: boolean, preparing: number }>}
 */
export async function resolveSelection(spaceId, share, backend, { rule, filter = '', signal = null }, deps = listingDeps) {
  throwIfAborted(signal)
  const needle = needleOf(filter)
  const holds = await heldBy(spaceId, share, { isOwn: false, mirrored: false, deps })
  const underWay = new Set(deps.activeShareDownloads(share))
  const out = { count: 0, bytes: 0, hidden: 0, onDevice: 0, download: 0, downloadBytes: 0, preparing: 0, relPaths: /** @type {string[]} */ ([]) }
  const read = await readShareCatalog({
    spaceId, share, isOwn: false, backend, limit: 0, signal,
    onEach(entry) {
      if (!ruleCovers(rule, entry.relPath, compareListingOrder)) return
      if (!entry.contentHash) {
        out.preparing += 1
        return
      }
      const size = Number.isFinite(entry.size) ? /** @type {number} */ (entry.size) : 0
      out.count += 1
      out.bytes += size
      out.relPaths.push(entry.relPath)
      if (!needleKeeps(needle, entry.relPath)) out.hidden += 1
      if (holds(entry)) out.onDevice += 1
      else if (!underWay.has(entry.relPath)) {
        out.download += 1
        out.downloadBytes += size
      }
    },
  })
  return { ...out, complete: read.complete !== false, cut: read.cut === true }
}
