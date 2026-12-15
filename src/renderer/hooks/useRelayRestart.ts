// Restarts the worker when the relay in force needs another identity and the person did not ask for
// it here, such as an organization's relay lock arriving or leaving. The worker holds that relay back
// until then, so nothing waits on the person: the restart is made once no transfer is moving, and
// `onRestarted` runs after it. A query rather than a pushed event, so a reloaded window still sees
// it, and the store re-reads it for every new worker. A restart that fails is not retried: the relay
// stays held back, which is the safe side.
import { useEffect, useRef } from 'react'
import type { ScopePattern } from '../../shared/contract/scope.js'
import { assertRestartable, restartWorker } from '../ipc/ipc.js'
import { refetchQuery } from '../store/query-store.js'
import { useQuery } from '../store/useQuery.js'

// A moving transfer ends without an event once it has been quiet long enough, so the answer is asked
// again on this beat while the restart waits.
const RECHECK_MS = 15000

const RELAY_RESTART_SCOPES: ScopePattern[] = [{ kind: 'settings' }, { kind: 'managed' }, { kind: 'transfers' }]

export function useRelayRestart(onRestarted: () => void): void {
  const { data } = useQuery('network:relay-restart:get', {}, RELAY_RESTART_SCOPES)
  const owed = data?.owed === true
  const waiting = owed && data?.transfersMoving === true
  const onRestartedRef = useRef(onRestarted)
  onRestartedRef.current = onRestarted

  useEffect(() => {
    if (!waiting) return undefined
    const timer = setInterval(() => {
      refetchQuery('network:relay-restart:get').catch((err: Error) => console.warn('relay restart re-read failed:', err.message))
    }, RECHECK_MS)
    return () => clearInterval(timer)
  }, [waiting])

  useEffect(() => {
    if (!owed || waiting) return
    assertRestartable()
      .then(restartWorker)
      .then(() => onRestartedRef.current())
      .catch((err: Error) => console.warn('relay restart failed:', err.message))
  }, [owed, waiting])
}
