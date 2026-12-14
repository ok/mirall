import test from 'brittle'
import b4a from 'b4a'
import crypto from 'hypercore-crypto'
import { receiveFrame, resetFrameIntake } from '../../src/shared/network/frame-intake.js'
import { spaceTopics, pendingRequesters, getBoundSignerKey, resetRegistries } from '../../src/shared/network/swarm-registries.js'
import { boundSender } from '../helpers/identity-binding.js'
import { deriveTopicRef } from '../../src/shared/network/handshake-guard.js'

// The identity gate and the two registries a membership:grant is built from: the signer key it is
// sealed to (boundSignerKeys) and the socket it is sent on (pendingRequesters).

const hex = (n = 32) => b4a.toString(crypto.randomBytes(n), 'hex')

function joinedTopic(t) {
  const topic = hex()
  spaceTopics.set('space-1', topic)
  t.teardown(() => { resetRegistries(); resetFrameIntake() })
  return topic
}

function connFor(noise) {
  return {
    socket: { remotePublicKey: noise.publicKey, destroy() {} },
    peerInfo: { publicKey: noise.publicKey, ban() {} },
    remoteKey: 'test',
    msgHandler: { send() {} },
    noiseHex: b4a.toString(noise.publicKey, 'hex'),
  }
}

// Named by reference under the sender's Noise key, as a real sender names it.
const request = (topic, fields, noise) => JSON.stringify({ type: 'membership:request', topicRef: deriveTopicRef(topic, noise.publicKey), displayName: 'x', ...fields })

function spoofOf(profileKey) {
  return { profileKey, signerKey: b4a.toString(crypto.keyPair().publicKey, 'hex'), signerNs: hex(), sig: hex(64) }
}

test("REGRESSION (MIR-54: an unbound request re-keyed and re-routed a pending joiner's grant): it moves neither the signer key nor the socket", (t) => {
  const topic = joinedTopic(t)
  const victim = boundSender()
  const victimConn = connFor(victim.noise)
  receiveFrame(victimConn, request(topic, victim.fields, victim.noise))
  t.is(getBoundSignerKey(victim.profileKey), victim.fields.signerKey, 'the verified request bound its signer key')
  t.is(pendingRequesters.get(victim.profileKey), victimConn.socket, 'and registered its socket')

  const spoofer = crypto.keyPair()
  receiveFrame(connFor(spoofer), request(topic, spoofOf(victim.profileKey), spoofer))
  t.is(getBoundSignerKey(victim.profileKey), victim.fields.signerKey, "the victim's signer key is unchanged")
  t.is(pendingRequesters.get(victim.profileKey), victimConn.socket, "the grant still routes to the victim's socket")
})

test('a verified request from the same profile on a new socket moves the requester', (t) => {
  const topic = joinedTopic(t)
  const first = boundSender()
  receiveFrame(connFor(first.noise), request(topic, first.fields, first.noise))
  const again = boundSender({ signer: first.signer, namespace: first.namespace })
  const againConn = connFor(again.noise)
  receiveFrame(againConn, request(topic, again.fields, again.noise))
  t.is(pendingRequesters.get(first.profileKey), againConn.socket, 'a reconnecting joiner is still reachable')
})

test('an unbound request is dropped before any registry', (t) => {
  const topic = joinedTopic(t)
  const key = hex()
  const spoofer = crypto.keyPair()
  receiveFrame(connFor(spoofer), request(topic, spoofOf(key), spoofer))
  t.is(getBoundSignerKey(key), null)
  t.absent(pendingRequesters.has(key))
})
