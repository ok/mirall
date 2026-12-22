// How many more files a shared folder may still publish, and how many are waiting because it has
// none left. A folder is refused past the file limit when it is added; one that grows past it
// afterwards keeps what it shares and holds the new files back until it is under the limit again.
// Each pass sets the room from both sides of its diff, and the watcher draws on it between passes,
// so a file that appears at the limit is not published ahead of the next pass. Kept in memory: the
// pass at start sets it again before anything is published.
import { getMaxFilesPerShare } from '../core/runtime-config.js'

const rooms = new Map() // ownedKey -> { room, waiting, missing }
let onChange = () => {}

export function setRoomListener(fn) {
  onChange = fn || (() => {})
}

// The room a pass starts from: the limit less the files the share holds and keeps.
export function roomFor(kept) {
  const limit = getMaxFilesPerShare()
  return Number.isFinite(limit) ? Math.max(0, limit - kept) : Infinity
}

// What a pass found: the room left after it admitted what fits, how many files did not, and how many
// it kept shared that are not back since a restore.
export function setRoom(spaceId, shareId, key, { room, waiting, missing = 0 }) {
  const before = rooms.get(key)
  rooms.set(key, { room, waiting, missing })
  const missingChanged = (before?.missing ?? 0) !== missing
  if (missingChanged || (before?.waiting ?? 0) !== waiting) onChange(spaceId, shareId, { missingChanged })
}

// One file new to the share, met between passes. False when the share is full: the file is left
// for the next pass, which counts it as waiting.
export function takeRoom(key) {
  const at = rooms.get(key)
  if (!at) return true
  if (at.room <= 0) return false
  at.room -= 1
  return true
}

export function forgetRoom(key) {
  rooms.delete(key)
}

// The part of a folder's index status that says files are waiting or missing. `fileLimit` is null when the
// limit is switched off, and JSON would turn an infinite one into null anyway.
export function roomStatus(key) {
  const limit = getMaxFilesPerShare()
  return { waiting: rooms.get(key)?.waiting ?? 0, missing: rooms.get(key)?.missing ?? 0, fileLimit: Number.isFinite(limit) ? limit : null }
}

/** @internal a subsystem that closes forgets every folder's room */
export function resetRooms() {
  rooms.clear()
}
