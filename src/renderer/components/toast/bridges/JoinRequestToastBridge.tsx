// Renderless bridge surfacing membership traffic app-wide, so existing members notice a join
// request even when they are not looking at the space. Review navigates to the space, where the
// banner (and modal for several requests) holds the actual Approve/Deny controls. Three rules:
// a pending approval is sticky, its toast id is deterministic, and it is dismissed the moment the
// request is resolved by ANY member, because approval only needs doing once.
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { request, subscribe } from '../../../ipc/ipc.js'
import { useSpaces } from '../../../hooks/useSpaces.js'
import { useRemovedSpaces } from '../../../hooks/useRemovedSpaces.js'
import { useToast } from '../ToastProvider.js'
import { roleChangeKey, type RoleChangedMessage } from '../../../model/role-change.js'

interface JoinRequestMessage {
  spaceId: string
  publicKey: string
  displayName: string
}

interface SpaceMessage {
  spaceId: string
}

interface MemberJoinedMessage {
  spaceId: string
  member?: { publicKey?: string }
}

interface PendingRequestRow {
  publicKey: string
}

interface MemberRemovedMessage {
  spaceId: string
  publicKey: string
  displayName?: string | null
  removedBy?: string | null
}

interface JoinRequestToastBridgeProps {
  navigateToSpace: (spaceId: string) => void
  selfKey: string | null
  /** The space whose screen is open, if any: a toast never offers to open the screen it is on. */
  openSpaceId: string | null
}

const toastId = (spaceId: string, publicKey: string) => `join-req:${spaceId}:${publicKey}`

export default function JoinRequestToastBridge({ navigateToSpace, selfKey, openSpaceId }: JoinRequestToastBridgeProps) {
  const openSpaceRef = useRef(openSpaceId)
  openSpaceRef.current = openSpaceId
  const { t } = useTranslation()
  const toast = useToast()
  const { spaces } = useSpaces()
  const spacesRef = useRef(spaces)
  spacesRef.current = spaces
  const shownRef = useRef<Map<string, Set<string>>>(new Map())
  const toldRemovedRef = useRef<Set<string>>(new Set())

  // The removal toast goes once its notice was seen, however the person got to it: a toast that
  // still offers to open a space that has left the list leads nowhere.
  const { removed } = useRemovedSpaces()
  const noticedRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    const listed = new Set(removed.map((r) => r.spaceId))
    for (const spaceId of [...noticedRef.current]) {
      if (listed.has(spaceId)) continue
      noticedRef.current.delete(spaceId)
      toast.dismiss(`removed:${spaceId}`)
    }
    for (const spaceId of listed) noticedRef.current.add(spaceId)
  }, [removed, toast])

  useEffect(() => {
    const nameOf = (spaceId: string) => spacesRef.current.find((s) => s.spaceId === spaceId)?.name ?? ''
    const remember = (spaceId: string, publicKey: string) => {
      let set = shownRef.current.get(spaceId)
      if (!set) shownRef.current.set(spaceId, set = new Set())
      set.add(publicKey)
    }
    const dismissFor = (spaceId: string, publicKey: string) => {
      toast.dismiss(toastId(spaceId, publicKey))
      shownRef.current.get(spaceId)?.delete(publicKey)
    }

    const unsubReq = subscribe<JoinRequestMessage>('event:member-join-request', (msg) => {
      remember(msg.spaceId, msg.publicKey)
      toast.info(t('member.joinRequestToast', { name: msg.displayName, space: nameOf(msg.spaceId) }), {
        id: toastId(msg.spaceId, msg.publicKey),
        duration: 0,
        action: { label: t('member.review'), onClick: () => navigateToSpace(msg.spaceId) },
      })
    })
    // The pending set changed, possibly on another member's peer: re-read it and dismiss every
    // toast no longer backed by a live request.
    const unsubResolved = subscribe<SpaceMessage>('event:join-requests-updated', (msg) => {
      const shown = shownRef.current.get(msg.spaceId)
      if (!shown || shown.size === 0) return
      request('space:pending-requests', { spaceId: msg.spaceId }).then((result) => {
        const pending = new Set((result as PendingRequestRow[]).map((r) => r.publicKey))
        for (const publicKey of [...shown]) if (!pending.has(publicKey)) dismissFor(msg.spaceId, publicKey)
      }).catch(() => {})
    })
    const unsubJoined = subscribe<MemberJoinedMessage>('event:member-joined', (msg) => {
      if (msg.member?.publicKey) dismissFor(msg.spaceId, msg.member.publicKey)
    })
    const unsubGranted = subscribe<SpaceMessage>('event:membership-granted', (msg) => {
      toldRemovedRef.current.delete(msg.spaceId)
      toast.success(t('member.membershipGranted', { space: nameOf(msg.spaceId) }), {
        id: `granted:${msg.spaceId}`,
        action: { label: t('member.open'), onClick: () => navigateToSpace(msg.spaceId) },
      })
    })
    const unsubDenied = subscribe<SpaceMessage>('event:membership-denied', (msg) => {
      toast.error(t('member.membershipDenied', { space: nameOf(msg.spaceId) }), { duration: 0 })
    })
    // Another owner's removal. Our own is answered by the dialog that made it.
    const unsubMemberRemoved = subscribe<MemberRemovedMessage>('event:member-removed', (msg) => {
      if (!msg.removedBy || msg.removedBy === selfKey) return
      const space = spacesRef.current.find((s) => s.spaceId === msg.spaceId)
      const by = space?.members?.find((m) => m.publicKey === msg.removedBy)?.displayName || t('member.unknown')
      toast.info(t('member.removedBy', { by, name: msg.displayName || t('member.unknown'), space: space?.name ?? '' }))
    })
    // Another owner's change of a role, ours or someone else's. Our own is answered where it is made.
    const unsubRole = subscribe<RoleChangedMessage>('event:member-role-changed', (msg) => {
      const unknown = t('member.unknown')
      const text = t(roleChangeKey(msg), { by: msg.changedByName || unknown, name: msg.displayName || unknown, space: nameOf(msg.spaceId) })
      // With the space open there is nothing to open.
      const action = openSpaceRef.current === msg.spaceId ? undefined : { label: t('member.open'), onClick: () => navigateToSpace(msg.spaceId) }
      const opts = { id: `role:${msg.spaceId}:${msg.publicKey}`, action }
      if (msg.self && msg.owner) toast.success(text, opts)
      else toast.info(text, opts)
    })
    // Fires before and after the space is taken down, and the second can land after the toast was
    // opened, so a removal is told once. It stays until dismissed: the space is leaving the list.
    const unsubRemoved = subscribe<SpaceMessage>('event:membership-removed', (msg) => {
      const name = nameOf(msg.spaceId)
      if (!name || toldRemovedRef.current.has(msg.spaceId)) return
      toldRemovedRef.current.add(msg.spaceId)
      // Being let in is no longer true, so its toast goes.
      toast.dismiss(`granted:${msg.spaceId}`)
      // With the space open, its screen already says it.
      if (openSpaceRef.current === msg.spaceId) return
      const id = `removed:${msg.spaceId}`
      toast.error(t('member.removedYou', { space: name }), {
        id,
        duration: 0,
        action: { label: t('member.open'), onClick: () => { toast.dismiss(id); navigateToSpace(msg.spaceId) } },
      })
    })
    return () => { unsubReq(); unsubResolved(); unsubJoined(); unsubGranted(); unsubDenied(); unsubMemberRemoved(); unsubRole(); unsubRemoved() }
  }, [navigateToSpace, selfKey, t, toast])

  return null
}
