// A DHT node may answer a lookup without the token an announce to it needs, and hyperdht signs that
// announce over a null token all the same. The signing must fail as an error the announce survives:
// passed unchecked into native code, the null kills the whole process, which this file sees as its
// own death. Only Bare takes that path, so the test belongs to the integration tier.
import test from 'brittle'
import b4a from 'b4a'
import HyperDHT from 'hyperdht'
import createTestnet from 'hyperdht/testnet.js'

test('REGRESSION (FIX-TOKENLESS-REPLY): a DHT node that answers a lookup with no token does not take the process down', async (t) => {
  const testnet = await createTestnet(4, { teardown: t.teardown })
  const tokenless = testnet.nodes[3]
  let asked = 0
  const answer = tokenless.onrequest
  if (typeof answer !== 'function') throw new Error('hyperdht no longer handles requests in onrequest')
  tokenless.onrequest = function (req) {
    const reply = req.reply
    req.reply = function (value, opts) {
      asked++
      return reply.call(this, value, { ...opts, token: false })
    }
    return answer.call(this, req)
  }

  const node = testnet.createNode()
  await node.fullyBootstrapped()
  const target = b4a.alloc(32, 7)
  const keyPair = HyperDHT.keyPair()
  await node.announce(target, keyPair, []).finished()
  t.ok(asked > 0, 'the node with no token was asked')

  const found = []
  for await (const { peers } of node.lookup(target)) found.push(...peers)
  t.ok(found.some((p) => b4a.equals(p.publicKey, keyPair.publicKey)), 'the announce reached the other nodes')
})
