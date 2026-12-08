// A mirrored folder on the transfers page: one row for the folder while files of it are still to
// come, with the folder's own verbs. Its numbers are read here and nowhere else in the list, so
// they cost nothing on the screens that only count transfers.
import { memo, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { request } from '../../ipc/ipc.js'
import { useRunAction } from '../../hooks/useRunAction.js'
import { useMirrorNumbers } from '../../hooks/useMirrorNumbers.js'
import { mirrorRowView } from '../../model/transfer-mirror-row.js'
import { mountFaultReasonKey } from '../../errors/error-messages.js'
import { formatSize, joinMeta } from '../../format/utils.js'
import type { TransferMirror } from '../../../shared/contract/responses.js'
import Badge from '../primitives/Badge.js'
import DownloadProgressLane from '../primitives/DownloadProgressLane.js'
import Icon from '../primitives/Icon.js'
import InlineError from '../primitives/InlineError.js'
import IconButton from '../primitives/IconButton.js'

interface TransferMirrorRowProps {
  spaceId: string
  mirror: TransferMirror
  onOpenFolder: (spaceId: string, shareId: string) => void
}

const SURFACE = 'bg-surface-container-lowest dark:bg-surface-container-low hover:bg-surface-container-highest dark:hover:bg-surface-container-highest hover:[--control-hover:var(--lifted-control-hover)]'

function TransferMirrorRow({ spaceId, mirror, onOpenFolder }: TransferMirrorRowProps) {
  const { t } = useTranslation()
  const { t: tErr } = useTranslation('errors')
  const run = useRunAction()
  const { shareId, name } = mirror
  const view = mirrorRowView(mirror, useMirrorNumbers(spaceId, mirror.ownerKey, shareId))
  const { verb } = view
  const act = useCallback(() => run(() => (verb === 'retry'
    ? request('foreign-folder:retry', { spaceId, shareId })
    : request('foreign-folder:set-enabled', { spaceId, shareId, enabled: verb !== 'pause' }))), [run, verb, spaceId, shareId])
  const status = t(view.badge.labelKey)
  const line = joinMeta(...view.phrases.map((p) => t(p.key, { count: p.count, owner: p.owner, size: p.bytes ? formatSize(p.bytes) : undefined })))
  const alert = view.alert && t(view.alert.key, { count: view.alert.count, reason: tErr(mountFaultReasonKey(view.alert.faultCode)) })
  return (
    <div className={`group @container/row relative rounded-xl transition-colors ${SURFACE}`}>
      <div className="flex items-center p-5">
        <div className="flex items-center gap-4 min-w-0 flex-grow">
          <div className="relative w-12 h-12 shrink-0">
            <div className="w-12 h-12 bg-surface-container-high rounded-lg flex items-center justify-center">
              <Icon name="folder" className="text-accent" />
            </div>
            <div className="absolute -bottom-1 -right-1 w-5 h-5 rounded-full bg-surface-container-highest text-accent flex items-center justify-center border-2 border-surface-container-lowest">
              <Icon name="lock" size={12} />
            </div>
          </div>
          <div className="min-w-0 flex-grow">
            <span className="block truncate font-bold text-accent">{name}</span>
            <div className="flex items-baseline gap-1 mt-0.5 min-w-0">
              {alert && <InlineError size="xs" className="shrink-0 max-w-full truncate">{alert}</InlineError>}
              {line && <p className="text-xs text-on-surface-variant truncate tabular-nums">{alert ? '· ' : ''}{line}</p>}
            </div>
          </div>
        </div>
        <div className="ml-6 basis-40 shrink-0 self-center">
          <DownloadProgressLane
            value={view.pct}
            label={t('transfers.mirrorProgress', { name })}
            indeterminate={view.indeterminate}
            indeterminateText={status}
            showPct={!view.indeterminate}
          />
        </div>
        <div className="ml-5 mr-3 shrink-0 self-center flex items-center">
          <Badge label={status} classes={view.badge.classes} srLabel={t('folder.statusLabel', { name, status })} />
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <IconButton icon={view.icon} onClick={act} ariaLabel={t(view.verbLabelKey, { name })} />
          <IconButton icon="chevron_right" iconClassName="text-secondary" onClick={() => onOpenFolder(spaceId, shareId)} ariaLabel={t('share.openFolder', { name })} />
        </div>
      </div>
    </div>
  )
}

export default memo(TransferMirrorRow)
