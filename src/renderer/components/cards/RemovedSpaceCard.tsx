import { useTranslation } from 'react-i18next'
import { gradientForSpaceId } from '../../format/utils.js'
import Icon from '../primitives/Icon.js'
import type { IconName } from '../../types/ui.js'
import type { RemovedSpace } from '../../../shared/contract/responses.js'

// A space this person was removed from, in the place it held in the list. SpaceCard's geometry
// without what a removed space no longer has: members, activity, a shortcut.
export default function RemovedSpaceCard({ notice, onClick }: { notice: RemovedSpace; onClick: () => void }) {
  const { t } = useTranslation()
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick() } }}
      aria-label={t('spaceCard.openSpaceRemoved', { name: notice.name })}
      className="bg-surface-container-lowest hover:bg-surface-container-highest p-5 rounded-2xl flex items-center gap-6 transition-colors cursor-pointer focus-ring"
    >
      <div className={`w-16 h-16 rounded-xl ${gradientForSpaceId(notice.spaceId)} flex items-center justify-center shrink-0 opacity-60`}>
        <Icon name={(notice.icon as IconName) || 'hub'} size={32} className="text-on-primary" />
      </div>
      <h3 className="flex-grow min-w-0 text-xl font-headline font-bold text-accent truncate">{notice.name}</h3>
      <span className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-surface-container-high text-on-surface-variant text-xs font-bold border border-outline">
        <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-on-surface-variant" />
        {t('spaces.removedPill')}
      </span>
    </div>
  )
}
