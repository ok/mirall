import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import Icon from '../primitives/Icon.js'
import Button from '../primitives/Button.js'
import InlineError from '../primitives/InlineError.js'
import Avatar from '../primitives/Avatar.js'
import IconButton from '../primitives/IconButton.js'
import TransferDetailsModal from './TransferDetailsModal.js'
import { detailsTiming } from '../../model/transfer-details.js'
import { useActorAvatar } from '../../hooks/useActorAvatar.js'
import { formatDateTime } from '../../format/utils.js'
import { actorInitials, avatarKind, denialReasonKey, metaParts, rowBadge, sentenceKey, sentenceValues, sentinelValues, splitSentence, systemIcon } from '../../model/audit-row.js'
import type { AuditEntry } from '../../types/types.js'
import { noteTipUse } from '../../ipc/tip-notes.js'
import { TIP_NOTE } from '../../../shared/contract/tips.js'
import type { emptyStateFor, groupByDay } from '../../model/audit-row.js'

function timeOf(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

// `withDate`: a row shown outside the feed has no day heading above it, so it carries its own date.
// `onDetails` is given where the row may open Transfer Details; a row with timing then offers it.
export function AuditRow({ entry, withDate = false, onDetails }: { entry: AuditEntry; withDate?: boolean; onDetails?: (entry: AuditEntry) => void }) {
  const { t, i18n } = useTranslation()
  const badge = rowBadge(entry)
  // The reason trails the row's own context (space, totals): "DENIED" says something was refused,
  // this says what a reader should do about it — nothing, if we simply had no verified identity yet.
  const reasonKey = denialReasonKey(entry)
  const meta = [
    ...metaParts(entry, i18n.language).map((part) => (part.key ? t(part.key, part.values) : part.text)),
    ...(reasonKey ? [t(reasonKey)] : []),
  ].join(' · ')
  const avatar = avatarKind(entry)
  const face = useActorAvatar(entry)
  const badgeClasses = badge?.tone === 'error'
    ? 'bg-error-container text-on-error-container'
    : 'bg-surface-container-highest text-on-surface-variant'

  return (
    <li className="px-6 py-4 flex items-start gap-4 hover:bg-surface-container-high/50 transition-colors">
      {/* A face when there is one; otherwise the disc is an avatar in everything but the primitive
          — it carries an icon, "You" or initials — so it wears the same hover-proof fill and the
          same recess. Either way it is decorative: the sentence beside it names the actor. */}
      {face ? (
        <Avatar src={face} size="sm" className="shrink-0" decorative />
      ) : (
        <span
          aria-hidden="true"
          className="w-8 h-8 rounded-full bg-progress-track text-accent flex items-center justify-center text-xs font-headline font-bold shrink-0 avatar-recess"
        >
          {avatar === 'system' ? <Icon name={systemIcon(entry)} size={16} /> : avatar === 'self' ? t('activityLog.actorSelf') : actorInitials(entry)}
        </span>
      )}
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          {/* Entity names get weight + accent (the app's in-body emphasis; a fill would collide with
              the status palette). One logical string = one accessible node: the sentence is exposed
              once via sr-only and the visible spans are aria-hidden, so VoiceOver reads it whole. */}
          <p className="text-sm text-on-surface-variant min-w-0">
            <span className="sr-only">{t(sentenceKey(entry), sentenceValues(entry))}</span>
            <span aria-hidden="true">
              {splitSentence(t(sentenceKey(entry), sentinelValues()), sentenceValues(entry)).map((seg, i) => (
                seg.field
                  ? <span key={i} className="font-semibold text-accent">{seg.value}</span>
                  : <span key={i}>{seg.text}</span>
              ))}
            </span>
          </p>
          {badge && (
            <span className={`inline-flex items-center leading-none px-3 pt-[7px] pb-[5px] text-[10px] font-bold rounded-full uppercase tracking-wider border border-outline shrink-0 ${badgeClasses}`}>
              {t(badge.labelKey)}
            </span>
          )}
        </div>
        {meta && <p className="text-xs text-on-surface-variant mt-0.5 truncate">{meta}</p>}
      </div>
      <span className="text-xs text-on-surface-variant tabular-nums shrink-0 pt-0.5">{withDate ? formatDateTime(entry.ts) : timeOf(entry.ts)}</span>
      {onDetails && detailsTiming(entry) && (
        <IconButton
          icon="info"
          ariaLabel={t('transferDetails.open', { file: entry.target?.name || '' })}
          onClick={() => onDetails(entry)}
          className="-my-1.5 -mr-2"
        />
      )}
    </li>
  )
}

interface ActivityFeedProps {
  groups: ReturnType<typeof groupByDay>
  entries: AuditEntry[]
  loading: boolean
  loadingMore: boolean
  error: string | null
  hasMore: boolean
  loadMore: () => Promise<unknown>
  /** True while any filter narrows the list — the empty state offers a way out only then. */
  active: boolean
  empty: ReturnType<typeof emptyStateFor>
  onClearFilters: () => void
  /** Opens Check a File, offered from Transfer Details. */
  onCheckFile: () => void
}

/**
 * The event list itself: its count, its empty state, its day groups, and the page after this one.
 */
export default function ActivityFeed(props: ActivityFeedProps) {
  const { t } = useTranslation()
  const { groups, entries, loading, loadingMore, error, hasMore, loadMore, active, empty, onClearFilters, onCheckFile } = props
  const [details, setDetails] = useState<AuditEntry | null>(null)
  const openDetails = (entry: AuditEntry) => {
    noteTipUse(TIP_NOTE.DETAILS_OPENED)
    setDetails(entry)
  }
  const checkFile = () => {
    setDetails(null)
    onCheckFile()
  }
  return (
    <section>
      <div className="flex items-baseline justify-between mb-6">
        <h2 className="text-xl font-headline font-bold text-accent">{t('activityLog.events')}</h2>
        {/* Never "N of M": a filtered total would need a full scan, and the query walks a
            bounded budget, so the honest affordance is a count plus Load more. */}
        <p role="status" aria-live="polite" className="text-xs text-on-surface-variant tabular-nums">
          {loading ? t('activityLog.loading') : t('activityLog.showingCount', { count: entries.length })}
        </p>
      </div>

      {error && <InlineError className="mb-4">{error}</InlineError>}

      {!loading && entries.length === 0 ? (
        <div className="bg-surface-container-low rounded-xl p-10 text-center">
          <div className="w-12 h-12 rounded-full bg-surface-container-high mx-auto flex items-center justify-center text-on-surface-variant mb-4">
            <Icon name={empty.icon} />
          </div>
          <p className="font-semibold text-accent mb-1">{t(`activityLog.${empty.key}Title`)}</p>
          <p className="text-sm text-on-surface-variant mb-5">{t(`activityLog.${empty.key}Desc`)}</p>
          {active && (
            <Button variant="secondary" onClick={onClearFilters} className="shrink-0">
              {t('activityLog.clearFilters')}
            </Button>
          )}
        </div>
      ) : (
        <div className="bg-surface-container-low row-group">
          {/* The list is its own scroll region rather than growing the page: a 90-day log
              would otherwise stretch the screen without limit as pages are appended. It
              also makes the day headings pin the way they are meant to — against the list,
              not the page. */}
          {/* `relative`: the scroll-pane rule, see SpaceScreen's pane. */}
          <div className="relative max-h-[clamp(20rem,52vh,40rem)] overflow-y-auto scrollbar-thin">
            <ul>
              {groups.map((group) => (
                <li key={group.key}>
                  <h3 className="sticky top-0 z-10 bg-surface-container-low px-6 pt-5 pb-2 text-xs font-bold uppercase tracking-wide text-secondary">
                    {group.key === 'today' || group.key === 'yesterday'
                      ? t('activityLog.' + group.key)
                      : new Date(group.entries[0].ts).toLocaleDateString()}
                  </h3>
                  <ul>
                    {group.entries.map((entry) => (
                      <AuditRow key={entry.seq} entry={entry} onDetails={openDetails} />
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          </div>
          {hasMore && (
            <div className="px-6 py-4 border-t border-outline-variant/40 flex justify-center">
              <Button variant="secondary" onClick={() => { void loadMore() }} disabled={loadingMore} className="shrink-0">
                {loadingMore ? t('activityLog.loading') : t('activityLog.loadMore')}
              </Button>
            </div>
          )}
        </div>
      )}
      <TransferDetailsModal entry={details} onClose={() => setDetails(null)} onCheckFile={checkFile} />
    </section>
  )
}
