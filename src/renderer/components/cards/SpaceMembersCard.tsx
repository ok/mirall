import { useTranslation } from 'react-i18next'
import type { SpaceMember } from '../../types/types.js'
import CollapsibleCard from '../primitives/CollapsibleCard.js'
import MemberCard from './MemberCard.js'
import AvatarStack from '../primitives/AvatarStack.js'
import TextButton from '../primitives/TextButton.js'
import { summarizeMembers } from '../../model/member-summary.js'
import { useSpaceCardState } from '../../hooks/useSpaceCardState.js'
import { memberMenuItems, type MemberAction } from '../../model/member-actions.js'
import type { SpaceMemberRoles } from '../../../shared/contract/responses.js'

interface MembersBoxProps {
  spaceId: string
  members: SpaceMember[]
  roles?: SpaceMemberRoles
  selfKey?: string | null
  onMemberAction?: (action: MemberAction, member: SpaceMember) => void
}

export default function SpaceMembersCard({ spaceId, members, roles = null, selfKey = null, onMemberAction }: MembersBoxProps) {
  const { t } = useTranslation()
  const roleOf = new Map((roles?.members ?? []).map((r) => [r.publicKey, r]))
  const nameOf = (publicKey: string) => members.find((m) => m.publicKey === publicKey)?.displayName || t('member.unknown')
  const actionsFor = (member: SpaceMember) => {
    const row = roleOf.get(member.publicKey)
    if (!row || !roles?.viewerIsOwner || !onMemberAction) return undefined
    return memberMenuItems({ row, isSelf: member.publicKey === selfKey, nameOf, t, onAction: (action) => onMemberAction(action, member) })
  }
  // The card's fold and the stack-vs-list choice inside it are independent, and both
  // are restored per space: a collapsed card can hold an expanded list underneath.
  const [open, setOpen] = useSpaceCardState(spaceId, 'membersOpen')
  const [expanded, setExpanded] = useSpaceCardState(spaceId, 'membersExpanded')
  const { overflow } = summarizeMembers(members, { stackMax: 8 })

  return (
    <CollapsibleCard
      icon="group"
      title={t('space.members')}
      count={members.length}
      open={open}
      onOpenChange={setOpen}
      fill={expanded}
    >
      {members.length === 0 ? (
        <p className="text-on-surface-variant text-sm py-4">{t('space.emptyMembers')}</p>
      ) : expanded ? (
        <>
          <div
            role="region"
            tabIndex={0}
            aria-label={t('space.membersList')}
            className="min-h-0 overflow-y-auto scrollbar-thin pr-2 space-y-6 rounded-lg focus-ring"
          >
            {members.map((member) => (
              <MemberCard
                key={member.publicKey}
                member={member}
                isOwner={roleOf.get(member.publicKey)?.role === 'owner'}
                actions={actionsFor(member)}
              />
            ))}
          </div>
          <div className="pt-4 shrink-0 flex justify-end">
            <TextButton onClick={() => setExpanded(false)} ariaExpanded={true}>
              {t('space.showFewerMembers')}
            </TextButton>
          </div>
        </>
      ) : (
        <div className="flex items-center justify-between gap-3">
          {/* Each face reads its own name here — the collapsed box has no other place that says
              who the members are. */}
          <AvatarStack
            size="md"
            surface="surface-container-low"
            announce="each"
            label={t('space.membersAndMore', { count: overflow })}
            max={8}
            avatars={members.map((member) => ({
              key: member.publicKey,
              src: member.avatar,
              displayName: member.displayName,
              title: member.displayName || undefined,
            }))}
          />
          <TextButton onClick={() => setExpanded(true)} ariaExpanded={false}>
            {t('space.showAllMembers')}
          </TextButton>
        </div>
      )}
    </CollapsibleCard>
  )
}
