import test from 'brittle'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { freshPeer } from '../helpers/store.js'
import { until } from '../helpers/bare-poll.js'
import { makePeer, replicate, waitFor } from '../helpers/peer-bee.js'
import { getStore, ownParticipationId } from '../../src/shared/core/store.js'
import {
  getLocalPublicKeyHex, getProfileBee, markOwnMembership, clearOwnMembership, markApproval, markRequest,
  readMembershipRecord,
} from '../../src/shared/spaces/profile.js'
import { getSpace, deleteSpaceRecord } from '../../src/shared/spaces/space.js'
import { createSpace, joinSpace, recordApproval } from '../../src/shared/spaces/space-lifecycle.js'
import { joiningOf } from '../../src/shared/spaces/participation.js'
import { adoptVouchees, isApprovedJoiner, openMemberView } from '../../src/shared/spaces/member-registry.js'
import { sendSingleHandshake } from '../../src/shared/network/identity-frames.js'
import { spaceTopics } from '../../src/shared/network/swarm-registries.js'
import { noteSpaceProven } from '../../src/shared/network/topic-refs.js'
import { createAdmissionGates } from '../../src/shared/network/admission-gates.js'
import { createMembership } from '../../src/worker/ipc/membership.js'
import { PEER_FRAME } from '../../src/shared/contract/peer-frames.js'

const PEER = 'b'.repeat(64)
const J1 = '1'.repeat(64)
const J2 = '2'.repeat(64)
const quiet = { debug() {}, info() {}, warn() {}, error() {} }

const row = async (key) => (await getProfileBee().get(key))?.value ?? null

// The creator of a space, serving the membership frames, with its member view open.
async function approver(t, name) {
  const peer = await freshPeer(t)
  const space = await createSpace(name)
  const spaceId = space.spaceId
  await markOwnMembership(spaceId, { refresh: true, joining: joiningOf(spaceId, space) })
  const membership = createMembership(peer.fake.ipc, { log: quiet, dropSpaceDownloadRoot: () => {} })
  membership.serve()
  await openMemberView(spaceId)
  const knock = (joining) => membership.handleMembershipControl({
    type: PEER_FRAME.MEMBERSHIP_REQUEST, profileKey: PEER, displayName: 'Ben', ...(joining === undefined ? {} : { joining }),
  }, { spaceId })
  return { peer, spaceId, knock }
}

test('a join request names the joining, and a rejoin names another', async (t) => {
  await freshPeer(t)
  const topic = b4a.toString(crypto.randomBytes(32), 'hex')
  const frames = []
  const socket = { publicKey: crypto.randomBytes(32), remotePublicKey: crypto.randomBytes(32) }
  const handler = { send: (str) => frames.push(JSON.parse(str)) }
  const request = async () => {
    const space = await joinSpace(topic, 'Joined')
    spaceTopics.set(space.spaceId, topic)
    noteSpaceProven(socket, space.spaceId)
    await sendSingleHandshake(socket, handler, space.spaceId)
    return space
  }
  t.teardown(() => spaceTopics.clear())

  const first = await request()
  t.is(frames[0].type, PEER_FRAME.MEMBERSHIP_REQUEST)
  t.is(frames[0].joining, ownParticipationId(first.spaceId, first.driveSuffix), 'the request names this joining')
  t.is(frames[0].joining, joiningOf(first.spaceId, await getSpace(first.spaceId)), 'which the member record is written with')

  await deleteSpaceRecord(first.spaceId)
  await request()
  t.is(frames[1].type, PEER_FRAME.MEMBERSHIP_REQUEST)
  t.not(frames[1].joining, frames[0].joining, 'a rejoin is another joining')
})

test('the member record names its joining, and the departure keeps it', async (t) => {
  await freshPeer(t)
  const me = getLocalPublicKeyHex()
  const S = 'space-joining-own'

  await markOwnMembership(S, { refresh: true, joining: J1 })
  t.is((await readMembershipRecord(me, S)).joining, J1)

  await markOwnMembership(S, { joining: J2 })
  t.is((await row('member/' + S)).joining, J1, 'a boot over a standing record leaves it as it is')

  await clearOwnMembership(S)
  t.alike({ active: (await row('member/' + S)).active, joining: (await row('member/' + S)).joining }, { active: false, joining: J1 })

  await markOwnMembership(S, { refresh: true, joining: J2 })
  t.is((await readMembershipRecord(me, S)).joining, J2, 'a rejoin writes the new one')
})

test('a record written without a joining carries none', async (t) => {
  await freshPeer(t)
  const S = 'space-joining-none'
  await markOwnMembership(S, { refresh: true })
  await markApproval(S, PEER)
  await markRequest(S, 'c'.repeat(64))
  await clearOwnMembership(S)
  for (const key of ['member/' + S, 'approved/' + S + '/' + PEER, 'request/' + S + '/' + 'c'.repeat(64)]) {
    t.absent('joining' in (await row(key)), key)
  }
})

test('the receipt of a request holds its joining and follows a new one', async (t) => {
  const { spaceId, knock } = await approver(t, 'Receipts')
  const receipt = () => row('request/' + spaceId + '/' + PEER)

  await knock(J1)
  t.is((await receipt()).joining, J1)
  const ts = (await receipt()).ts

  await knock(J1)
  t.is((await receipt()).ts, ts, 'the same request again writes nothing')

  await knock(J2)
  t.is((await receipt()).joining, J2, 'a request for another joining replaces the receipt')

  await knock('Z'.repeat(64))
  t.absent('joining' in (await receipt()), 'a joining that is not a participation id is not kept')
})

test('an approval names the joining of the request it answers', async (t) => {
  const { peer, spaceId, knock } = await approver(t, 'Approvals')
  await knock(J1)
  await knock(J2)
  await peer.fake.call('space:approve-member', { spaceId, publicKey: PEER })

  t.is((await row('approved/' + spaceId + '/' + PEER)).joining, J2, 'the one last heard')
  t.is((await readMembershipRecord(getLocalPublicKeyHex(), spaceId)).approvalJoinings.get(PEER), J2, 'and the fold reads it')
})

test('an approval made from the receipt alone names its joining; with no request it names none', async (t) => {
  await freshPeer(t)
  const { spaceId } = await createSpace('Stored')
  const other = 'c'.repeat(64)

  await markRequest(spaceId, PEER, { displayName: 'Ben', joining: J1 })
  await recordApproval(spaceId, PEER)
  t.is((await row('approved/' + spaceId + '/' + PEER)).joining, J1)

  await recordApproval(spaceId, other)
  t.absent('joining' in (await row('approved/' + spaceId + '/' + other)))
})

// An approval follows the person to a new joining until a removal exists to say otherwise: the
// knock is answered with the key, so the fold has to admit the same peer.
test('a re-grant moves a vouch that names another joining', async (t) => {
  const { spaceId, knock } = await approver(t, 'Regrant')
  const approval = () => row('approved/' + spaceId + '/' + PEER)
  await markApproval(spaceId, PEER, J1)
  t.ok(await until(() => isApprovedJoiner(spaceId, PEER), 5000), 'the fold holds the vouch')

  await knock(J1)
  t.is((await approval()).joining, J1, 'a knock for the vouched joining writes nothing')
  const ts = (await approval()).ts

  await knock()
  t.is((await approval()).ts, ts, 'nor does a knock that names none')

  await knock(J2)
  t.is((await approval()).joining, J2, 'a knock for another joining moves the vouch')
})

test('a re-grant leaves a vouch that names no joining alone', async (t) => {
  const { spaceId, knock } = await approver(t, 'Wildcard')
  await markApproval(spaceId, PEER)
  t.ok(await until(() => isApprovedJoiner(spaceId, PEER), 5000), 'the fold holds the vouch')
  const before = await row('approved/' + spaceId + '/' + PEER)

  await knock(J2)
  t.alike(await row('approved/' + spaceId + '/' + PEER), before)
})

test('admitting a member that announces another joining moves the vouch', async (t) => {
  const { spaceId } = await approver(t, 'Gate')
  const approval = () => row('approved/' + spaceId + '/' + PEER)
  const gates = createAdmissionGates({ connectedPeers: new Map(), log: quiet, getIpc: () => null })
  const handshake = (driveKey) => ({ profileKey: PEER, displayName: 'Ben', driveKey })
  await markApproval(spaceId, PEER, J1)
  t.ok(await until(() => isApprovedJoiner(spaceId, PEER), 5000), 'the fold holds the vouch')
  const ts = (await approval()).ts

  t.ok(await gates.admitMember(spaceId, await getSpace(spaceId), handshake(J1)), 'admitted')
  t.is((await approval()).ts, ts, 'the vouched joining writes nothing')

  t.ok(await gates.admitMember(spaceId, await getSpace(spaceId), handshake(J2)), 'admitted on the same vouch')
  t.is((await approval()).joining, J2, 'which now names the joining announced')
})

test('a vouch adopted from a leaver keeps the joining it named', async (t) => {
  await freshPeer(t)
  const creator = getLocalPublicKeyHex()
  const S = 'space-joining-adopt'
  const named = 'd'.repeat(64)
  const plain = 'e'.repeat(64)
  await markOwnMembership(S)
  const B = await makePeer(t)
  await B.bee.put('member/' + S, { active: true, ts: 1 })
  await B.bee.put('approved/' + S + '/' + named, { ts: 1, joining: J1 })
  await B.bee.put('approved/' + S + '/' + plain, { ts: 1 })
  await markApproval(S, B.key)
  replicate(getStore(), B.store, t)

  t.ok(await waitFor(async () => (await readMembershipRecord(B.key, S))?.approvals.includes(plain)), 'the leaver\'s record replicated')
  t.ok(await adoptVouchees(S, B.key, new Set([creator, B.key])))

  t.is((await row('approved/' + S + '/' + named)).joining, J1)
  t.absent('joining' in (await row('approved/' + S + '/' + plain)))
})
