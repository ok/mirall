// Owns the spaces list plus create/join/invite actions. Holds no subscription: the event:state push and the membership re-reads live in installPushBridges (store/reconcile.ts).
import { useEffect } from 'react'
import { request } from '../ipc/ipc.js'
import { useQuery } from '../store/useQuery.js'
import { fetchQuery, refetchQuery, pruneByParam } from '../store/query-store.js'
import { SPACES_SCOPES } from '../store/scopes.js'
import { pruneRosterCache } from './useSpaceMembers.js'
import { pruneMirrorCache } from './useSpaceMirrors.js'
import { pruneSpaceCardState } from './useSpaceCardState.js'
import { pruneDownloadBatches } from './useDownloadBatch.js'
import { pruneShareCache } from './useShares.js'
import type { Space } from '../types/types.js'

const SPACE_SCOPED_REQUESTS = ['members:online', 'members:reach', 'recipients:list', 'space:pending-requests', 'space:storage-summary'] as const

function pruneSpaceScopedQueries(liveSpaceIds: string[]) {
  pruneByParam(SPACE_SCOPED_REQUESTS, 'spaceId', liveSpaceIds)
}

// The store keeps the last-known list across mounts, which the home screen needs: it unmounts on
// every trip into a space, and without a cached value each return would paint the "no spaces yet"
// hero over an account that has spaces while spaces:list resolves.
export function useSpaces() {
  const { data, loading: fetching } = useQuery('spaces:list', {}, SPACES_SCOPES)
  const spaces = data ?? []
  // Cold only (README.md): a refetch must not blink the "no favorites yet" hero.
  const loading = data === undefined && fetching

  // The prune side-effects follow the list wherever it came from — a fetch or an event:state push.
  useEffect(() => {
    if (!data) return
    const ids = data.map((s) => s.spaceId)
    pruneRosterCache(ids)
    pruneMirrorCache(ids)
    pruneSpaceCardState(ids)
    pruneDownloadBatches(ids)
    pruneShareCache(ids)
    // Per-space entries are dropped with the space, or re-joining the same id paints stale rows.
    pruneSpaceScopedQueries(ids)
  }, [data])

  // refetchQuery, not fetchQuery: every mutation below awaits this, and joining a read that started
  // before the write committed would resolve with the pre-mutation list — a newly created space
  // would not appear until the next hint.
  async function refresh() {
    await refetchQuery<Space[]>('spaces:list', {}, SPACES_SCOPES).catch(() => {})
  }

  // `refresh` is for the mutations below only; reads are the store's (README.md).

  // A decision keeps its control busy until both the spaces list and the banner's own read have
  // landed, so the row it acted on is gone or current before it can be clicked again. The banner
  // read joins the one the worker's join-requests event already started — it began after the write.
  async function refreshAfterDecision(spaceId: string) {
    await Promise.all([refresh(), fetchQuery('space:pending-requests', { spaceId }).catch(() => {})])
  }

  async function createSpace(name: string, icon: string) {
    const space = await request('space:create', { name, icon })
    await refresh()
    return space
  }

  async function joinSpace(inviteCode: string, name: string) {
    const space = await request('space:join', { inviteCode, name })
    await refresh()
    return space
  }

  async function createInvite(spaceId: string, opts: { autoApprove?: boolean; expiresInMs?: number } = {}) {
    return await request('space:invite', { spaceId, autoAdmit: !!opts.autoApprove, expiresInMs: opts.expiresInMs })
  }

  async function approveMember(spaceId: string, publicKey: string) {
    await request('space:approve-member', { spaceId, publicKey })
    await refreshAfterDecision(spaceId)
  }

  async function denyMember(spaceId: string, publicKey: string) {
    const result = await request('space:deny-member', { spaceId, publicKey })
    await refreshAfterDecision(spaceId)
    return result
  }

  async function leaveSpace(spaceId: string) {
    await request('space:leave', { spaceId })
    await refresh()
  }

  // The roles read rides the members scope, which the worker pokes once the record has settled.
  async function removeMember(spaceId: string, publicKey: string) {
    await request('space:remove-member', { spaceId, publicKey })
    await refresh()
  }

  // `owner: false` on one's own key is stepping down.
  async function setMemberRole(spaceId: string, publicKey: string, owner: boolean) {
    await request('space:set-member-role', { spaceId, publicKey, owner })
    await refresh()
  }

  async function updateSpace(spaceId: string, name: string, icon: string, downloadFolder?: string) {
    const space = await request('space:update', {
      spaceId,
      name,
      icon,
      ...(downloadFolder !== undefined ? { downloadFolder } : {}),
    }) as Space
    await refresh()
    return space
  }

  async function toggleFavorite(spaceId: string) {
    await request('space:toggle-favorite', { spaceId })
    await refresh()
  }

  return { spaces, loading, createSpace, joinSpace, createInvite, leaveSpace, updateSpace, toggleFavorite, approveMember, denyMember, removeMember, setMemberRole }
}
