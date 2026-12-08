// The spaces an owner removed this person from, kept as a notice until each was seen. Re-read on
// event:membership-removed by installPushBridges (store/reconcile.ts), as the spaces list is.
import { useEffect, useRef } from 'react'
import { request } from '../ipc/ipc.js'
import { useQuery } from '../store/useQuery.js'
import { refetchQuery } from '../store/query-store.js'
import { SPACES_SCOPES } from '../store/scopes.js'
import type { RemovedSpace } from '../../shared/contract/responses.js'

const NONE: RemovedSpace[] = []

export function useRemovedSpaces() {
  const { data, loading } = useQuery('spaces:removed', {}, SPACES_SCOPES)
  return { removed: data ?? NONE, loading }
}

// The notice is seen once its screen was open, so the space leaves the list when the person goes
// anywhere else. Driven by where they are, not by the screen unmounting: a dev double-mount would
// otherwise dismiss a notice nobody has read.
export function useDismissSeenRemoval(viewing: string | null) {
  const seen = useRef<string | null>(null)
  useEffect(() => {
    const left = seen.current
    seen.current = viewing
    if (!left || left === viewing) return
    request('space:dismiss-removed', { spaceId: left })
      .then(() => refetchQuery('spaces:removed', {}, SPACES_SCOPES))
      .catch((err) => console.error('removed notice not dismissed:', err))
  }, [viewing])
}
