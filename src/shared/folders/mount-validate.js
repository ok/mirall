// Mount-target validation: refuses dangerous mount paths — system folders (machine-wide and
// per-user), the app's own storage, personal roots (~, Desktop, …), cloud-sync folders, Windows
// reserved names, overlaps with existing mounts, and any overlap with a folder downloads land
// in — then probes writability. The sync variant applies the same rules over what it is handed
// (see validateMountPathSync); both also return non-blocking advisories to surface to the user.
import fs from 'bare-fs'
import path from 'bare-path'
import os from 'bare-os'
import { AppError } from '../core/errors.js'
import { CODES } from '../contract/errors.js'
import { getStoragePath } from '../core/store.js'
import { hostFoldsCase, listCurrentDownloadFolders, normalizeFolderPath } from '../core/paths.js'
import { listAllMounts } from './mount-store.js'
import { listPending } from '../transfer/pending-transfers.js'
import { createLogger } from '../core/logger.js'
import {
  systemRootViolation, personalRootViolation, userSystemRootViolation, appleCloudRootViolation, isWindowsReservedName, pathsOverlap,
  cloudSyncRootViolation, mountOverlapViolation, pathContains,
} from './path-keys.js'

const log = createLogger('mount-validate')

function rejectIfOverlapsAnyMount(normalized, role, mounts, ctx) {
  const fold = hostFoldsCase()
  const hit = mountOverlapViolation(normalized, role, mounts, { sep: path.sep, fold, shareId: ctx.shareId ?? null })
  if (hit) throw new AppError(CODES.MOUNT_OVERLAPS, hit)
}

// Shared by both validators so their rules can't drift apart: reject Windows
// reserved device names, illegal path characters, and trailing space/dot in any
// segment.
export function checkWindowsSegments(normalized, platform) {
  if (platform !== 'win32') return
  for (const seg of normalized.split(path.sep)) {
    if (!seg) continue
    if (isWindowsReservedName(seg)) {
      throw new AppError(CODES.MOUNT_FORBIDDEN_WIN_RESERVED, seg)
    }
    if (/[<>:"|?*\x00-\x1f]/.test(seg.slice(2))) {
      throw new AppError(CODES.MOUNT_FORBIDDEN_WIN_RESERVED, seg)
    }
    if (seg.endsWith(' ') || seg.endsWith('.')) {
      throw new AppError(CODES.MOUNT_FORBIDDEN_WIN_RESERVED, seg)
    }
  }
}

// Every rule about the path itself, shared by both validators. The macOS cloud roots are checked
// before the per-user system roots so a folder in ~/Library/CloudStorage is refused as cloud sync,
// not as a system folder; the provider names run after them and never relabel a system folder.
function checkPathRules(normalized, platform) {
  const fold = hostFoldsCase()
  const sysRoot = systemRootViolation(normalized, platform, path.sep, fold)
  if (sysRoot) throw new AppError(CODES.MOUNT_FORBIDDEN_SYSTEM, sysRoot)

  const appData = getStoragePath()
  if (appData && pathContains(appData, normalized, path.sep, fold)) {
    throw new AppError(CODES.MOUNT_FORBIDDEN_APP_DATA, appData)
  }

  const rawHome = os.homedir()
  const home = rawHome ? normalizeFolderPath(rawHome) : ''
  const personalRoot = personalRootViolation(normalized, home, path.sep, fold)
  if (personalRoot) throw new AppError(CODES.MOUNT_FORBIDDEN_PERSONAL_ROOT, personalRoot)

  const appleCloudRoot = platform === 'darwin' && appleCloudRootViolation(normalized, home, path.sep, fold)
  if (appleCloudRoot) throw new AppError(CODES.MOUNT_FORBIDDEN_CLOUD_SYNC, appleCloudRoot)

  const roots = { platform, home, sep: path.sep, getEnv: os.getEnv, fold }
  const userRoot = userSystemRootViolation(normalized, roots)
  if (userRoot) throw new AppError(CODES.MOUNT_FORBIDDEN_SYSTEM, userRoot)

  const cloudRoot = cloudSyncRootViolation(normalized, roots)
  if (cloudRoot) throw new AppError(CODES.MOUNT_FORBIDDEN_CLOUD_SYNC, cloudRoot)

  checkWindowsSegments(normalized, platform)
}

function writeProbe(dir) {
  const probe = path.join(dir, '.mirall-write-probe-' + Date.now())
  try {
    fs.mkdirSync(dir, { recursive: true })
    const fd = fs.openSync(probe, 'w')
    fs.writeSync(fd, 'probe')
    try { fs.fsyncSync(fd) } catch {}
    fs.closeSync(fd)
    fs.renameSync(probe, probe + '.r')
    fs.unlinkSync(probe + '.r')
    return true
  } catch (err) {
    // Both names: the failure may have landed after the rename, and a stranded probe file
    // in a folder we then REFUSE is litter the user can neither explain nor find.
    for (const leftover of [probe, probe + '.r']) {
      try { fs.unlinkSync(leftover) } catch {}
    }
    log.debug('write probe failed for', dir, '-', err.message)
    return false
  }
}

// A mount and a download folder must never overlap, in either direction and for either role:
// downloads landing inside an OWNED folder are picked up by its watcher and published to
// peers, and a mirrored tree intermixed with downloads (either nesting) leaves the user
// unable to tell their own downloads from peer content. Every folder a download lands in counts:
// each space's, the one new spaces start in, and the folder each pending download keeps — a row
// resumes where it started after its space has moved on, and into that folder again should it be
// recreated. A folder that only holds finished copies may be shared. The mirror image of this rule
// lives in validateDownloadFolderAgainstMounts — both orders of the same two operations have to
// be refused, or the hazard is simply reachable by doing them the other way round.
function rejectIfOverlapsAnyDownloadFolder(normalized, role, folders) {
  if (role !== 'foreign-folder' && role !== 'owned-folder') return
  const fold = hostFoldsCase()
  for (const dl of folders) {
    if (pathContains(dl, normalized, path.sep, fold)) {
      throw new AppError(CODES.MOUNT_INSIDE_DOWNLOADS, dl)
    }
    if (pathContains(normalized, dl, path.sep, fold)) {
      throw new AppError(CODES.MOUNT_CONTAINS_DOWNLOADS, dl)
    }
  }
}

async function downloadLandingFolders() {
  const folders = new Set(listCurrentDownloadFolders())
  for (const row of await listPending()) {
    if (typeof row.destDir === 'string' && row.destDir) folders.add(row.destDir)
  }
  return [...folders]
}

// The download-folder side of the same invariant. Two spaces sharing one download folder is
// the default state and stays allowed. Every rejection runs BEFORE the write probe: probing
// first would create (and, on a failure between the rename and the unlink, strand) a file
// inside the very shared folder the next line refuses — and a watcher on an owned share would
// publish that probe to every peer.
export async function validateDownloadFolderAgainstMounts(folder) {
  const normalized = normalizeFolderPath(checkDownloadFolderShape(folder))
  const fold = hostFoldsCase()
  for (const mount of await listAllMounts()) {
    if (pathsOverlap(normalized, mount.mountPath, path.sep, fold)) {
      throw new AppError(CODES.DOWNLOAD_FOLDER_OVERLAPS_MOUNT, mount.mountPath)
    }
  }
  if (!writeProbe(normalized)) {
    throw new AppError(CODES.DOWNLOAD_FOLDER_INVALID, 'Folder is not writable')
  }
  return normalized
}

// The folder on its own, with no mount check: what a restored backup's download folder has to
// pass to be kept on this device.
export function probeDownloadFolder(folder) {
  const normalized = normalizeFolderPath(checkDownloadFolderShape(folder))
  if (!writeProbe(normalized)) throw new AppError(CODES.DOWNLOAD_FOLDER_INVALID, 'Folder is not writable')
  return normalized
}

// Everything about the path itself, with no side effect on disk — so the callers that also
// have rejections to run can order the probe last.
function checkDownloadFolderShape(folder) {
  if (typeof folder !== 'string' || folder.length === 0) {
    throw new AppError(CODES.DOWNLOAD_FOLDER_INVALID, 'Path is empty')
  }
  if (!path.isAbsolute(folder)) {
    throw new AppError(CODES.DOWNLOAD_FOLDER_INVALID, 'Path must be absolute')
  }
  let stat
  try {
    stat = fs.statSync(folder)
  } catch {
    throw new AppError(CODES.DOWNLOAD_FOLDER_INVALID, 'Folder does not exist')
  }
  if (!stat.isDirectory()) {
    throw new AppError(CODES.DOWNLOAD_FOLDER_INVALID, 'Path is not a directory')
  }
  return folder
}

// Non-blocking warnings shown to the user. These are surfaced as informational
// text — they never gate the flow. Genuinely unsafe locations (cloud-sync folders,
// the downloads dir) are hard-rejected in the validate* functions instead.
function collectAdvisories(absPath) {
  const advisories = []
  const platform = os.platform()

  if (platform === 'darwin') {
    const home = os.homedir()
    const tccPaths = [
      path.join(home, 'Desktop'),
      path.join(home, 'Documents'),
    ]
    for (const p of tccPaths) {
      if (absPath === p || absPath.startsWith(p + path.sep)) {
        advisories.push({
          code: 'TCC_GATED',
          message: 'macOS will prompt for permission the first time Mirall reads this folder.',
        })
        break
      }
    }
  }

  if (platform === 'win32' && /^[a-z]:\\/i.test(absPath)) {
    const drive = absPath.slice(0, 2).toUpperCase()
    if (drive !== 'C:') {
      advisories.push({
        code: 'REMOVABLE_OR_NETWORK',
        message: 'This drive may be removable or a network share. Watch events may be delayed or missed when disconnected.',
      })
    }
  }

  return advisories
}

export function validateMountPath(absPath, role, ctx = {}) {
  if (typeof absPath !== 'string' || absPath.length === 0) {
    throw new AppError(CODES.MOUNT_PATH_MISSING, 'No path provided')
  }
  const normalized = normalizeFolderPath(absPath)
  checkPathRules(normalized, os.platform())

  return validateOverlapAndWrite(normalized, role, ctx)
}

// The write probe makes a folder that is missing, which a mirror may ask for. A folder to share made
// that way would read as emptied, and everything it shared would be withdrawn from every member.
function requireSourceFolder(normalized, role) {
  if (role !== 'owned-folder') return
  let there = false
  try { there = fs.statSync(normalized).isDirectory() } catch {}
  if (!there) throw new AppError(CODES.MOUNT_PATH_MISSING, 'No folder at this path')
}

async function validateOverlapAndWrite(normalized, role, ctx) {
  rejectIfOverlapsAnyMount(normalized, role, await listAllMounts(), ctx)

  rejectIfOverlapsAnyDownloadFolder(normalized, role, await downloadLandingFolders())

  requireSourceFolder(normalized, role)
  if (!writeProbe(normalized)) {
    throw new AppError(CODES.MOUNT_NOT_WRITABLE, normalized)
  }

  return { mountPath: normalized, advisories: collectAdvisories(normalized) }
}

// The same rules with the reads injected or skipped: it is handed the mounts, and it reads no
// pending row, so it guards the folders downloads go to next but not the ones pending rows keep.
/** @internal */
export function validateMountPathSync(absPath, role, existingMounts, ctx = {}) {
  if (typeof absPath !== 'string' || absPath.length === 0) {
    throw new AppError(CODES.MOUNT_PATH_MISSING, 'No path provided')
  }
  const normalized = normalizeFolderPath(absPath)
  checkPathRules(normalized, os.platform())

  rejectIfOverlapsAnyMount(normalized, role, existingMounts, ctx)

  rejectIfOverlapsAnyDownloadFolder(normalized, role, listCurrentDownloadFolders())

  requireSourceFolder(normalized, role)
  if (!writeProbe(normalized)) {
    throw new AppError(CODES.MOUNT_NOT_WRITABLE, normalized)
  }

  return { mountPath: normalized, advisories: collectAdvisories(normalized) }
}
