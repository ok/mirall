// Roles in one space, and what the viewer may do about each member. Rides the members scope: a role
// change or a removal pokes it exactly as a roster change does.
import { useQuery } from '../store/useQuery.js'
import { membersScopes } from './useSpaceMembers.js'
import type { SpaceMemberRoles } from '../../shared/contract/responses.js'

export function useMemberRoles(spaceId: string): SpaceMemberRoles {
  const { data } = useQuery('space:member-roles', { spaceId }, membersScopes(spaceId), { enabled: Boolean(spaceId) })
  return data ?? null
}
