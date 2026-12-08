// The members of one space in the order every row of faces shows them (model/member-order.js), for
// a place that shows faces and nothing else. Rides the members scope, which a presence or a role
// change pokes, so the row follows who is online.
import { useMemo, useRef } from 'react'
import { useQuery } from '../store/useQuery.js'
import { membersScopes, useSpaceMembers } from './useSpaceMembers.js'
import { useMemberRoles } from './useMemberRoles.js'
import { orderMembers, inHeldMemberOrder } from '../model/member-order.js'

interface Face { publicKey: string; displayName: string; avatar?: string | null }

// `fallback` is the slim roster the spaces list carries, shown until the full one has been read.
// While `hold` is set the order it had then stays, so a face never moves under the pointer.
export function useSpaceFaces(spaceId: string, fallback: readonly Face[], hold = false): Face[] {
  const roster = useSpaceMembers(spaceId)
  const { data: online } = useQuery('members:online', { spaceId }, membersScopes(spaceId), { enabled: Boolean(spaceId) })
  const roles = useMemberRoles(spaceId)
  const ordered = useMemo(() => {
    const owners = (roles?.members ?? []).filter((r) => r.role === 'owner').map((r) => r.publicKey)
    return orderMembers<Face>(roster.length ? roster : fallback, { online, owners })
  }, [roster, fallback, online, roles])

  const held = useRef<string[] | null>(null)
  if (!hold) held.current = null
  else if (!held.current) held.current = ordered.map((f) => f.publicKey)
  return useMemo(() => inHeldMemberOrder(ordered, hold ? held.current : null), [ordered, hold])
}
