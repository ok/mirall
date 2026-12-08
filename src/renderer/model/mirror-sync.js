// What a mirror still has to fetch, derived from the rows the view already holds — no new IPC.
//
// Deliberately counts what is NOT here yet rather than what is moving: a mirror fetches one file at
// a time (`activeOverlayFetches` holds one entry per mount), so counting 'downloading' rows would
// report "1 file" for a 5,000-file folder and flicker to zero between every file. And 'preparing'
// is not our work at all — it means the OWNER has not hashed that entry yet.
//
// The percentage is dropped when the listing is truncated: past the cap the rows are a capped
// sample, so bytes-on-device over bytes-total would be computed from a subset and read low.

import { isOnDeviceStatus } from '../../shared/contract/statuses.js'

/** @import { ShareFileRow } from '../types/types.js' */

/** @typedef {{ active: boolean, files: number, onDevice: number, bytesRemaining: number, pct: number | null, indeterminate: boolean }} MirrorSyncSummary */

/**
 * @param {ShareFileRow[]} files
 * @param {{ truncated?: boolean, enabled?: boolean, bytesOf?: (file: ShareFileRow) => number }} [opts]
 * @returns {MirrorSyncSummary}
 */
export function deriveMirrorSync(files, opts = {}) {
  const truncated = !!opts.truncated
  const enabled = opts.enabled !== false
  // How many bytes of a not-yet-complete file are already here. The live decoration when there is
  // one, the durable partial otherwise. Injected because the decoration no longer rides the row —
  // see rowView.js — and this module must not learn what a decoration is.
  const bytesOf = opts.bytesOf ?? (/** @param {ShareFileRow} file */ (file) => file.pendingBytes ?? 0)
  let pending = 0
  let bytesRemaining = 0
  let onDeviceBytes = 0
  let totalBytes = 0
  for (const file of files) {
    const size = Number.isFinite(file.size) ? file.size : 0
    totalBytes += size
    if (isOnDeviceStatus(file.status)) {
      onDeviceBytes += size
      continue
    }
    pending += 1
    const done = bytesOf(file)
    bytesRemaining += Math.max(0, size - done)
    onDeviceBytes += Math.min(size, done)
  }
  const onDevice = files.length - pending
  if (!enabled || pending === 0) {
    return { active: false, files: 0, onDevice, bytesRemaining: 0, pct: null, indeterminate: false }
  }
  const canMeasure = !truncated && totalBytes > 0
  return {
    active: true,
    files: pending,
    onDevice,
    bytesRemaining,
    pct: canMeasure ? Math.min(100, Math.round((onDeviceBytes / totalBytes) * 100)) : null,
    indeterminate: !canMeasure,
  }
}

/**
 * The same summary from the share's numbers, for a listing that holds only the rows in view.
 * `onDevice` and `onDeviceBytes` count whole files this device holds; `fetchingBytes` is what has
 * arrived of the files still on their way. An incomplete read cannot be measured against.
 * @param {{ total: number, totalBytes: number, onDevice: number, onDeviceBytes: number, complete: boolean } | null} numbers
 * @param {{ enabled?: boolean, fetchingBytes?: number }} [opts]
 * @returns {MirrorSyncSummary}
 */
export function mirrorSyncOf(numbers, { enabled = true, fetchingBytes = 0 } = {}) {
  const onDevice = numbers ? Math.min(numbers.onDevice, numbers.total) : 0
  const pending = numbers ? numbers.total - onDevice : 0
  if (!numbers || !enabled || pending === 0) {
    return { active: false, files: 0, onDevice, bytesRemaining: 0, pct: null, indeterminate: false }
  }
  const have = Math.min(numbers.totalBytes, numbers.onDeviceBytes + Math.max(0, fetchingBytes))
  const canMeasure = numbers.complete && numbers.totalBytes > 0
  return {
    active: true,
    files: pending,
    onDevice,
    bytesRemaining: numbers.totalBytes - have,
    pct: canMeasure ? Math.min(100, Math.round((have / numbers.totalBytes) * 100)) : null,
    indeterminate: !canMeasure,
  }
}
