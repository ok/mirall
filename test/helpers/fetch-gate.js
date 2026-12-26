import { getRuntimeConfig } from '../../src/shared/core/runtime-config.js'
import { acquireFetchSlot, drainFetchSlots, fetchSlotStats } from '../../src/shared/transfer/overlay/fetch-gate.js'

// Takes every fetch slot of both lanes, so the next fetch of any size parks. Resolves the release.
// It takes lanes one slot at a time until an acquire parks, so it holds whatever their widths are.
export async function fillFetchGate() {
  if (!(getRuntimeConfig().downloadConcurrency > 0)) throw new Error('fillFetchGate needs a gate with a limit')
  const releases = []
  const parked = []
  for (const size of [1, undefined]) {
    for (;;) {
      const before = fetchSlotStats().queued
      const slot = acquireFetchSlot({ size, owner: 'fill' })
      if (fetchSlotStats().queued > before) { parked.push(slot); break }
      releases.push(await slot)
    }
  }
  drainFetchSlots('fill')
  await Promise.all(parked)
  return () => { for (const release of releases) release() }
}
