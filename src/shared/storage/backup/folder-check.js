// What a folder offered for a new backup is: whether it shares a disk with Mirall's own data, the
// loss a backup is meant to survive, and whether it holds files a backup may not start beside.
// Advice for the client that asks; the set-up itself refuses a folder with other files.
import fs from 'bare-fs'
import path from 'bare-path'
import { fitsNewBackup } from '../../contract/backup-folder.js'

/** @param {string} target */
function statOrNull(target) {
  try { return fs.statSync(target) } catch { return null }
}

/**
 * Null unless the path names an existing folder.
 * @param {string} folder
 * @param {string} dataDir
 * @returns {Promise<{ folder: string, sameDisk: boolean, otherFiles: boolean } | null>}
 */
export async function checkBackupFolder(folder, dataDir) {
  if (!path.isAbsolute(folder)) return null
  const stat = statOrNull(folder)
  if (!stat?.isDirectory()) return null
  const sameDisk = statOrNull(dataDir)?.dev === stat.dev
  const names = await fs.promises.readdir(folder).catch(() => null)
  return { folder, sameDisk, otherFiles: names !== null && !fitsNewBackup(names) }
}
