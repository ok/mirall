// "Check a File": the progress of hashing a picked file, then what the Activity Log says about it.
// The verdict is the hash's alone (worker: audit/file-check-verdict.js); the fingerprint and the
// paste field let two people compare their copies without Mirall reading the other one.
import { useId, useState, type ReactNode } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import Modal from '../primitives/Modal.js'
import ModalHeader from '../primitives/ModalHeader.js'
import ModalFooter from '../layout/ModalFooter.js'
import Button from '../primitives/Button.js'
import Icon from '../primitives/Icon.js'
import Callout from '../primitives/Callout.js'
import CopyButton from '../primitives/CopyButton.js'
import ProgressBar from '../primitives/ProgressBar.js'
import TextField from '../primitives/TextField.js'
import InlineError from '../primitives/InlineError.js'
import { AuditRow } from './ActivityFeed.js'
import { FILE_CHECK_VERDICT } from '../../../shared/contract/audit-kinds.js'
import { compareFingerprint, groupFingerprint } from '../../model/fingerprint.js'
import { formatDateTime, formatSize } from '../../format/utils.js'
import type { FileCheckState } from '../../hooks/useFileCheck.js'
import type { AuditConfig, AuditEntry, FileCheckResult } from '../../types/types.js'

interface CheckFileModalProps {
  state: FileCheckState
  config: AuditConfig | null | undefined
  onCheckAnother: () => void
  onClose: () => void
}

const NAME = <span className="font-semibold text-accent" />

function EventList({ heading, entries }: { heading: string; entries: AuditEntry[] }) {
  return (
    <div>
      <p className="text-xs font-bold uppercase tracking-wide text-secondary mb-2">{heading}</p>
      <div className="bg-surface-container-low row-group">
        <ul>
          {entries.map((entry) => <AuditRow key={entry.seq} entry={entry} withDate />)}
        </ul>
      </div>
    </div>
  )
}

function Identical({ name, result }: { name: string; result: FileCheckResult }) {
  const { t } = useTranslation()
  const first = result.matches[0]
  const space = first?.space?.name ?? t('activityLogSettings.checkUnnamedSpace')
  const key = first?.kind === 'serve.completed' ? 'activityLogSettings.checkIdenticalShared' : 'activityLogSettings.checkIdenticalDownloaded'
  return (
    <>
      <div role="status" className="flex items-start gap-3">
        <Icon name="verified_user" className="text-on-success shrink-0 mt-0.5" />
        <div className="min-w-0">
          <p className="font-bold text-on-surface">{t('activityLogSettings.checkIdentical')}</p>
          <p className="text-sm text-on-surface-variant leading-relaxed mt-1 break-words">
            <Trans i18nKey={key} values={{ name, space }} components={{ name: NAME }} />
          </p>
        </div>
      </div>
      <EventList heading={t('activityLogSettings.checkMatching')} entries={result.matches} />
    </>
  )
}

function SameNameList({ result }: { result: FileCheckResult }) {
  const { t } = useTranslation()
  return (
    <div>
      <EventList heading={t('activityLogSettings.checkSameName')} entries={result.matches} />
      <p className="text-xs text-on-surface-variant mt-2">
        {t('activityLogSettings.checkThisCopy', { size: formatSize(result.size), date: formatDateTime(result.modifiedAt) })}
      </p>
    </div>
  )
}

function Different({ name, result }: { name: string; result: FileCheckResult }) {
  const { t } = useTranslation()
  return (
    <>
      <Callout tone="warning" role="status" title={t('activityLogSettings.checkDifferent')}>
        <Trans i18nKey="activityLogSettings.checkDifferentBody" values={{ name }} components={{ name: <strong /> }} />
      </Callout>
      <SameNameList result={result} />
    </>
  )
}

// The log left transfers out, so it neither confirms the file nor shows it changed: a note, never
// the warning a proven difference gets.
function Unconfirmed({ result }: { result: FileCheckResult }) {
  const { t } = useTranslation()
  return (
    <>
      <Callout tone="note" role="status" title={t('activityLogSettings.checkUnconfirmed')}>
        {t('activityLogSettings.checkUnconfirmedBody')}
      </Callout>
      {result.matches.length > 0 && <SameNameList result={result} />}
    </>
  )
}

function NotFound({ config }: { config: CheckFileModalProps['config'] }) {
  const { t } = useTranslation()
  const body = config && !config.enabled
    ? t('activityLogSettings.checkNotFoundOff')
    : t('activityLogSettings.checkNotFoundBody', { days: config?.retentionDays ?? 90 })
  return (
    <Callout tone="note" role="status" title={t('activityLogSettings.checkNotFound')}>
      {body}
    </Callout>
  )
}

function Fingerprint({ sha256 }: { sha256: string }) {
  const { t } = useTranslation()
  const [pasted, setPasted] = useState('')
  const fieldId = useId()
  const verdict = compareFingerprint(pasted, sha256)
  return (
    <>
      <div className="bg-surface-container-low rounded-xl p-4">
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs font-bold uppercase tracking-wide text-secondary">{t('activityLogSettings.checkFingerprint')}</p>
          <CopyButton
            value={sha256}
            showLabel
            className="inline-flex items-center gap-1.5 text-sm font-semibold text-secondary hover:underline focus-ring rounded-lg px-2 py-1"
          />
        </div>
        <p className="font-mono text-sm text-on-surface mt-2 break-all leading-relaxed select-all">
          {groupFingerprint(sha256)}
        </p>
        <p className="text-xs text-on-surface-variant mt-2">{t('activityLogSettings.checkFingerprintHelp')}</p>
      </div>
      <TextField
        id={fieldId}
        label={t('activityLogSettings.checkCompareLabel')}
        placeholder={t('activityLogSettings.checkComparePlaceholder')}
        value={pasted}
        onChange={setPasted}
        mono
        spellCheck={false}
        autoComplete="off"
        invalid={verdict === 'invalid' || verdict === 'mismatch'}
        describedBy={`${fieldId}-result`}
      />
      {/* A match is announced through the always-present status line; a mismatch through InlineError's
          own alert, so neither is read twice. */}
      <div id={`${fieldId}-result`} className="-mt-3 px-1">
        <p role="status" className="text-xs text-on-surface-variant flex items-center gap-1.5">
          {verdict === 'match' && (
            <>
              <Icon name="check" size={16} className="text-on-success shrink-0" />
              {t('activityLogSettings.checkCompareMatch')}
            </>
          )}
        </p>
        {verdict === 'mismatch' && <InlineError size="xs">{t('activityLogSettings.checkCompareMismatch')}</InlineError>}
        {verdict === 'invalid' && <InlineError size="xs">{t('activityLogSettings.checkCompareInvalid')}</InlineError>}
      </div>
    </>
  )
}

function Body({ state, config }: Pick<CheckFileModalProps, 'state' | 'config'>): ReactNode {
  const { t } = useTranslation()
  if (state.phase === 'checking') {
    const pct = state.total > 0 ? Math.min(100, Math.round((state.bytes / state.total) * 100)) : 0
    return (
      <div className="bg-surface-container-low rounded-xl p-4 flex items-center gap-4">
        <div className="w-10 h-10 rounded-full bg-icon-tile flex items-center justify-center text-on-icon-tile shrink-0">
          <Icon name="description" size={20} />
        </div>
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-accent truncate">{state.name}</p>
          <ProgressBar
            value={pct}
            label={t('activityLogSettings.checkProgressLabel', { name: state.name })}
            meta={t('activityLogSettings.checkProgressMeta', { done: formatSize(state.bytes), total: formatSize(state.total) })}
          />
        </div>
      </div>
    )
  }
  if (state.phase === 'failed') {
    return <InlineError>{t('activityLogSettings.checkFailed', { name: state.name })}</InlineError>
  }
  if (state.phase !== 'done') return null
  const { result, name } = state
  return (
    <>
      {result.verdict === FILE_CHECK_VERDICT.IDENTICAL && <Identical name={name} result={result} />}
      {result.verdict === FILE_CHECK_VERDICT.DIFFERENT && <Different name={name} result={result} />}
      {result.verdict === FILE_CHECK_VERDICT.NOT_FOUND && <NotFound config={config} />}
      {result.verdict === FILE_CHECK_VERDICT.UNCONFIRMED && <Unconfirmed result={result} />}
      <Fingerprint key={result.sha256} sha256={result.sha256} />
    </>
  )
}

export default function CheckFileModal({ state, config, onCheckAnother, onClose }: CheckFileModalProps) {
  const { t } = useTranslation()
  const checking = state.phase === 'checking'
  return (
    <Modal
      isOpen={state.phase !== 'idle'}
      onClose={onClose}
      ariaLabel={t('activityLogSettings.checkDialogTitle')}
    >
      <ModalHeader
        title={t('activityLogSettings.checkDialogTitle')}
        description={checking ? t('activityLogSettings.checkIntro') : undefined}
        onClose={onClose}
      />
      <div className="px-10 pb-10 space-y-6 max-h-[70vh] overflow-y-auto scrollbar-thin">
        <Body state={state} config={config} />
        <ModalFooter>
          {checking ? (
            <Button variant="secondary" size="lg" onClick={onClose}>{t('actions.cancel')}</Button>
          ) : (
            <>
              <Button variant="secondary" size="lg" onClick={onCheckAnother}>{t('activityLogSettings.checkAnother')}</Button>
              <Button size="lg" onClick={onClose}>{t('actions.done')}</Button>
            </>
          )}
        </ModalFooter>
      </div>
    </Modal>
  )
}
