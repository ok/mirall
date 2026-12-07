// What is left on this device of a space an owner removed us from: its name and who removed us,
// kept so the app can say so once. The space itself is gone, record and all, so nothing here is
// ever joined, folded or synced. LOCAL-only; dropped when the person has seen it, or joins again.
import { prefixRange } from '../core/bee-keys.js'
import { spacesMeta } from './space.js'

const PREFIX = 'removednotice/'

/** @typedef {{ name: string, icon: string | null, at: number, removedBy: { publicKey: string, displayName: string | null, avatar: string | null } | null }} RemovedNotice */

/** @param {string} spaceId @param {RemovedNotice} notice */
export async function putRemovedNotice(spaceId, notice) {
  await spacesMeta().put(PREFIX + spaceId, notice)
}

/** @param {string} spaceId */
export async function dropRemovedNotice(spaceId) {
  await spacesMeta().del(PREFIX + spaceId)
}

/** @returns {Promise<(RemovedNotice & { spaceId: string })[]>} */
export async function listRemovedNotices() {
  const out = []
  for await (const entry of spacesMeta().createReadStream(prefixRange(PREFIX))) {
    out.push({ spaceId: entry.key.slice(PREFIX.length), ...entry.value })
  }
  return out
}
