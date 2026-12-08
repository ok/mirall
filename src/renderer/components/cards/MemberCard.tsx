import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import type { SpaceMember } from '../../types/types.js'
import { memberPresence, MEMBER_PRESENCE, PRESENCE_LABEL } from '../../model/member-presence.js'
import Icon from '../primitives/Icon.js'
import Badge from '../primitives/Badge.js'
import Avatar from '../primitives/Avatar.js'
import ActionMenu, { type ActionMenuItemConfig } from '../primitives/ActionMenu.js'

interface MemberCardProps {
  member: SpaceMember
  isOwner?: boolean
  /** What the viewer, an owner, can do with this member. Absent for everyone else: a member has
   *  nothing to do here, so no control is rendered for them. */
  actions?: ActionMenuItemConfig[]
}

function MemberCard({ member, isOwner = false, actions }: MemberCardProps) {
  const { t } = useTranslation()
  const presence = memberPresence(member)
  const isOnline = presence !== MEMBER_PRESENCE.OFFLINE
  const name = member.displayName || t('member.unknown')
  const presenceLabel = t(PRESENCE_LABEL[presence])

  return (
    <div className="flex items-center justify-between gap-2">
      <div className="flex items-center gap-3 min-w-0">
        <div className="relative shrink-0">
          <Avatar src={member.avatar} displayName={member.displayName} size="lg" />
          <div aria-hidden="true" className={`absolute bottom-0 right-0 w-3 h-3 rounded-full border-2 border-surface-container-low ${isOnline ? 'bg-online' : 'bg-offline'}`} />
        </div>
        <div className="min-w-0">
          <p className={`font-bold truncate ${isOnline ? 'text-accent' : 'text-outline'}`}>{name}</p>
          {/* The role is text in the presence line, never a colour or a pill: it has to fit beside
              the row menu in a narrow card. */}
          <p className="text-xs text-on-surface-variant">{isOwner ? t('member.ownerPresence', { presence: presenceLabel }) : presenceLabel}</p>
        </div>
      </div>
      <div className="shrink-0 flex items-center gap-1">
        {member.unverified && <Badge label={t('member.unverified')} classes="bg-surface-container-highest text-accent" />}
        {actions && actions.length > 0 ? (
          <ActionMenu
            label={t('member.actionsFor', { name })}
            triggerVariant="subtle"
            popupWidthClass="min-w-[15rem]"
            items={actions}
          />
        ) : !member.unverified && isOnline && (
          <Icon name={presence === MEMBER_PRESENCE.RELAYED ? 'hub' : 'check_circle'} className="text-on-surface-variant opacity-30" />
        )}
      </div>
    </div>
  )
}

// memo: `member` keeps its identity while the roster is unchanged (useMembers memoizes it); a
// presence or reach transition rebuilds the roster, which is correct (src/renderer/hooks/README.md).
// `actions` is rebuilt by the list on every render, so an owner's rows re-render with the list.
export default memo(MemberCard)
