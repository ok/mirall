// The face for an Activity Log row's actor: the profile's own avatar on a self row, and on a peer row
// the avatar the row's space currently lists for that member. The roster is the shared
// `space:members` entry the facepiles read, and it is asked for only while the space is still
// joined, so a row about a left space never fetches one.
import { useQuery } from '../store/useQuery.js'
import { SPACES_SCOPES } from '../store/scopes.js'
import { useSpaceMembers } from './useSpaceMembers.js'
import { actorAvatar, avatarKind } from '../model/audit-row.js'
import type { AuditEntry } from '../types/types.js'

export function useActorAvatar(entry: AuditEntry): string | null {
  const { data: profile } = useQuery('profile:get', {}, null)
  const { data: spaces } = useQuery('spaces:list', {}, SPACES_SCOPES)
  const spaceId = entry.space?.id ?? ''
  const joined = avatarKind(entry) === 'peer' && Boolean(spaces?.some((s) => s.spaceId === spaceId))
  const members = useSpaceMembers(joined ? spaceId : '')
  return actorAvatar(entry, { selfAvatar: profile?.avatar ?? null, members })
}
