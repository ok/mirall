// Transfer Details: how long one finished transfer took and how fast it went, from its Activity Log
// row. Everything shown is the row's own; nothing is read live.
import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import Modal from '../primitives/Modal.js'
import ModalHeader from '../primitives/ModalHeader.js'
import ModalFooter from '../layout/ModalFooter.js'
import Button from '../primitives/Button.js'
import TextButton from '../primitives/TextButton.js'
import VerifiedCheck from '../primitives/VerifiedCheck.js'
import { formatSize, formatSpeed } from '../../format/utils.js'
import { formatDuration } from '../../model/connectivity.js'
import { curveChart, detailsSize, detailsTiming, transferFigures } from '../../model/transfer-details.js'
import type { AuditEntry, TransferCurve, TransferTiming } from '../../types/types.js'

interface TransferDetailsModalProps {
  entry: AuditEntry | null
  onClose: () => void
  /** Offered on a verified download: opens Check a File. */
  onCheckFile?: () => void
}

const BOX = { width: 480, height: 120, top: 8, bottom: 8 }

// The row's own day heading dates the transfer; the tiles give the clock.
const clock = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

function Figure({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="bg-surface-container-low rounded-xl p-4 min-w-0">
      <dt className="text-xs font-bold uppercase tracking-wide text-secondary">{label}</dt>
      <dd className="mt-1">
        <span className="block text-lg font-headline font-bold text-accent tabular-nums truncate">{value}</span>
        {note && <span className="block text-xs text-on-surface-variant mt-0.5 truncate">{note}</span>}
      </dd>
    </div>
  )
}

function SpeedCurve({ curve, timing, average }: { curve: TransferCurve; timing: TransferTiming; average: number }) {
  const { t } = useTranslation()
  const headingId = useId()
  const chart = curveChart(curve, timing, average, BOX)
  return (
    <figure aria-labelledby={headingId}>
      <figcaption id={headingId} className="text-xs font-bold uppercase tracking-wide text-secondary mb-2">
        {t('transferDetails.curveTitle')}
        <span className="sr-only">{t('transferDetails.curveSummary', { average: formatSpeed(average), max: formatSpeed(chart.maxRate) })}</span>
      </figcaption>
      <div className="bg-surface-container-low rounded-xl p-4">
        <svg viewBox={`0 0 ${BOX.width} ${BOX.height}`} className="w-full h-28" preserveAspectRatio="none" aria-hidden="true">
          {chart.gaps.map((gap, i) => (
            <rect key={i} x={gap.x} y={0} width={gap.width} height={BOX.height} className="fill-surface-container-high" />
          ))}
          {chart.areas.map((d, i) => <path key={i} d={d} className="fill-chart-1" opacity={0.22} />)}
          {chart.lines.map((d, i) => <path key={i} d={d} fill="none" className="stroke-chart-1" strokeWidth={2} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />)}
          <line x1={0} x2={BOX.width} y1={chart.averageY} y2={chart.averageY} className="stroke-on-surface-variant" strokeDasharray="4 4" strokeWidth={1} vectorEffect="non-scaling-stroke" />
        </svg>
        <div aria-hidden="true" className="flex justify-between gap-3 mt-2 text-[11px] text-on-surface-variant tabular-nums">
          <span>{t('transferDetails.curveAverage', { speed: formatSpeed(average) })}</span>
          {chart.gaps.length > 0 && <span>{t('transferDetails.curvePaused')}</span>}
          <span>{t('transferDetails.curveMax', { speed: formatSpeed(chart.maxRate) })}</span>
        </div>
      </div>
    </figure>
  )
}

export default function TransferDetailsModal({ entry, onClose, onCheckFile }: TransferDetailsModalProps) {
  const { t } = useTranslation()
  const timing = entry ? detailsTiming(entry) : null
  if (!entry || !timing) return null
  const figures = transferFigures(timing)
  const file = entry.target?.name || ''
  const space = entry.space?.name
  const activeNote = figures.pauses > 0
    ? t('transferDetails.activePaused', { duration: formatDuration(figures.activeMs), count: figures.pauses })
    : t('transferDetails.active', { duration: formatDuration(figures.activeMs) })
  const verified = entry.kind === 'transfer.completed' && entry.outcome === 'ok'
  return (
    <Modal isOpen onClose={onClose} ariaLabel={t('transferDetails.title')}>
      <ModalHeader
        title={t('transferDetails.title')}
        description={space ? t('transferDetails.descriptionIn', { file, space }) : file}
        onClose={onClose}
      />
      <div className="px-10 pb-10 space-y-6 max-h-[70vh] overflow-y-auto scrollbar-thin">
        <dl className="grid grid-cols-3 gap-3">
          <Figure label={t('transferDetails.took')} value={formatDuration(figures.tookMs)} note={activeNote} />
          <Figure label={t('transferDetails.average')} value={formatSpeed(figures.rate)} note={t('transferDetails.averageNote')} />
          {figures.peakRate !== null && (
            <Figure label={t('transferDetails.fastest')} value={formatSpeed(figures.peakRate)} note={t('transferDetails.fastestNote')} />
          )}
          <Figure label={t('transferDetails.size')} value={formatSize(detailsSize(entry, timing))} />
          <Figure label={t('transferDetails.started')} value={clock(figures.startedAt)} />
          <Figure label={t('transferDetails.finished')} value={clock(figures.endedAt)} />
        </dl>
        {timing.curve && <SpeedCurve curve={timing.curve} timing={timing} average={figures.rate} />}
        {verified && (
          <div className="bg-surface-container-low rounded-xl p-4 flex items-center gap-3">
            <VerifiedCheck label={t('file.verified')} />
            <p aria-hidden="true" className="flex-1 min-w-0 text-sm font-semibold text-on-surface">{t('file.verified')}</p>
            {onCheckFile && <TextButton onClick={onCheckFile}>{t('transferDetails.checkFile')}</TextButton>}
          </div>
        )}
        <ModalFooter>
          <Button size="lg" onClick={onClose} className="w-full">{t('actions.done')}</Button>
        </ModalFooter>
      </div>
    </Modal>
  )
}
