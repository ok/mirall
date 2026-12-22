// A restored profile or catalog is read-only until co-members confirm nothing newer exists
// (restore-hold-rules.js), and every own bee is while another installation runs this identity
// (twin-stop.js). A request that would write one is refused before it changes anything, with a code
// the app explains, rather than failing half-way inside the write.
import { AppError } from './errors.js'
import { CODES } from '../contract/errors.js'
import { profileHeld, isHeld } from './restore-hold.js'
import { twinStopped, assertNotTwinStopped } from './twin-stop.js'
import { getSpace } from '../spaces/space.js'
import { catalogNameForSpace } from '../shares/own-catalog.js'

// Whether a background writer of the profile waits: for a restore to be confirmed, or for a twin.
export function profileWritesPaused() {
  return profileHeld() || twinStopped()
}

export function assertProfileWritable() {
  assertNotTwinStopped()
  if (profileHeld()) throw new AppError(CODES.RESTORE_HELD, 'restore: your profile is being confirmed with your spaces')
}

/** @param {string} spaceId */
async function catalogHeld(spaceId) {
  const space = await getSpace(spaceId)
  return !!space && isHeld(catalogNameForSpace(spaceId, space))
}

// Whether a background writer of a space's catalog waits, on the same grounds.
/** @param {string} spaceId */
export async function catalogWritesPaused(spaceId) {
  return twinStopped() || await catalogHeld(spaceId)
}

/** @param {string} spaceId */
export async function assertCatalogWritable(spaceId) {
  assertNotTwinStopped()
  if (await catalogHeld(spaceId)) {
    throw new AppError(CODES.RESTORE_HELD, 'restore: this space is being confirmed with its members')
  }
}
