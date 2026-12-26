import createTestnet from 'hyperdht/testnet.js'

// dht-rpc's wire number for "can you reach me on this port?".
const PING_NAT = 1

// A local 3-node DHT confined to localhost — keeps integration tests off the
// public DHT. Returns the bootstrap list to hand to each peer (threaded into
// the worker's runtime config as `dhtBootstrap`). Auto-torn-down via brittle.
export async function localTestnet(t) {
  const testnet = await createTestnet(3, { teardown: t.teardown })
  return testnet.bootstrap
}

// The same testnet, seen from behind a closed firewall. On loopback a peer can find its own port
// open while it boots, and hyperdht connects an open peer directly without asking a relay, so a test
// that needs the relay used has every node leave the port check unanswered.
export async function firewalledTestnet(t) {
  const testnet = await createTestnet(3, { teardown: t.teardown })
  for (const { io } of testnet.nodes) {
    const answer = io.onrequest
    if (typeof answer !== 'function') throw new Error('dht-rpc no longer hands requests to io.onrequest')
    io.onrequest = (req, external) => {
      if (req.internal && req.command === PING_NAT) return
      answer(req, external)
    }
  }
  return testnet.bootstrap
}
