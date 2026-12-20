// Where a packaged build keeps the `mirall` command. Not beside the app's own executable: that one
// is named Mirall, and on a disk that ignores case the two would be one file. Built from strings,
// with no path module, so main, the build scripts and the back end's runtime can all load it.

export const COMMAND_NAME = 'mirall'

/** @param {string} platform @returns {string} */
export const commandFileName = (platform) => (platform === 'win32' ? `${COMMAND_NAME}.exe` : COMMAND_NAME)

/**
 * @param {{ resourcesPath: string, platform: string }} input
 * @returns {string}
 */
export function bundledCommandLine({ resourcesPath, platform }) {
  const sep = platform === 'win32' ? '\\' : '/'
  if (platform === 'darwin') return [resourcesPath.slice(0, resourcesPath.lastIndexOf('/')), 'Helpers', COMMAND_NAME].join('/')
  return [resourcesPath, 'cli', commandFileName(platform)].join(sep)
}
