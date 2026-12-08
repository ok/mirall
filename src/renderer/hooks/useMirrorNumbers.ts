// How much of a mirrored folder is on this device, for its row on the transfers page: the count the
// folder screen reads, asked for without rows. A mirror pokes its share on every file it starts and
// lands, so the read is held to one every few seconds; the row shows a share of the folder, which
// does not need to move faster.
import { useMemo } from 'react'
import { useQuery } from '../store/useQuery.js'
import { mirrorSyncOf, type MirrorSyncSummary } from '../model/mirror-sync.js'

const COALESCE_MS = 3000

export function useMirrorNumbers(spaceId: string, ownerKey: string, shareId: string): MirrorSyncSummary | null {
  const scopes = useMemo(() => [{ kind: 'share-files' as const, spaceId, shareId }], [spaceId, shareId])
  const params = useMemo(() => ({ spaceId, ownerKey, shareId, dir: '', filter: '', offset: 0, limit: 0 }), [spaceId, ownerKey, shareId])
  const { data } = useQuery('share:list-folder', params, scopes, { coalesceMs: COALESCE_MS })
  // The row is listed in every state, so the count is taken as a running mirror's would be.
  return useMemo(() => (data ? mirrorSyncOf(data) : null), [data])
}
