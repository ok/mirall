// The name the back end's program carries in a packaged build. Bare publishes it as `bare`, which is
// what Activity Monitor and `ps` would show, so nobody could tell it was Mirall's. The build renames
// the packaged file (forge.config.js) and everything that starts it looks here for the name.
// Windows keeps `bare.exe`: its manifest, firewall rule and execution alias name that file, and the
// login service already runs under the alias's name. Built from strings, with no path module, so
// main, the build scripts and the tests can all load it.

export const PUBLISHED_NAME = 'bare'

const PACKAGED_NAMES = { darwin: 'Mirall Back End', linux: 'mirall-backend' }

/** @param {string} platform @returns {string | null} The packaged name, or null where the file keeps its published one. */
export const packagedBackEndName = (platform) => PACKAGED_NAMES[platform] ?? null

/**
 * The file names the program may have on this platform, the packaged one first. A source checkout
 * keeps the published name.
 * @param {string} platform @returns {string[]}
 */
export function backEndProgramNames(platform) {
  if (platform === 'win32') return [`${PUBLISHED_NAME}.exe`]
  const packaged = packagedBackEndName(platform)
  return packaged ? [packaged, PUBLISHED_NAME] : [PUBLISHED_NAME]
}
