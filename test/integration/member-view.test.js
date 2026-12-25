import test from 'brittle'
import b4a from 'b4a'
import fs from 'bare-fs'
import Corestore from 'corestore'
import Hyperbee from 'hyperbee'
import { freshPeer, freshDurableWithIdentity } from '../helpers/store.js'
import { getStore } from '../../src/shared/core/store.js'
import {
  getLocalPublicKeyHex, markOwnMembership, markApproval, clearOwnMembership, readMembershipRecord,
} from '../../src/shared/spaces/profile.js'
import { ROSTER_READS_AT_ONCE, createMemberView, foldHoldsMember } from '../../src/shared/spaces/member-view.js'
import { tmpDir } from '../helpers/bare-tmp.js'
import { until } from '../helpers/bare-poll.js'

const sorted = (it) => [...it].sort()

const waitFor = (pred, ms = 5000) => until(pred, ms, { interval: 20 })

// A standalone "peer": its own Corestore + a plain (unencrypted, like real profile bees)
// membership bee, replicated into the local store so openProfileBee(personKey) can read it —
// the in-process stand-in for a remote member whose bee has replicated to us.
async function makePeer(t) {
  const dir = tmpDir('mv-peer')
  const store = new Corestore(dir)
  await store.ready()
  const core = store.get({ name: 'profile' })
  await core.ready()
  const bee = new Hyperbee(core, { keyEncoding: 'utf-8', valueEncoding: 'json' })
  await bee.put('caps/membership-manifest', true)
  const key = b4a.toString(core.key, 'hex')
  t.teardown(async () => {
    try { await store.close() } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  })
  return { store, bee, key }
}

function replicate(a, b, t) {
  const s1 = a.replicate(true)
  const s2 = b.replicate(false)
  s1.on('error', () => {})
  s2.on('error', () => {})
  s1.pipe(s2).pipe(s1)
  t.teardown(() => { try { s1.destroy() } catch {}; try { s2.destroy() } catch {} })
}

// The durable tier only: boot() publishes the manifest cap this test asserts is absent.
test('readMembershipRecord returns { active, approvals }, cap-gated', async (t) => {
  await freshDurableWithIdentity(t)
  const me = getLocalPublicKeyHex()
  const S = 'space-read'

  t.is(await readMembershipRecord(me, S), null, 'no manifest cap → null (unknown)')

  await markOwnMembership(S)
  const [j1, j2] = ['1'.repeat(64), '2'.repeat(64)]
  await markApproval(S, j1)
  await markApproval(S, j2)

  const rec = await readMembershipRecord(me, S)
  t.is(rec.active, true, 'own membership active')
  t.alike(sorted(rec.approvals), [j1, j2], 'both authored approvals')
})

test('a left member reads active:false (leave tombstone)', async (t) => {
  await freshPeer(t)
  const me = getLocalPublicKeyHex()
  const S = 'space-leave'

  await markOwnMembership(S)
  t.is((await readMembershipRecord(me, S)).active, true)
  await clearOwnMembership(S)
  t.is((await readMembershipRecord(me, S)).active, false, 'after leave, active:false (not null)')
})

test('createMemberView derives a replicated co-member and re-derives transitively', async (t) => {
  await freshPeer(t)              // local peer = the creator
  const creator = getLocalPublicKeyHex()
  const S = 'space-view'
  await markOwnMembership(S)

  const B = await makePeer(t)                 // a co-member, its own store
  await B.bee.put('member/' + S, { active: true, ts: 1 })
  await markApproval(S, B.key)                // creator approves B
  replicate(getStore(), B.store, t)           // B's bee replicates to us

  let latest = null
  const mv = createMemberView({ spaceId: S, creatorKey: creator, selfKey: creator, onMembers: ({ members }) => { latest = new Set(members) } })
  t.teardown(() => mv.close())

  t.ok(await waitFor(() => latest?.has(B.key)), 'derived the replicated co-member B')
  t.alike(sorted(latest), sorted([creator, B.key]), 'creator + B')

  // B approves a third member D (its own store, replicated). A change to B's WATCHED bee
  // re-derives and pulls D in transitively — driven purely by replication, no gossip.
  const D = await makePeer(t)
  await D.bee.put('member/' + S, { active: true, ts: 1 })
  replicate(getStore(), D.store, t)
  await B.bee.put('approved/' + S + '/' + D.key, { ts: 2 })

  t.ok(await waitFor(() => latest?.has(D.key)), 'D discovered after B approved it')
  t.alike(sorted(latest), sorted([creator, B.key, D.key]), 'creator + B + D')
})

test('createMemberView drops a co-member when their record flips to inactive', async (t) => {
  await freshPeer(t)
  const creator = getLocalPublicKeyHex()
  const S = 'space-drop'
  await markOwnMembership(S)

  const B = await makePeer(t)
  await B.bee.put('member/' + S, { active: true, ts: 1 })
  await markApproval(S, B.key)
  replicate(getStore(), B.store, t)

  let latest = null
  const mv = createMemberView({ spaceId: S, creatorKey: creator, selfKey: creator, onMembers: ({ members }) => { latest = new Set(members) } })
  t.teardown(() => mv.close())

  t.ok(await waitFor(() => latest?.has(B.key)), 'B present')

  await B.bee.del('member/' + S)              // B leaves; the tombstone replicates
  t.ok(await waitFor(() => latest && !latest.has(B.key)), 'B dropped after leaving')
  t.ok(latest.has(creator), 'creator still a member')
})

// Only a bounded peer read opens a profile with a timeout, so its open sessions are the reads running.
function countReads(t) {
  const store = getStore()
  const get = store.get
  const seen = { running: 0, most: 0 }
  store.get = function (opts) {
    const core = get.call(this, opts)
    if (!opts?.timeout) return core
    seen.most = Math.max(seen.most, ++seen.running)
    core.once('close', () => { seen.running-- })
    return core
  }
  t.teardown(() => { store.get = get })
  return seen
}

test('REGRESSION (FIX-ROSTER-READS: serial walk): a view reads its roster together, a grant check one by one', async (t) => {
  await freshPeer(t)
  const creator = getLocalPublicKeyHex()
  const S = 'space-together'
  await markOwnMembership(S)
  const roster = Array.from({ length: ROSTER_READS_AT_ONCE + 4 }, (_, i) => (i + 16).toString(16).repeat(32))
  for (const key of roster) await markApproval(S, key)

  const reads = countReads(t)
  t.absent(await foldHoldsMember({ spaceId: S, creatorKey: creator, key: roster[0] }))
  t.is(reads.most, 1, 'a walk over records a peer nobody admitted may serve holds one read at a time')

  reads.most = 0
  let unread = null
  const mv = createMemberView({ spaceId: S, creatorKey: creator, selfKey: creator, onMembers: (view) => { unread = view.unread } })
  t.teardown(() => mv.close())
  t.ok(await waitFor(() => unread !== null))
  t.is(reads.most, ROSTER_READS_AT_ONCE)
  t.is(unread.size, roster.length, 'and every one of them was read')
  t.is(reads.running, 0, 'with no read left open')
})
