import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import type { Space } from '../../types/types.js'
import { gradientForSpaceId } from '../../format/utils.js'
import { relativeAge } from '../../model/relative-age.js'
import { useSpaceFaces } from '../../hooks/useSpaceFaces.js'
import Icon from '../primitives/Icon.js'
import type { IconName } from '../../types/ui.js'
import AvatarStack from '../primitives/AvatarStack.js'
import Keycap from '../../keyboard/Keycap.js'
import { ariaKeyShortcuts } from '../../keyboard/accelerator.js'

interface SpaceCardProps {
  space: Space
  /** The clock the activity time is read against, which the list advances. */
  now: number
  shortcut?: string
  /** The list is holding its order under the pointer or the focus; the faces hold theirs with it. */
  holdFaces?: boolean
  onClick: () => void
}

const NO_FACES: NonNullable<Space['members']> = []

export default function SpaceCard({ space, now, shortcut, holdFaces = false, onClick }: SpaceCardProps) {
  const { t, i18n } = useTranslation()
  const gradient = gradientForSpaceId(space.spaceId)
  // spaces:list rosters are slim (no avatars); the facepile reads the cached full roster and
  // falls back to the slim entries (initials) until it lands. Who is online comes first, owners
  // ahead of members, as in every row of faces.
  const facepile = useSpaceFaces(space.spaceId, space.members ?? NO_FACES, holdFaces)
  const memberCount = space.memberCount ?? (space.members?.length || 0)
  const age = relativeAge(now - space.lastActivity)
  const activeWhen = new Intl.RelativeTimeFormat(i18n.language, { numeric: 'auto' }).format(-age.value, age.unit)
  const summaryId = useId()
  const asideId = useId()

  // A button's content is presentational, so the card names its summary line, badges and faces as its
  // description: without it a screen reader hears only the space's name.
  // The facepile's rings are cut from THIS card, so the hover state hands them the lifted fill
  // alongside its own: pinned to the resting surface they read as a dark rim around every face the
  // moment the card lifts, in both themes.
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick() } }}
      aria-label={space.status === 'pending'
        ? t('spaceCard.openSpacePending', { name: space.name })
        : t('spaceCard.openSpace', { name: space.name })}
      aria-describedby={`${summaryId} ${asideId}`}
      aria-keyshortcuts={shortcut ? ariaKeyShortcuts(shortcut) : undefined}
      className="group bg-surface-container-lowest hover:bg-surface-container-highest hover:[--avatar-ring:var(--color-surface-container-highest)] p-5 rounded-2xl flex items-center gap-6 transition-colors cursor-pointer focus-ring"
    >
      <div className={`w-16 h-16 rounded-xl ${gradient} flex items-center justify-center shrink-0`}>
        <Icon name={(space.icon as IconName) || 'hub'} size={32} className="text-on-primary" />
      </div>
      <div className="flex-grow min-w-0">
        <h3 className="text-xl font-headline font-bold text-accent truncate pb-0.5 mb-1">{space.name}</h3>
        <p id={summaryId} className="text-on-surface-variant text-sm truncate">
          {t('spaces.memberCount', { count: memberCount })} • {t('spaces.activeLabel', { when: activeWhen })}
        </p>
      </div>
      <div id={asideId} className="relative shrink-0 flex items-center gap-6">
        {shortcut && (
          <Keycap
            spec={shortcut}
            ariaHidden
            className="absolute right-full mr-4 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity"
          />
        )}
        {space.status === 'pending' && (
          <span className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-surface-container-high text-on-surface-variant text-xs font-bold border border-outline">
            <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-on-surface-variant" />
            {t('spaces.waitingForApproval')}
          </span>
        )}
        {(space.pendingCount ?? 0) > 0 && (
          <span className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-secondary-container text-on-secondary-container text-xs font-bold">
            <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-on-secondary-container" />
            {t('spaces.waitingCount', { count: space.pendingCount })}
          </span>
        )}
        {memberCount > 0 && (
          <AvatarStack
            className="shrink-0"
            size="lg"
            surface="surface-container-lowest"
            announce="each"
            max={3}
            total={memberCount}
            avatars={facepile.map((m) => ({
              key: m.publicKey,
              src: m.avatar ?? null,
              displayName: m.displayName,
            }))}
          />
        )}
      </div>
    </div>
  )
}
