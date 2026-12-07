import test from 'brittle'
import { freshPeer } from '../helpers/store.js'
import { makePeer, replicate, waitFor } from '../helpers/peer-bee.js'
import { getStore } from '../../src/shared/core/store.js'
import { createShareDiscovery } from '../../src/shared/shares/share-discovery.js'
import { scaled } from '../helpers/bare-timing.js'

// Quiet for a full window is what "did not report" means; there is no negative event to await.
const settle = () => new Promise((r) => setTimeout(r, scaled(500)))

// A member whose profile is kept arriving by a live download, which is what the membership code
// does for every member it follows. The discovery only watches.
async function followedMember(t) {
  await freshPeer(t)
  const B = await makePeer(t)
  replicate(getStore(), B.store, t)
  const core = getStore().get(B.bee.core.key)
  await core.ready()
  const download = core.download({ start: 0, end: -1 })
  t.teardown(async () => { download.destroy(); await core.close() })
  return B
}

test('a member\'s share record in this space is reported, with the space and the member', async (t) => {
  const S = 'space-shares'
  const B = await followedMember(t)
  const seen = []
  const discovery = createShareDiscovery({ onChange: (spaceId, key) => seen.push([spaceId, key]) })
  t.teardown(() => discovery.close())
  discovery.follow(S, B.key)
  discovery.follow(S, B.key)

  await B.bee.put('share/' + S + '/photos', { name: 'Photos' })
  t.ok(await waitFor(() => seen.length > 0), 'the added share is reported')
  t.ok(seen.every(([spaceId, key]) => spaceId === S && key === B.key))
})

test('nothing else a member writes to its profile is reported', async (t) => {
  const S = 'space-quiet-shares'
  const B = await followedMember(t)
  let seen = 0
  const discovery = createShareDiscovery({ onChange: () => { seen += 1 } })
  t.teardown(() => discovery.close())
  discovery.follow(S, B.key)
  await B.bee.put('share/' + S + '/first', { name: 'First' })
  t.ok(await waitFor(() => seen > 0), 'the watch is live before the quiet writes')
  await settle()

  const before = seen
  await B.bee.put('avatar', 'not-a-share-record')
  await B.bee.put('member/' + S, { active: true, ts: 2 })
  await B.bee.put('share/space-elsewhere/docs', { name: 'Docs' })
  await settle()
  t.is(seen, before, 'an avatar, a membership record and another space\'s share stay quiet')
})

test('a closed space is no longer watched and can be followed again', async (t) => {
  const S = 'space-closed-shares'
  const B = await followedMember(t)
  let seen = 0
  const discovery = createShareDiscovery({ onChange: () => { seen += 1 } })
  t.teardown(() => discovery.close())
  discovery.follow(S, B.key)
  await B.bee.put('share/' + S + '/first', { name: 'First' })
  t.ok(await waitFor(() => seen > 0))
  await settle()

  await discovery.closeSpace(S)
  const before = seen
  await B.bee.put('share/' + S + '/second', { name: 'Second' })
  await settle()
  t.is(seen, before, 'a closed space reports nothing')

  discovery.follow(S, B.key)
  await B.bee.put('share/' + S + '/third', { name: 'Third' })
  t.ok(await waitFor(() => seen > before), 'following again watches again')
})
