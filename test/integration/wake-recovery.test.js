import test from 'brittle'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import Hyperswarm from 'hyperswarm'
import { bootSwarms } from '../helpers/swarms.js'
import { freshPeer } from '../helpers/store.js'
import { scaled } from '../helpers/bare-timing.js'
import { waitFor } from '../helpers/bare-poll.js'
import { createSpace } from '../../src/shared/spaces/space-lifecycle.js'
import { joinSpaceTopic } from '../../src/shared/network/space-topics.js'
import { getContentSwarm } from '../../src/shared/network/content-swarm.js'
import { socketMsgHandlers, spaceTopics, spaceDiscoveries } from '../../src/shared/network/swarm-registries.js'

const contentTopicOf = (topicHex) => crypto.hash(b4a.concat([b4a.from(topicHex, 'hex'), b4a.from('mirall/content-plane/v1')]))
const controlSocket = () => [...socketMsgHandlers.keys()][0]
const contentSocket = () => [...getContentSwarm().connections][0]

// One space, and one other computer in it on both planes.
async function connected(t) {
  await freshPeer(t)
  const { swarm, bootstrap } = await bootSwarms(t)
  const space = await createSpace('Aurora')
  await joinSpaceTopic(space.spaceId)
  await spaceDiscoveries.get(space.spaceId).flushed()

  const topicHex = spaceTopics.get(space.spaceId)
  for (const topic of [b4a.from(topicHex, 'hex'), contentTopicOf(topicHex)]) {
    const remote = new Hyperswarm({ bootstrap })
    remote.on('connection', (socket) => socket.on('error', () => {}))
    remote.join(topic, { server: true, client: true })
    t.teardown(() => remote.destroy())
  }
  await waitFor(() => controlSocket() && contentSocket(), 20_000, { label: 'a connection on both planes' })
  return { swarm }
}

// A socket whose far end is gone receives nothing, whatever is written to it.
const silence = (socket) => Object.defineProperty(socket.rawStream, 'packetsReceived', { value: 1 })

test('REGRESSION (FIX-WAKE): a wake replaces dead connections on both planes at once', { timeout: scaled(60_000) }, async (t) => {
  const { swarm } = await connected(t)
  t.ok(swarm.dht.stats.requests.responses > 0, 'the DHT counts the answers it gets')
  const control = controlSocket()
  const content = contentSocket()
  silence(control)
  silence(content)

  swarm.dht.emit('wakeup')

  await waitFor(() => control.destroyed && content.destroyed, 10_000, { label: 'the dead connections to go' })
  await waitFor(() => controlSocket() && contentSocket(), 20_000, { label: 'a connection on both planes' })
  t.not(controlSocket(), control, 'the control plane is on a new connection')
  t.not(contentSocket(), content, 'and so is the content plane')
})

test('a wake keeps the connections that answer', { timeout: scaled(60_000) }, async (t) => {
  const { swarm } = await connected(t)
  const control = controlSocket()
  const content = contentSocket()

  swarm.dht.emit('wakeup')
  // Past the last probe, whose length is the module's and does not scale.
  await new Promise((resolve) => setTimeout(resolve, scaled(3000)))

  t.is(controlSocket(), control)
  t.is(contentSocket(), content)
  t.absent(control.destroying || content.destroying)
})
