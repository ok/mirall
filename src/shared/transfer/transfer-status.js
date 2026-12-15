// Pure status derivation for a consumer-side file row — loose, folder-share and mirrored alike —
// given the on-device verdict, the durable pending row and whether a transfer is in flight for it.
// The overlay download engine takes pauseReasonFor.
import { COPY_VERDICT } from './verified-copy.js'
import { FILE_STATUS } from '../contract/statuses.js'

/** @internal */
export function pausedStatusFor({ pendingRow, isActive, ownerOnline }) {
  if (!pendingRow || isActive) return null
  return {
    status: ownerOnline ? 'paused-interrupted' : 'paused-offline',
    pendingBytes: pendingRow.bytesTransferred || 0,
  }
}

// The reason carried on a transfer-paused event, following the same presence predicate as
// pausedStatusFor: a reachable owner means the pause is an interruption (content evicted,
// re-indexing, holder churn), not an offline owner.
export function pauseReasonFor(ownerOnline) {
  return ownerOnline ? 'interrupted' : 'offline'
}

// A null-contentHash entry is advertised before hashing finished → 'preparing', but only while
// the owner can finish it: once offline the placeholder is frozen (no completing/tombstoning
// append can arrive), so it degrades to 'unavailable' like any other file from an offline owner,
// and to 'source-missing' while the owner cannot read its source.
/** @internal */
export function unhashedStatusFor(ownerOnline, sourceMissing = false) {
  return ownerOnline && !sourceMissing ? FILE_STATUS.PREPARING : restingStatusFor(ownerOnline, sourceMissing, false)
}

// Consumer-side row status as an ORDER of rules. A copy on this device outranks everything, whatever
// a stale pending row or an in-flight fetch says (a just-completed row can hold both for a moment).
// `onDeviceStatus` is the caller's spelling of "here" — a download is 'downloaded', a mirror is
// 'synced' — and MODIFIED is the one verdict that overrides it.
//
// Below that, the unhashed check sits ahead of the pending-row ones because the republish park
// deliberately keeps a (zeroed) pending row through the owner's re-hash — read paused-first, that
// wait would surface as a "Paused" row offering Resume against a hash that no longer exists.
//
// It yields to a row that still holds PARTIAL BYTES and an owner who has gone offline: that wait
// cannot resolve until they return, and 'unavailable' would strip the partial's Discard and leave
// the bytes on disk unmanageable. While the owner is reachable the wait wins either way — the
// materialized-hash append restarts the download, and the stale partial goes with it.
//
// `isWaiting` is a transfer the engine holds parked behind its concurrency limit: active, so every
// paused and error rule yields to it, but not moving, so it reads Waiting rather than Downloading.
// `detached` is this file's copy kept on a drive that is not connected: below every transfer rule,
// since a download started elsewhere is what the user is doing about it (restingStatusFor).
// `sourceMissing` is the owner saying it cannot read this file's source right now. Every transfer
// rule reads it as the owner being offline, since nothing can be fetched until it is back; only the
// resting status names the reason apart.
export function consumerRowStatusFor({ copyVerdict = null, onDeviceStatus = FILE_STATUS.DOWNLOADED, hashed, isActive, isWaiting = false, pendingRow, ownerOnline, sourceMissing = false, detached = false }) {
  if (copyVerdict === COPY_VERDICT.MODIFIED) return { status: FILE_STATUS.MODIFIED, verified: false }
  if (copyVerdict) return { status: onDeviceStatus, verified: copyVerdict === COPY_VERDICT.VERIFIED }
  if (isActive) return { status: isWaiting ? FILE_STATUS.WAITING : FILE_STATUS.DOWNLOADING, pendingBytes: pendingRow?.bytesTransferred || 0 }
  const reachable = ownerOnline && !sourceMissing
  const partial = pendingRow?.bytesTransferred > 0
  if (!hashed && (reachable || !partial)) return { status: unhashedStatusFor(ownerOnline, sourceMissing) }
  if (pendingRow?.errorCode) return { status: FILE_STATUS.ERROR, errorCode: pendingRow.errorCode }
  const paused = pausedStatusFor({ pendingRow, isActive, ownerOnline: reachable })
  if (paused) return { status: paused.status, pendingBytes: paused.pendingBytes }
  return { status: restingStatusFor(ownerOnline, sourceMissing, detached) }
}

// A file nothing is moving: Available from an owner who is online, and Drive not connected above
// that while this device's copy sits on a drive that is away. Both offer a fresh download, which
// an offline owner cannot serve, so every file of theirs reads Not available; one whose source the
// owner cannot read says so.
function restingStatusFor(ownerOnline, sourceMissing, detached) {
  if (!ownerOnline) return FILE_STATUS.UNAVAILABLE
  if (sourceMissing) return FILE_STATUS.SOURCE_MISSING
  return detached ? FILE_STATUS.DETACHED : FILE_STATUS.REMOTE
}
