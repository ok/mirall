// Shared confirmation step of the folder mount wizards: live scan progress, then
// upload/download/conflict summary cards before committing.
import { useState, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import ModalFooter from '../layout/ModalFooter.js'
import Modal from '../primitives/Modal.js'
import Icon from '../primitives/Icon.js'
import Callout from '../primitives/Callout.js'
import ModalHeader from '../primitives/ModalHeader.js'
import Button from '../primitives/Button.js'
import ProgressBar from '../primitives/ProgressBar.js'
import FilePath from '../path/FilePath.js'
import { formatSize } from '../../format/utils.js'
import { formatNumber } from '../../format/status-values.js'
import { leftOutSplit } from '../../model/left-out.js'
import type { ScanPreview, PreviewProgress } from '../../types/types.js'

interface ScanPreviewModalProps {
  isOpen: boolean
  title: string
  description: string
  preview: ScanPreview | null
  primaryLabel: string
  readOnlyWarning?: string
  loading?: boolean
  progress?: PreviewProgress | null
  onConfirm: () => void | Promise<void>
  // Cancel is the wizard's step back; Close, Escape and the backdrop leave the dialog, as they do
  // on every other step. Neither is offered while the confirmed action is running.
  onCancel: () => void
  onClose: () => void
}

export default function ScanPreviewModal({
  isOpen,
  title,
  description,
  preview,
  primaryLabel,
  readOnlyWarning,
  loading,
  progress,
  onConfirm,
  onCancel,
  onClose,
}: ScanPreviewModalProps) {
  const { t } = useTranslation()
  const [confirming, setConfirming] = useState(false)
  const confirmingRef = useRef(false)
  const busy = confirming || loading === true
  // A folder over the share file limit has nothing to confirm: the summary is replaced by the
  // refusal and the primary action is disabled, so the wizard cannot create it.
  const overLimit = preview?.overFileLimit === true

  async function handleConfirm() {
    if (busy || overLimit || confirmingRef.current) return
    confirmingRef.current = true
    setConfirming(true)
    try { await onConfirm() }
    finally {
      confirmingRef.current = false
      setConfirming(false)
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      onConfirm={busy || overLimit ? undefined : handleConfirm}
      ariaLabel={title}
      isDismissable={!confirming}
    >
      <ModalHeader title={title} description={description} onClose={onClose} closeDisabled={confirming} />

      <div className="px-10 pb-10 space-y-4">
        <ScanPreviewBody
          preview={preview}
          loading={loading === true}
          progress={progress}
          readOnlyWarning={readOnlyWarning}
        />

        <ModalFooter>
          <Button size="lg" variant="secondary" onClick={onCancel} disabled={busy}>
            {t('actions.cancel')}
          </Button>
          <Button size="lg" onClick={handleConfirm} disabled={busy || overLimit}>
            {primaryLabel}
          </Button>
        </ModalFooter>
      </div>
    </Modal>
  )
}

interface ScanPreviewBodyProps {
  preview: ScanPreview | null
  loading: boolean
  progress?: PreviewProgress | null
  readOnlyWarning?: string
}

// The scan runs long enough to need saying so: a count while it has one, a sentence before it does.
function ScanningState({ progress }: { progress: PreviewProgress | null }) {
  const { t } = useTranslation()
  return (
    <div className="py-8" aria-live="polite">
      <p className="text-on-surface-variant text-sm text-center mb-3">
        {progress
          ? t('scanPreview.scanning', { scanned: progress.scanned, total: progress.total, size: formatSize(progress.bytes) })
          : t('scanPreview.computing')}
      </p>
      {progress && progress.total > 0 && (
        <div className="flex justify-center">
          <ProgressBar
            value={Math.min(100, Math.round((progress.scanned / progress.total) * 100))}
            label={t('scanPreview.scanning_label')}
          />
        </div>
      )}
    </div>
  )
}

// The one card that is always shown, because "no conflicts" is the answer the user came for as
// much as a count is. An owned folder gets its own reassurance: nothing of theirs is overwritten,
// which is a different promise from "nothing of yours is".
function ConflictCard({ conflicts, flow }: { conflicts: number, flow: ScanPreview['flow'] }) {
  const { t } = useTranslation()
  if (conflicts > 0) {
    return (
      <SummaryCard
        tone="warning"
        title={t('scanPreview.conflicts', { count: conflicts })}
        detail={t('scanPreview.conflictDetail')}
      />
    )
  }
  return (
    <SummaryCard
      tone="success"
      title={t('scanPreview.noConflicts')}
      detail={flow === 'add-owned-folder' ? t('scanPreview.noConflictDetailOwned') : t('scanPreview.noConflictDetail')}
    />
  )
}

// What the folder holds that sharing it leaves out. Shown only when there is something to say:
// most folders are shared whole, and a card that says "nothing left out" on each of them is noise.
function LeftOutCard({ leftOut }: { leftOut: ScanPreview['leftOut'] }) {
  const { t } = useTranslation()
  const { total, reasons } = leftOutSplit(leftOut)
  if (total === 0) return null
  const split = reasons.map((reason) => t(reason.key, { count: reason.count })).join(' · ')
  return (
    <SummaryCard
      tone="warning"
      title={t('scanPreview.leftOut', { count: total })}
      detail={t('scanPreview.leftOutDetail', { split })}
    />
  )
}

function ScanPreviewBody({ preview, loading, progress, readOnlyWarning }: ScanPreviewBodyProps) {
  const { t } = useTranslation()

  if (loading || !preview) return <ScanningState progress={progress ?? null} />

  if (preview.overFileLimit) {
    return <OverFileLimitCard totalFiles={preview.totalFiles ?? 0} fileLimit={preview.fileLimit ?? 0} />
  }

  return (
    <>
      {preview.toUpload > 0 && (
        <SummaryCard
          tone="info"
          title={t('scanPreview.toUpload', { count: preview.toUpload })}
          detail={t('scanPreview.uploadDetail', { size: formatSize(preview.totalBytes) })}
        />
      )}
      {preview.toDownload > 0 && (
        <SummaryCard
          tone="info"
          title={t('scanPreview.toDownload', { count: preview.toDownload })}
          detail={t('scanPreview.downloadDetail', { size: formatSize(preview.totalBytes) })}
        />
      )}
      <ConflictCard conflicts={preview.conflicts} flow={preview.flow} />
      <LeftOutCard leftOut={preview.leftOut} />

      {preview.flow !== 'add-owned-folder' && preview.conflicts === 0 && preview.existingAtDestination > 0 && (
        <SummaryCard
          tone="info"
          title={t('scanPreview.existingAtDestination', { count: preview.existingAtDestination })}
          detail={t('scanPreview.existingAtDestinationDetail')}
        />
      )}

      {preview.complete === false && (
        <Callout tone="note">{t('mirrorFolder.countsIncomplete')}</Callout>
      )}

      {readOnlyWarning && (
        <SummaryCard tone="warning" title={t('scanPreview.readOnly')} detail={readOnlyWarning} />
      )}

      {preview.perFile.length > 0 && (
        <details className="bg-surface-container-low rounded-xl px-4 py-3">
          <summary className="cursor-pointer text-xs font-bold uppercase tracking-wider text-on-surface-variant">
            {t('scanPreview.showFileList', { count: preview.perFile.length })}
          </summary>
          <div className="mt-3 max-h-40 overflow-auto pr-2 scrollbar-thin">
            {preview.perFile.map((entry) => (
              <div key={entry.relPath} className="flex justify-between items-center text-xs py-1">
                <FilePath path={entry.relPath} className="flex-1 text-on-surface mr-2" />
                <span className="text-on-surface-variant shrink-0">
                  {formatSize(entry.size)}
                  {entry.conflict ? ' · ' + t('scanPreview.conflictTag') : ''}
                </span>
              </div>
            ))}
          </div>
        </details>
      )}
    </>
  )
}

// The refusal is the outcome of the step, so it takes focus on mount: a keyboard or screen-reader
// user lands on the reason rather than on a disabled confirm button with no explanation.
function OverFileLimitCard({ totalFiles, fileLimit }: { totalFiles: number; fileLimit: number }) {
  const { t } = useTranslation()
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => { ref.current?.focus() }, [])

  return (
    <div
      ref={ref}
      role="alert"
      tabIndex={-1}
      className="flex items-start gap-4 p-4 bg-surface-container rounded-xl focus-ring"
    >
      <div className="w-10 h-10 rounded-full bg-warning flex items-center justify-center shrink-0">
        <Icon name="warning" size={20} className="text-on-warning" />
      </div>
      <div className="flex-grow min-w-0">
        <p className="font-bold text-accent text-sm">
          {t('scanPreview.overFileLimit', { total: formatNumber(totalFiles), limit: formatNumber(fileLimit) })}
        </p>
        <p className="text-xs text-on-surface-variant mt-0.5">{t('scanPreview.overFileLimitDetail')}</p>
      </div>
    </div>
  )
}

function SummaryCard({ tone, title, detail }: { tone: 'info' | 'success' | 'warning'; title: string; detail: string }) {
  const colors = {
    info: { bg: 'bg-info', icon: 'download' as const, iconColor: 'text-on-info' },
    success: { bg: 'bg-success', icon: 'check_circle' as const, iconColor: 'text-on-success' },
    warning: { bg: 'bg-warning', icon: 'warning' as const, iconColor: 'text-on-warning' },
  }[tone]
  return (
    <div className="flex items-center gap-4 p-4 bg-surface-container rounded-xl">
      <div className={`w-10 h-10 rounded-full ${colors.bg} flex items-center justify-center shrink-0`}>
        <Icon name={colors.icon} size={20} className={colors.iconColor} />
      </div>
      <div className="flex-grow min-w-0">
        <p className="font-bold text-accent text-sm">{title}</p>
        <p className="text-xs text-on-surface-variant mt-0.5">{detail}</p>
      </div>
    </div>
  )
}
