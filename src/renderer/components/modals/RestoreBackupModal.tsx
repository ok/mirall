// Restoring from a backup folder on the locked screen or at onboarding: the folder, then the passphrase
// that opens the key it keeps, then one of the snapshots it holds. What the folder shows before any
// passphrase — a backup, its newest backup's time — confirms it is the right one; a folder without its
// key cannot be opened at all. On a locked device the key first tries to open this device's own data in
// place, which is newer than any backup; only data that is not this identity's goes to a snapshot. The
// settings the backup carried go to main, and the restored data is opened — in place on the locked
// screen, by a worker restart at onboarding — held until the people the user shares spaces with confirm it.
// A snapshot is restored only once the user confirms the old computer no longer runs Mirall, said more
// strongly when another computer backed up into this folder recently.
// Rendered outside the toast region, so every outcome is said inside the dialog.
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { assertRestartable, request } from '../../ipc/ipc.js'
import { useErrorText } from '../../hooks/useErrorText.js'
import { errorCodeOf } from '../../errors/error-text.js'
import { refetchQuery } from '../../store/query-store.js'
import { adoptRestoredSettings } from '../../platform/restored-settings.js'
import { snapshotLabel, type SnapshotLabel } from '../../model/snapshot-label.js'
import { formatDateTime } from '../../format/utils.js'
import type { RestorableSnapshot, BackupPeek } from '../../../shared/contract/responses.js'
import Icon from '../primitives/Icon.js'
import Modal from '../primitives/Modal.js'
import ModalHeader from '../primitives/ModalHeader.js'
import ModalFooter from '../layout/ModalFooter.js'
import TextField from '../primitives/TextField.js'
import FieldLabel from '../primitives/FieldLabel.js'
import Button from '../primitives/Button.js'
import Callout from '../primitives/Callout.js'
import PathRow from '../path/PathRow.js'
import RadioCard from '../primitives/RadioCard.js'
import Checkbox from '../primitives/Checkbox.js'

interface RestoreBackupModalProps {
  isOpen: boolean
  onClose: () => void
  // Called once the restore is staged or the data unlocked: the caller opens the app on it.
  onRestored: () => Promise<void>
  locked?: boolean
}

const NO_CONFIRM: { otherComputerAt: number | null, oldGone: boolean } = { otherComputerAt: null, oldGone: false }

// The newest snapshot the loss check did not flag: a flagged one holds less than one before it.
const preferred = (snapshots: RestorableSnapshot[]) => (snapshots.find((s) => !s.suspect) ?? snapshots[0])?.name ?? null

// A restore onto an unlocked identity is opened by a restart (restartIntoIdentity), so that restart
// must be this app's to make before anything is restored; a locked one opens in place.
async function restoreSnapshot(locked: boolean, args: { folder: string, snapshot: string, passphrase: string, oldComputerGone: boolean }) {
  if (!locked) await assertRestartable()
  return request('backup:restore', args, 0)
}

export default function RestoreBackupModal({ isOpen, onClose, onRestored, locked = false }: RestoreBackupModalProps) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const [folder, setFolder] = useState<string | null>(null)
  const [peek, setPeek] = useState<BackupPeek | null>(null)
  const [passphrase, setPassphrase] = useState('')
  const [snapshots, setSnapshots] = useState<RestorableSnapshot[] | null>(null)
  const [chosen, setChosen] = useState<string | null>(null)
  const [confirm, setConfirm] = useState(NO_CONFIRM)
  const [busy, setBusy] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [fieldError, setFieldError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const keyReady = !!peek?.keyCreatedAt

  function reset() {
    setFolder(null)
    setPeek(null)
    setPassphrase('')
    setSnapshots(null)
    setChosen(null)
    setConfirm(NO_CONFIRM)
    setFieldError(null)
    setError(null)
    setRestarting(false)
  }

  function handleClose() {
    if (busy) return
    reset()
    onClose()
  }

  // Picked or typed, the peek says whether the folder holds a backup.
  async function openFolder(pick: () => Promise<string | null>) {
    setError(null)
    try {
      const chosen = await pick()
      if (!chosen) return
      setFolder(chosen)
      setPeek(null)
      setPeek(await request('backup:peek', { folder: chosen }))
    } catch (err) {
      setError(errorText(err))
    }
  }

  // A wrong passphrase is said under its field, so the list step goes back to the form to show it.
  function fail(code: string | null, text: string) {
    if (locked) refetchQuery('identity:status').catch(() => null)
    if (code === 'WRONG_PASSPHRASE') {
      setSnapshots(null)
      setFieldError(text)
    } else {
      setError(text)
    }
  }

  async function showBackups() {
    if (!folder || !keyReady || !passphrase || busy) return
    setBusy(true)
    setFieldError(null)
    setError(null)
    try {
      if (locked && (await request('identity:unlock-from-backup', { folder, passphrase }, 0)).unlocked) {
        setRestarting(true)
        await onRestored()
        reset()
        onClose()
        return
      }
      const result = await request('backup:inspect', { folder, passphrase }, 0)
      setSnapshots(result.snapshots)
      setChosen(preferred(result.snapshots))
      setConfirm({ otherComputerAt: result.otherComputerAt, oldGone: false })
    } catch (err) {
      setRestarting(false)
      fail(errorCodeOf(err), errorText(err))
    } finally {
      setBusy(false)
    }
  }

  async function restore() {
    if (!folder || !keyReady || !chosen || !confirm.oldGone || busy) return
    setBusy(true)
    setError(null)
    try {
      const { settings } = await restoreSnapshot(locked, { folder, snapshot: chosen, passphrase, oldComputerGone: true })
      if (settings) await adoptRestoredSettings(settings)
      setRestarting(true)
      await onRestored()
      reset()
      onClose()
    } catch (err) {
      setRestarting(false)
      fail(errorCodeOf(err), errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const title = t('restoreBackup.title')
  const ready = !!folder && keyReady && passphrase.length > 0
  const progress = restarting && !locked ? t('restoreBackup.restarting') : busy ? t(snapshots ? 'restoreBackup.restoring' : 'restoreBackup.opening') : null

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      onConfirm={snapshots ? (chosen && confirm.oldGone ? () => void restore() : undefined) : (ready ? () => void showBackups() : undefined)}
      isDismissable={!busy}
      ariaLabel={title}
    >
      <>
        <ModalHeader
          title={title}
          description={snapshots ? t('restoreBackup.introPick') : t('restoreBackup.introChoose')}
          descriptionSize="sm"
          onClose={handleClose}
          closeDisabled={busy}
        />
        <div className="px-10 pb-10 space-y-6">
          {error && (
            <div id="restore-backup-error" className="rounded-xl bg-error-container/60 px-5 py-3 text-sm font-medium text-on-error-container" role="alert">
              {error}
            </div>
          )}
          {!snapshots ? (
            <SourceFields
              folder={folder}
              peek={peek}
              passphrase={passphrase}
              fieldError={fieldError}
              busy={busy}
              onOpenFolder={(pick) => void openFolder(pick)}
              onPassphrase={(v) => { setPassphrase(v); setFieldError(null) }}
            />
          ) : (
            <RestoreChoice snapshots={snapshots} chosen={chosen} onChoose={setChosen} confirm={confirm} onOldGone={(oldGone) => setConfirm((c) => ({ ...c, oldGone }))} />
          )}
          {progress && <p role="status" className="text-sm text-on-surface-variant">{progress}</p>}
          <ModalFooter>
            {snapshots ? (
              <>
                <Button variant="secondary" size="lg" onClick={() => { setSnapshots(null); setError(null) }} disabled={busy}>{t('actions.back')}</Button>
                <Button size="lg" onClick={() => void restore()} disabled={!chosen || !confirm.oldGone} ariaDisabled={busy}>{t('restoreBackup.restore')}</Button>
              </>
            ) : (
              <>
                <Button variant="secondary" size="lg" onClick={handleClose} disabled={busy}>{t('actions.cancel')}</Button>
                <Button size="lg" onClick={() => void showBackups()} disabled={!ready} ariaDisabled={busy}>{t('restoreBackup.showBackups')}</Button>
              </>
            )}
          </ModalFooter>
        </div>
      </>
    </Modal>
  )
}

interface SnapshotChoiceProps {
  snapshots: RestorableSnapshot[]
  chosen: string | null
  onChoose: (name: string) => void
}

interface RestoreChoiceProps extends SnapshotChoiceProps {
  confirm: typeof NO_CONFIRM
  onOldGone: (oldGone: boolean) => void
}

function RestoreChoice({ confirm, onOldGone, ...choice }: RestoreChoiceProps) {
  const { t } = useTranslation()
  return (
    <>
      <SnapshotChoice {...choice} />
      {confirm.otherComputerAt === null
        ? <Callout tone="note">{t('restoreBackup.caution')}</Callout>
        : <Callout tone="warning">{t('restoreBackup.cautionRecent', { when: formatDateTime(confirm.otherComputerAt) })}</Callout>}
      <Checkbox checked={confirm.oldGone} label={t('restoreBackup.oldComputerGone')} onChange={onOldGone} size="sm" showLabel />
    </>
  )
}

// The snapshots a backup folder holds for this key, newest first, as one radio group. Focus moves to
// the chosen one when the list appears, since the button that showed it is gone. Each says why it is
// kept or how old it is; a flagged one says so in words beside its date.
function SnapshotChoice({ snapshots, chosen, onChoose }: SnapshotChoiceProps) {
  const { t, i18n } = useTranslation()
  const now = Date.now()
  const relative = new Intl.RelativeTimeFormat(i18n.language, { numeric: 'auto' })
  const list = new Intl.ListFormat(i18n.language, { type: 'conjunction' })
  const title = (label: SnapshotLabel) => {
    if (label.kind === 'latest') return t('restoreBackup.latest')
    if (label.kind === 'before-loss') return t('restoreBackup.beforeLoss')
    if (label.kind === 'before-leaving') return t('restoreBackup.beforeLeaving', { spaces: list.format(label.spaces.map((name) => t('restoreBackup.quoted', { name }))) })
    const text = relative.format(-label.value, label.unit)
    return text.charAt(0).toLocaleUpperCase(i18n.language) + text.slice(1)
  }
  const chosenRef = useRef<HTMLInputElement>(null)
  useEffect(() => { chosenRef.current?.focus() }, [])
  if (snapshots.length === 0) return <p className="text-on-surface-variant">{t('restoreBackup.none')}</p>
  return (
    <div role="radiogroup" aria-label={t('restoreBackup.listLabel')} className="space-y-2 max-h-64 overflow-y-auto scrollbar-thin">
      {snapshots.map((snapshot, index) => {
        const details = [
          formatDateTime(snapshot.createdAt),
          snapshot.spaces === null ? null : t('restoreBackup.spaces', { count: snapshot.spaces }),
          snapshot.suspect ? t('restoreBackup.flagged') : null,
        ].filter((part) => part !== null)
        return (
          <RadioCard key={snapshot.name} name="restore-backup-snapshot" checked={chosen === snapshot.name} onSelect={() => onChoose(snapshot.name)} inputRef={chosen === snapshot.name ? chosenRef : undefined}>
            <span className="min-w-0">
              <span className="block font-bold text-on-surface">{title(snapshotLabel(snapshot, index, now))}</span>
              <span className="block text-sm text-on-surface-variant">{details.join(' · ')}</span>
            </span>
          </RadioCard>
        )
      })}
    </div>
  )
}

async function pickBackupFolder() {
  return (await window.bridge.browseBackupFolder())?.folder ?? null
}

interface SourceFieldsProps {
  folder: string | null
  peek: BackupPeek | null
  passphrase: string
  fieldError: string | null
  busy: boolean
  /** Opens the folder `pick` answers: the picker's choice, or a typed path. */
  onOpenFolder: (pick: () => Promise<string | null>) => void
  onPassphrase: (value: string) => void
}

// Where the backup is and what opens it. Nothing here can change while the dialog works on it.
function SourceFields({ folder, peek, passphrase, fieldError, busy, onOpenFolder, onPassphrase }: SourceFieldsProps) {
  const { t } = useTranslation()
  const keyInFolder = !!peek?.keyCreatedAt
  return (
    <>
      <div className="space-y-3">
        <FieldLabel htmlFor="restore-backup-folder">{t('restoreBackup.folderLabel')}</FieldLabel>
        <PathRow
          id="restore-backup-folder"
          path={folder}
          onAction={() => onOpenFolder(pickBackupFolder)}
          onCommit={(typed) => onOpenFolder(async () => typed)}
          subject={t('backup.folderSubject')}
          actionDisabled={busy}
        />
      </div>
      {peek && !peek.backup && <Callout tone="warning">{t('restoreBackup.noBackup')}</Callout>}
      {peek?.backup && !keyInFolder && <Callout tone="warning">{t('restoreBackup.noKey')}</Callout>}
      {peek?.backup && keyInFolder && (
        <div className="bg-surface-container-low rounded-xl p-4 flex items-center gap-3" role="status">
          <Icon name="check_circle" className="text-secondary" />
          <div>
            <p className="font-bold text-on-surface">{t('restoreBackup.found')}</p>
            <p className="text-sm text-on-surface-variant">{t('restoreBackup.foundBody', { when: peek.lastBackupAt ? formatDateTime(peek.lastBackupAt) : '—' })}</p>
          </div>
        </div>
      )}
      {peek?.backup && keyInFolder && (
        <TextField
          id="restore-backup-passphrase"
          label={t('restoreBackup.passphraseLabel')}
          type="password"
          autoComplete="off"
          value={passphrase}
          onChange={onPassphrase}
          error={fieldError}
        />
      )}
    </>
  )
}
