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

// The volume a shared file is on: that of its target when it is a link.
/** @param {string} file @returns {string | null} */
export function volumeRootOfFile(file) {
  return volumeRootOf(path.dirname(resolveLinks(file)))
}

/** @typedef {{ dir: string, witnesses: string[] }} InnerVolume a volume mounted at `dir` inside a shared folder, by '/'-separated path */

// How many of a volume's files are remembered. One of them still there while the volume reads as not
// mounted says the disks were laid out anew around the same files, as on a restored computer; other
// files say nothing, since anything can be written to an empty mount point.
export const WITNESSES_KEPT = 20

const below = (root, relPath) => path.join(root, ...relPath.split('/'))

/** @param {string} mountPath @param {readonly string[]} witnesses */
export function anyWitness(mountPath, witnesses) {
  return witnesses.some((relPath) => deviceOf(below(mountPath, relPath)) !== null)
}

// The folders inside a shared one whose recorded volume is not mounted. A mount point someone deleted
// is not among them: an unmounted volume leaves its folder behind.
/** @param {{ mountPath: string, innerVolumes?: InnerVolume[] }} mount */
export function innerVolumesAway({ mountPath, innerVolumes = [] }) {
  return innerVolumes.filter(({ dir, witnesses }) => {
    const root = below(mountPath, dir)
    return deviceOf(root) !== null && volumeUnmounted(root) && !anyWitness(mountPath, witnesses)
  })
}

/** @param {readonly InnerVolume[]} volumes @param {string} relPath */
export function insideVolume(volumes, relPath) {
  return volumes.some(({ dir }) => relPath.startsWith(dir + '/'))
}

// Collects, over one walk of a shared folder, which volumes its files are on. The walk has each
// file's device from its own stat, so only a file on another device than the folder costs anything,
// and that once per folder.
/** @param {string} mountPath */
export function createVolumeTally(mountPath) {
  const own = deviceOf(mountPath)
  /** @type {string[]} */
  const witnesses = []
  /** @type {Map<string, string[]>} */
  const inner = new Map()
  /** @type {Map<string, string | null>} */
  const volumeDirs = new Map()

  const parentOf = (rel) => rel.slice(0, Math.max(0, rel.lastIndexOf('/')))
  const volumeDirOf = (dir) => {
    const device = deviceOf(below(mountPath, dir))
    for (let at = dir; at; at = parentOf(at)) {
      if (deviceOf(below(mountPath, parentOf(at))) !== device) return at
    }
    return null
  }
  return {
    /** @param {string} relPath @param {number} device */
    saw(relPath, device) {
      if (device === own) {
        if (witnesses.length < WITNESSES_KEPT) witnesses.push(relPath)
        return
      }
      const folder = parentOf(relPath)
      if (!volumeDirs.has(folder)) volumeDirs.set(folder, volumeDirOf(folder))
      const dir = volumeDirs.get(folder)
      if (!dir) return
      const seen = inner.get(dir) ?? []
      if (seen.length < WITNESSES_KEPT) seen.push(relPath)
      inner.set(dir, seen)
    },
    /** @returns {{ witnesses: string[], innerVolumes: InnerVolume[] }} */
    result: () => ({ witnesses, innerVolumes: [...inner].map(([dir, seen]) => ({ dir, witnesses: seen })) }),
  }
}
