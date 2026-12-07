// Hears a member add or remove a shared folder. A member's share/<space>/* records sit in its
// profile, and adding one does not move the member set, so nothing else says the share list changed:
// this watches that one range of each member's profile and reports the space.
//
// It knows nothing of how a space decides who its members are. Whoever does names the members to
// watch, and keeps their profiles arriving; this holds a session of its own on each, so it never
// depends on how long the membership code keeps one open.
import b4a from 'b4a'
import { openProfileBee } from '../spaces/profile.js'
import { SHARE_PREFIX } from './shares.js'
import { prefixRange } from '../core/bee-keys.js'

/**
 * @param {{ onChange: (spaceId: string, memberKey: string) => void }} opts
 */
export function createShareDiscovery({ onChange }) {
  /** @type {Map<string, Map<string, { bee: ReturnType<typeof openProfileBee>, watcher: { close: () => unknown } | null }>>} */
  const spaces = new Map()

  // Only that space's share range: an avatar, a name or a membership record is written to the same
  // profile and must not refresh the share list.
  function watch(spaceId, key, entry) {
    entry.bee.ready().then(async () => {
      if (spaces.get(spaceId)?.get(key) !== entry) return
      const watcher = entry.bee.watch(prefixRange(SHARE_PREFIX + spaceId + '/'))
      entry.watcher = watcher
      try {
        for await (const _ of watcher) { try { onChange(spaceId, key) } catch {} }
      } catch {}
    }).catch(() => {})
  }

  function follow(spaceId, key) {
    let members = spaces.get(spaceId)
    if (!members) spaces.set(spaceId, members = new Map())
    if (members.has(key)) return
    const entry = { bee: openProfileBee(b4a.from(key, 'hex')), watcher: null }
    members.set(key, entry)
    watch(spaceId, key, entry)
  }

  // Awaited at shutdown: each entry holds a session the store must not close underneath.
  async function closeSpace(spaceId) {
    const members = spaces.get(spaceId)
    if (!members) return
    spaces.delete(spaceId)
    await Promise.all([...members.values()].map(async ({ bee, watcher }) => {
      try { await watcher?.close() } catch {}
      try { await bee.close() } catch {}
    }))
  }

  async function close() {
    await Promise.all([...spaces.keys()].map(closeSpace))
  }

  return { follow, closeSpace, close }
}
