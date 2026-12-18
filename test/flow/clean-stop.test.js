import test from 'brittle'
import { localTestnet } from '../helpers/testnet.js'
import { launchPeer, connectInSpace, waitForWorkerExit } from '../helpers/peer.js'
import { stopCleanly } from '../helpers/headless.js'
import { scaled } from '../helpers/timing.js'

// A stop that was asked for closes everything the back end opened: no step abandoned or skipped for
// lack of time, and no session left for the store to close under its holder.
const UNCLEAN = /exceeded the shutdown budget|shutdown budget spent|session\(s\) still open|close failed/

for (const transport of ['headless', 'pipe']) {
  test(`a back end with a peer in a shared space stops cleanly (${transport})`, { timeout: scaled(120000) }, async (t) => {
    const bootstrap = await localTestnet(t)
    const A = await launchPeer(t, { bootstrap, displayName: 'Alice', transport })
    const B = await launchPeer(t, { bootstrap, displayName: 'Bob' })
    await connectInSpace(t, A, B)
    const child = A.sidecar._process
    const started = Date.now()
    if (transport === 'headless') {
      const socket = A.socketPath()
      A.disconnect()
      t.is(await stopCleanly(child, socket), 0)
    } else {
      await A.request('shutdown')
      t.ok(await waitForWorkerExit(child.pid, 8000))
    }
    const printed = A.readStderr() + A.readStdout()
    t.comment(`stopped in ${Date.now() - started} ms`)
    t.absent(UNCLEAN.test(printed), printed.split('\n').filter((line) => UNCLEAN.test(line)).join('\n') || 'every close step ran')
  })
}

// A back end that starts on spaces it already has opens them from several start-up steps at once,
// which a first run never does: what only a restart opens twice is only then left open.
test('a back end restarted on its spaces stops cleanly too', { timeout: scaled(180000) }, async (t) => {
  const bootstrap = await localTestnet(t)
  const first = await launchPeer(t, { bootstrap, displayName: 'Alice', transport: 'pipe' })
  const B = await launchPeer(t, { bootstrap, displayName: 'Bob' })
  await connectInSpace(t, first, B)
  const stop = async (peer) => {
    const { pid } = peer.sidecar._process
    await peer.request('shutdown')
    t.ok(await waitForWorkerExit(pid, 8000))
    return peer.readStderr() + peer.readStdout()
  }
  await stop(first)

  const again = await launchPeer(t, { bootstrap, displayName: 'Alice', transport: 'pipe', storage: first.storage, downloads: first.downloads, setProfile: false })
  await new Promise((resolve) => setTimeout(resolve, scaled(5000)))
  const printed = await stop(again)
  t.absent(UNCLEAN.test(printed), printed.split('\n').filter((line) => UNCLEAN.test(line)).join('\n') || 'every close step ran')
})
