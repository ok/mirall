import test from 'brittle'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { freshPeer } from '../helpers/store.js'
import { bootSwarms } from '../helpers/swarms.js'
import { scaled } from '../helpers/bare-timing.js'
import { createSpace } from '../../src/shared/spaces/space-lifecycle.js'
import { joinSpaceTopic } from '../../src/shared/network/space-topics.js'
import { spaceDiscoveries, spaceTopics } from '../../src/shared/network/swarm-registries.js'
import {
  joinPendingCancelTopic, joinPendingLeaveTopic, leavePendingCancelTopic, leavePendingLeaveTopic,
} from '../../src/shared/network/leave-protocol.js'

const TIMEOUT = { timeout: scaled(60_000) }

async function bootedSpace(t) {
  await freshPeer(t)
  await bootSwarms(t)
  const { spaceId, topic } = await createSpace('Aurora')
  return { spaceId, topic }
}

// The Hyperswarm behind a joined topic.
const swarmOf = (spaceId) => spaceDiscoveries.get(spaceId).swarm

// Holds every network leave open until release(), as a slow unannounce does.
function holdLeaves(swarm) {
  let release
  const held = new Promise((resolve) => { release = resolve })
  const leave = swarm.leave.bind(swarm)
  swarm.leave = async (topic) => { await leave(topic); await held }
  return release
}

function assertJoined(t, swarm, { spaceId, topic }) {
  t.is(spaceTopics.get(spaceId), topic, 'the space still counts as joined')
  t.ok(spaceDiscoveries.has(spaceId), 'and is looked up again on a reconnect')
  const discovery = swarm.status(b4a.from(topic, 'hex'))
  t.ok(discovery && !discovery.destroyed, 'and the network still announces it')
}

test('REGRESSION (FIX-821: a rejoin during the old leave\'s clean-up was wiped by it)', TIMEOUT, async (t) => {
  const space = await bootedSpace(t)
  joinPendingLeaveTopic(space.spaceId, space.topic)
  const swarm = swarmOf(space.spaceId)
  const release = holdLeaves(swarm)

  const cleanup = leavePendingLeaveTopic(space.spaceId)
  await joinSpaceTopic(space.spaceId)
  release()
  await cleanup

  assertJoined(t, swarm, space)
})

test('REGRESSION (FIX-821): a clean-up that starts after the rejoin leaves it alone', TIMEOUT, async (t) => {
  const space = await bootedSpace(t)
  joinPendingLeaveTopic(space.spaceId, space.topic)
  const swarm = swarmOf(space.spaceId)

  await joinSpaceTopic(space.spaceId)
  await leavePendingLeaveTopic(space.spaceId)

  assertJoined(t, swarm, space)
})

test('REGRESSION (FIX-821): a withdrawn request\'s clean-up leaves a newer request alone', TIMEOUT, async (t) => {
  const space = await bootedSpace(t)
  joinPendingCancelTopic(space.spaceId, space.topic)
  const swarm = swarmOf(space.spaceId)

  await joinSpaceTopic(space.spaceId)
  await leavePendingCancelTopic(space.spaceId)

  assertJoined(t, swarm, space)
})

test('a replay topic nobody rejoined is left', TIMEOUT, async (t) => {
  await freshPeer(t)
  await bootSwarms(t)
  const topic = b4a.toString(crypto.randomBytes(32), 'hex')
  const spaceId = topic.slice(0, 16)
  joinPendingLeaveTopic(spaceId, topic)
  const swarm = swarmOf(spaceId)
  t.ok(swarm.status(b4a.from(topic, 'hex')), 'precondition: the replay joined')

  await leavePendingLeaveTopic(spaceId)

  t.absent(spaceTopics.has(spaceId))
  t.absent(spaceDiscoveries.has(spaceId))
  t.absent(swarm.status(b4a.from(topic, 'hex')), 'the network leaves it too')
})
