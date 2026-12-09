// The one rule behind the folder-share file limit. The add-folder preview and the worker's mount
// gate both read it from here so they cannot drift.
import { getMaxFilesPerShare } from '../core/runtime-config.js'

export function exceedsShareFileLimit(fileCount) {
  const limit = getMaxFilesPerShare()
  return Number.isFinite(limit) && fileCount > limit
}

export function shareFileLimitMessage(fileCount) {
  return `This folder has ${fileCount} files. Shared folders are limited to ${getMaxFilesPerShare()} files.`
}

// Whether a listing read actually withheld rows — the fact the worker reports so the renderer never
// has to infer it. Two ways to be sure rows are missing, and the cap must have been hit for either:
//   - a COMPLETE read counted more than it returned (a folder over the limit), or
//   - the read was INCOMPLETE, so its own `total` is partial and cannot prove otherwise — assume
//     rows are missing rather than let the truncation go silent, which is how it hid before.
// A folder sitting exactly ON the cap is fully listed and is NOT truncated.
export function listingTruncated({ rowCount, total, cap, complete }) {
  if (!Number.isFinite(cap) || rowCount < cap) return false
  return total > rowCount || !complete
}
