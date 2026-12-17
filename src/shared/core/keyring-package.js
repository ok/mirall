// The system-store library ships one package per system and processor, each holding a single Node-API
// module. The worker imports the one for the system it runs on, and the packager checks that the one
// for the system it builds for is in the bundle, by the same name.
const LIBC = { linux: '-gnu', win32: '-msvc' }

/** @param {string} platform @param {string} arch @returns {string} */
export function keyringPackage(platform, arch) {
  return `@napi-rs/keyring-${platform}-${arch}${LIBC[/** @type {keyof typeof LIBC} */ (platform)] ?? ''}`
}
