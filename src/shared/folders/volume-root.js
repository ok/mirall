// Which mounted volume a shared path lives on, and whether that volume is still mounted. A volume
// with a fixed mount point (an fstab entry, a network share) leaves that folder behind, empty, when
// it is not mounted, so a path below it reads as deleted. The mount point recorded while the volume
// was there tells the two apart: once unmounted, it is on the same device as the folder above it.
// Device numbers are only compared with each other, never kept: they change across a restart.
import fs from 'bare-fs'
import path from 'bare-path'

/** @param {string} dir @returns {number | null} */
function deviceOf(dir) {
  try { return fs.statSync(dir).dev } catch { return null }
}

/** @param {string} dir */
function resolveLinks(dir) {
  try { return fs.realpathSync(dir) } catch { return dir }
}

// The nearest folder at or above `dir` whose parent is on another device, or null for a path on the
// system volume. Links are followed first: the mount point is above the target, not above the link.
/**
 * @param {string} dir
 * @param {{ deviceOf?: (dir: string) => number | null, resolve?: (dir: string) => string }} [disk]
 * @returns {string | null}
 */
export function volumeRootOf(dir, { deviceOf: device = deviceOf, resolve = resolveLinks } = {}) {
  let at = resolve(dir)
  const own = device(at)
  if (own === null) return null
  for (;;) {
    const parent = path.dirname(at)
    if (parent === at) return null
    const above = device(parent)
    if (above === null) return null
    if (above !== own) return at
    at = parent
  }
}

/**
 * @param {string | null | undefined} root what volumeRootOf answered while the source was there
 * @param {(dir: string) => number | null} [device]
 */
export function volumeUnmounted(root, device = deviceOf) {
  if (!root) return false
  const own = device(root)
  return own === null || own === device(path.dirname(root))
}
