// What the worker does when a client goes away. A closed pipe is a disconnected CLIENT, not a dead
// process: the client is detached — its in-flight work aborted, its registries dropped — and only
// then is the separate question asked, whether there is any point in staying up.
//
// A worker that cannot outlive its host stops when the host's pipe closes, whatever other clients
// are still attached: they reach it through the host, and the host just went. Pipe close is also the
// only guard against a main process that died hard — process.on('exit') does not run on a SIGKILL.
// A daemon that can accept clients of its own passes canAcceptClients, counts them, and lingers
// once they are gone.

/**
 * @param {{ clients: number, bootComplete: boolean, canAcceptClients: boolean }} state
 * @returns {'stay' | 'linger' | 'stop'}
 */
export function afterLastClient({ clients, bootComplete, canAcceptClients }) {
  if (clients > 0) return 'stay'
  // A boot that never completed always stops: the parent died during startup, and nothing will
  // ever send the bootstrap frame this worker is still waiting for.
  if (!bootComplete) return 'stop'
  return canAcceptClients ? 'linger' : 'stop'
}

// The sidecar runtime puts a close listener of its own on the host pipe that exits the process at
// once, ahead of any listener added later. What a closed pipe means is decided here, and a stop it
// leads to closes the store and exits with a code the host reads, so that listener comes off before
// anything else touches the pipe.
/** @param {{ removeAllListeners: (name: string) => unknown } | null} pipe */
export function claimPipeClose(pipe) {
  pipe?.removeAllListeners('close')
}

export function bindConnectionLifecycle({ pipe, ipc, client, isBootComplete, canAcceptClients = false, stop }) {
  let gone = false
  // end, close and error all describe the same event and routinely arrive together.
  const onGone = (reason) => {
    if (gone) return
    gone = true
    ipc.detach(client, reason)
    const verdict = afterLastClient({
      clients: canAcceptClients ? ipc.clientCount() : 0,
      bootComplete: isBootComplete(),
      canAcceptClients,
    })
    if (verdict === 'stop') stop(reason)
  }
  pipe.on('end', () => onGone('ipc-end'))
  pipe.on('close', () => onGone('ipc-close'))
  pipe.on('error', (err) => onGone('ipc-error: ' + (err && err.message ? err.message : err)))
}
