import test from 'brittle'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { freshPeer } from '../helpers/store.js'
import { makePeer, replicate, waitFor } from '../helpers/peer-bee.js'
import { getStore } from '../../src/shared/core/store.js'
import { markOwnMembership, markApproval, hasOwnApproval } from '../../src/shared/spaces/profile.js'
import { upsertMember } from '../../src/shared/spaces/space.js'
import { createSpace, recordApproval } from '../../src/shared/spaces/space-lifecycle.js'
import { openMemberView, closeMemberView, isMember, isLeft, isApprovedJoiner, dropTombstone, applyLocalApproval } from '../../src/shared/spaces/member-registry.js'
import { initLeaveProtocol, handleLeaveFrame, resetLeaveProtocol } from '../../src/shared/network/leave-protocol.js'
import { socketMsgHandlers, resetRegistries } from '../../src/shared/network/swarm-registries.js'
import { signNoiseBinding } from '../../src/shared/network/handshake-guard.js'
import { PEER_FRAME } from '../../src/shared/contract/peer-frames.js'
import { queryAudit } from '../../src/shared/audit/audit-query.js'

// G6: an approver that never receives the leave FRAME must still revoke its grow-only vouch when
// the leaver's durable `del member/<S>` replicates and the fold observes it — otherwise a later
// re-assert of member/<S> {active:true} is silently re-admitted off the surviving approval.

// REGRESSION (G6): before the fix, only handleLeaveFrame revoked/tombstoned — a fold-observed
// del dropped the leaver from the display set but left approved/<S>/<B> standing, so a stale
// re-assert was re-admitted with no fresh approval.
test('REGRESSION (G6): a fold-observed leave revokes our vouch and blocks silent re-admit', async (t) => {
  await freshPeer(t)
  const { spaceId } = await createSpace('G6-live')
  await markOwnMembership(spaceId)

  const B = await makePeer(t)
  await B.bee.put('member/' + spaceId, { active: true, ts: 1000 })
  await markApproval(spaceId, B.key)
  replicate(getStore(), B.store, t)

  await openMemberView(spaceId)
  t.teardown(() => closeMemberView(spaceId))
  t.ok(await waitFor(() => isMember(spaceId, B.key), 8000), 'precondition: B derived as a member')
  t.ok(await hasOwnApproval(spaceId, B.key), 'precondition: our vouch stands')

  await B.bee.del('member/' + spaceId) // B leaves; only the durable del replicates — no frame

  t.ok(await waitFor(() => !isMember(spaceId, B.key), 8000), 'B folded out')
  t.ok(await waitFor(() => isLeft(spaceId, B.key), 8000), 'observed leave tombstoned')
  t.ok(await waitFor(async () => !(await hasOwnApproval(spaceId, B.key)), 8000), 'our vouch revoked')
  const revokedRow = async () => (await queryAudit({})).entries.some((e) => e.kind === 'membership.approval_revoked' && e.target?.id === B.key)
  t.ok(await waitFor(revokedRow, 8000), 'the withdrawn vouch is audited')

  // A stale re-assert (same ts) must not re-admit: the tombstone suppresses it and the
  // vouch is gone.
  await B.bee.put('member/' + spaceId, { active: true, ts: 1000 })
  await new Promise((r) => setTimeout(r, 750))
  t.absent(isMember(spaceId, B.key), 'stale re-assert not re-admitted')

  // A genuine rejoin (strictly newer ts) still needs a FRESH approval — the old vouch stays
  // revoked, so B remains out until re-approved.
  await B.bee.put('member/' + spaceId, { active: true, ts: 2000 })
  await new Promise((r) => setTimeout(r, 750))
  t.absent(isMember(spaceId, B.key), 'rejoin without fresh approval stays out')
})

// REGRESSION (G6, restart edge): the del can land in our replica before the session's FIRST fold
// (approver restarted after the leave). entry.members starts empty, so without the durable-roster
// seed there is no member→inactive transition and the vouch survives forever.
test('REGRESSION (G6): a leave observed only after a restart still revokes (durable roster seed)', async (t) => {
  await freshPeer(t)
  const { spaceId } = await createSpace('G6-restart')
  await markOwnMembership(spaceId)

  const B = await makePeer(t)
  await B.bee.put('member/' + spaceId, { active: true, ts: 1000 })
  await markApproval(spaceId, B.key)
  // The durable roster a prior session's reconcile persisted — prior-membership evidence
  // that survives a restart.
  await upsertMember(spaceId, { publicKey: B.key })

  await B.bee.del('member/' + spaceId) // B left while "we" were down
  replicate(getStore(), B.store, t)

  await openMemberView(spaceId) // fresh session: first fold already reads B as inactive
  t.teardown(() => closeMemberView(spaceId))

  t.ok(await waitFor(async () => !(await hasOwnApproval(spaceId, B.key)), 8000), 'vouch revoked on first fold')
  t.ok(await waitFor(() => isLeft(spaceId, B.key), 8000), 'leaver tombstoned')
  t.absent(isMember(spaceId, B.key), 'leaver not a member')
})

// REGRESSION (review): reconcile drops a held member from the durable roster on a transient
// null read (fetched-but-unreadable counts as `considered`) WITHOUT revoking — so a roster-only
// seed misses a vouchee that then leaves before our restart. The prior-belief seed therefore
// also covers our own authored approvals: exactly the keys a missed revoke matters for.
test('REGRESSION (G6): a vouched leaver absent from the roster still revokes after restart (approvals seed)', async (t) => {
  await freshPeer(t)
  const { spaceId } = await createSpace('G6-seed')
  await markOwnMembership(spaceId)

  const B = await makePeer(t)
  await B.bee.put('member/' + spaceId, { active: true, ts: 1000 })
  await markApproval(spaceId, B.key)
  // NO upsertMember: the roster lost B in a prior session, but our vouch survived — the
  // approvals seed is the only prior-membership evidence left.
  await B.bee.del('member/' + spaceId)
  replicate(getStore(), B.store, t)

  await openMemberView(spaceId)
  t.teardown(() => closeMemberView(spaceId))

  t.ok(await waitFor(async () => !(await hasOwnApproval(spaceId, B.key)), 8000), 'vouch revoked via the approvals seed')
  t.ok(await waitFor(() => isLeft(spaceId, B.key), 8000), 'leaver tombstoned')
  t.absent(isMember(spaceId, B.key), 'leaver not a member')
})

// A member that left and comes back: the departure it recorded is still what our copy of its log
// reads until its fresh record replicates, and that record was already applied once.

const quiet = { debug() {}, info() {}, warn() {}, error() {} }

function wireLeaveProtocol(t) {
  initLeaveProtocol({ log: quiet, getRevokeServesHook: () => null, getSwarm: () => null, getIpc: () => ({ emit() {} }) })
  t.teardown(() => { resetLeaveProtocol(); resetRegistries() })
}

// The peer's leave frame over a fresh connection, bound the way a real one is. The frame intake has
// already resolved the space it names by reference; spaceId is what it hands on.
async function leaveByFrame(peer, spaceId, ts) {
  const noise = crypto.keyPair()
  const core = peer.bee.core
  const socket = {}
  socketMsgHandlers.set(socket, { send() {} })
  await handleLeaveFrame(socket, { publicKey: noise.publicKey }, {
    type: PEER_FRAME.LEAVE,
    profileKey: peer.key,
    ts,
    sig: signNoiseBinding(noise.publicKey, core.keyPair.secretKey),
    signerKey: b4a.toString(core.keyPair.publicKey, 'hex'),
    signerNs: b4a.toString(core.manifest.signers[0].namespace, 'hex'),
  }, spaceId)
}

// A space we created where we vouch for member B, B is live and the view holds it.
async function spaceWithMember(t, name) {
  const { spaceId } = await createSpace(name)
  await markOwnMembership(spaceId)
  const B = await makePeer(t)
  await B.bee.put('member/' + spaceId, { active: true, ts: 1000 })
  await recordApproval(spaceId, B.key)
  replicate(getStore(), B.store, t)
  await openMemberView(spaceId)
  t.teardown(() => closeMemberView(spaceId))
  if (!(await waitFor(() => isMember(spaceId, B.key), 8000))) throw new Error('precondition: B is not a member')
  return { spaceId, B }
}

// Resolves once a fold that started after this call has published: the marker's approval is
// written now and only a fold puts it in the approved set.
async function foldPublished(t, spaceId) {
  const marker = await makePeer(t)
  await markApproval(spaceId, marker.key)
  if (!(await waitFor(() => isApprovedJoiner(spaceId, marker.key), 8000))) throw new Error('no fold published the marker approval')
}

// What the knock handler and the approve handler do, without the grant.
async function knockAndApprove(spaceId, key) {
  await dropTombstone(spaceId, key)
  await recordApproval(spaceId, key)
  applyLocalApproval(spaceId, key)
}

const revokedRow = async (key) => (await queryAudit({})).entries.some((e) => e.kind === 'membership.approval_revoked' && e.target?.id === key)

test('REGRESSION (FIX-REJOIN-5: a fresh approval of a returning member was revoked by the leave it followed)', async (t) => {
  await freshPeer(t)
  wireLeaveProtocol(t)
  const { spaceId, B } = await spaceWithMember(t, 'rejoin-approval')

  await B.bee.put('member/' + spaceId, { active: false, ts: 2000 })
  await leaveByFrame(B, spaceId, 2000)
  t.ok(isLeft(spaceId, B.key), 'precondition: the leave is applied')
  t.absent(await hasOwnApproval(spaceId, B.key), 'precondition: our vouch is revoked')

  await knockAndApprove(spaceId, B.key)
  await foldPublished(t, spaceId)   // B's log still reads the departure
  await foldPublished(t, spaceId)

  await B.bee.put('member/' + spaceId, { active: true, ts: 3000 })
  t.ok(await waitFor(() => isMember(spaceId, B.key), 8000), 'B is a member again once its fresh record arrives')
  t.ok(await hasOwnApproval(spaceId, B.key), 'the fresh approval still stands')
  t.absent(isLeft(spaceId, B.key), 'no new tombstone')
  t.absent(await revokedRow(B.key), 'no withdrawn vouch is audited')
})

test('REGRESSION (FIX-REJOIN-5): a newer departure of a member that came back still revokes', async (t) => {
  await freshPeer(t)
  wireLeaveProtocol(t)
  const { spaceId, B } = await spaceWithMember(t, 'rejoin-leaves-again')

  await B.bee.put('member/' + spaceId, { active: false, ts: 2000 })
  await leaveByFrame(B, spaceId, 2000)
  await knockAndApprove(spaceId, B.key)
  await foldPublished(t, spaceId)
  await B.bee.put('member/' + spaceId, { active: true, ts: 3000 })
  t.ok(await waitFor(() => isMember(spaceId, B.key), 8000), 'precondition: B rejoined')

  await B.bee.put('member/' + spaceId, { active: false, ts: 4000 })   // no frame reaches us
  t.ok(await waitFor(async () => !(await hasOwnApproval(spaceId, B.key)), 8000), 'the second departure revokes our vouch')
  t.ok(await waitFor(() => isLeft(spaceId, B.key), 8000), 'and tombstones the leaver')
  t.absent(isMember(spaceId, B.key), 'B is out')
})

test('REGRESSION (FIX-REJOIN-5): an applied leave is not applied again after a restart', async (t) => {
  await freshPeer(t)
  wireLeaveProtocol(t)
  const { spaceId, B } = await spaceWithMember(t, 'rejoin-restart')

  await B.bee.put('member/' + spaceId, { active: false, ts: 2000 })
  await leaveByFrame(B, spaceId, 2000)
  await knockAndApprove(spaceId, B.key)

  // What a restart keeps is what the next view is seeded from: the roster, our approvals and the
  // durable leave records.
  await closeMemberView(spaceId)
  await openMemberView(spaceId)
  await foldPublished(t, spaceId)
  await foldPublished(t, spaceId)

  await B.bee.put('member/' + spaceId, { active: true, ts: 3000 })
  t.ok(await waitFor(() => isMember(spaceId, B.key), 8000), 'B is a member again once its fresh record arrives')
  t.ok(await hasOwnApproval(spaceId, B.key), 'the approval given before the restart still stands')
  t.absent(isLeft(spaceId, B.key), 'no new tombstone')
})

test('a departure that carries no stamp is acted on whenever it is read', async (t) => {
  await freshPeer(t)
  wireLeaveProtocol(t)
  const { spaceId, B } = await spaceWithMember(t, 'rejoin-stampless')

  await B.bee.del('member/' + spaceId)   // a peer that records its departure by deleting the key
  await leaveByFrame(B, spaceId, 2000)
  await knockAndApprove(spaceId, B.key)

  t.ok(await waitFor(async () => !(await hasOwnApproval(spaceId, B.key)), 8000), 'our vouch is revoked: the record cannot be told from a new leave')
  t.ok(await waitFor(() => isLeft(spaceId, B.key), 8000), 'and the leaver tombstoned')
})

test('REGRESSION (FIX-REJOIN-5): a member that vouched for nobody does not apply the stale leave either', async (t) => {
  await freshPeer(t)
  wireLeaveProtocol(t)
  const { spaceId } = await createSpace('rejoin-third-member')
  await markOwnMembership(spaceId)
  const M = await makePeer(t)   // the member whose vouch admits B
  const B = await makePeer(t)
  await M.bee.put('member/' + spaceId, { active: true, ts: 1000 })
  await B.bee.put('member/' + spaceId, { active: true, ts: 1000 })
  await M.bee.put('approved/' + spaceId + '/' + B.key, { ts: 1000 })
  await recordApproval(spaceId, M.key)
  await upsertMember(spaceId, { publicKey: B.key }, { verified: true })
  replicate(getStore(), M.store, t)
  replicate(getStore(), B.store, t)
  await openMemberView(spaceId)
  t.teardown(() => closeMemberView(spaceId))
  t.ok(await waitFor(() => isMember(spaceId, B.key), 8000), 'precondition: B is a member through M')

  await B.bee.put('member/' + spaceId, { active: false, ts: 2000 })
  await M.bee.del('approved/' + spaceId + '/' + B.key)
  await leaveByFrame(B, spaceId, 2000)
  t.ok(await waitFor(() => !isApprovedJoiner(spaceId, B.key), 8000), 'precondition: M\'s revoke is folded')

  await dropTombstone(spaceId, B.key)
  await M.bee.put('approved/' + spaceId + '/' + B.key, { ts: 2500 })
  t.ok(await waitFor(() => isApprovedJoiner(spaceId, B.key), 8000), 'M\'s fresh approval is folded while B\'s log still reads the departure')
  await foldPublished(t, spaceId)

  await B.bee.put('member/' + spaceId, { active: true, ts: 3000 })
  t.ok(await waitFor(() => isMember(spaceId, B.key), 8000), 'B is a member again')
  t.absent(await revokedRow(B.key), 'no withdrawn vouch is audited for a leave already applied')
})
