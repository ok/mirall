// Where a packaged build keeps the `mirall` command. Not beside the app's own executable: that one
// is named Mirall, and on a disk that ignores case the two would be one file.
import path from 'path'

export const COMMAND_NAME = 'mirall'

/** @param {string} platform @returns {string} */
export const commandFileName = (platform) => (platform === 'win32' ? `${COMMAND_NAME}.exe` : COMMAND_NAME)

/**
 * @param {{ resourcesPath: string, platform: string }} input
 * @returns {string}
 */
export function bundledCommandLine({ resourcesPath, platform }) {
  const join = platform === 'win32' ? path.win32.join : path.posix.join
  if (platform === 'darwin') return join(resourcesPath, '..', 'Helpers', COMMAND_NAME)
  return join(resourcesPath, 'cli', commandFileName(platform))
}
