// The `mirall` command in Developer settings. macOS and Linux install it with a switch; on Windows
// the package registers it and the switch is Windows' own, so the row only says how it stands and
// opens Windows' settings.
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useRunAction } from '../../hooks/useRunAction.js'
import { useCommandLineInstall } from '../../hooks/useCommandLineInstall.js'
import ActionRow, { ROW_GROUP } from '../../components/layout/ActionRow.js'
import Toggle from '../../components/primitives/Toggle.js'
import ConfirmDestructiveModal from '../../components/modals/ConfirmDestructiveModal.js'
import type { CommandLineStatus } from '../../platform/global.js'

const folderOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')))

function noteKey(status: CommandLineStatus | null): string | null {
  if (!status) return null
  if (!status.available) return 'developerSettings.commandLine.unavailable'
  if (status.state === 'foreign') return 'developerSettings.commandLine.foreign'
  if (status.state === 'broken') return 'developerSettings.commandLine.broken'
  if (status.state === 'other') return 'developerSettings.commandLine.other'
  if (status.state === 'on' && !status.onPath) return 'developerSettings.commandLine.notOnPath'
  return null
}

export default function CommandLineCard() {
  const { t } = useTranslation()
  const runAction = useRunAction()
  const { status, changing, set } = useCommandLineInstall()
  const [askTakeOver, setAskTakeOver] = useState(false)

  const change = async (on: boolean, takeOver = false) => {
    const { ok, code } = await set(on, { takeOver, prompt: t('developerSettings.commandLine.adminPrompt') })
    if (code === 'other') setAskTakeOver(true)
    else if (!ok && code === 'failed') throw new Error('the command line was not changed')
  }
  const run = (on: boolean, takeOver = false) => runAction(() => change(on, takeOver), 'developerSettings.commandLine.failed')

  if (status?.kind === 'alias' && status.available) {
    return (
      <div className={ROW_GROUP}>
        <ActionRow
          label={t('developerSettings.commandLine.alias')}
          desc={t(status.state === 'on' ? 'developerSettings.commandLine.aliasOn' : 'developerSettings.commandLine.aliasOff')}
          onClick={() => run(true)}
        />
      </div>
    )
  }

  const note = noteKey(status)
  const path = status?.path ?? ''
  return (
    <div className={ROW_GROUP}>
      <Toggle
        label={t('developerSettings.commandLine.install')}
        description={t(status?.kind === 'copy' ? 'developerSettings.commandLine.copyDesc' : 'developerSettings.commandLine.linkDesc')}
        note={note ? t(note, { path, folder: folderOf(path) }) : undefined}
        checked={status?.state === 'on'}
        disabled={!status?.available || status.state === 'foreign'}
        locked={changing}
        onChange={(on) => run(on)}
      />
      <ConfirmDestructiveModal
        isOpen={askTakeOver}
        title={t('developerSettings.commandLine.takeOverTitle')}
        body={t('developerSettings.commandLine.takeOverBody')}
        confirmLabel={t('developerSettings.commandLine.takeOverConfirm')}
        onClose={() => setAskTakeOver(false)}
        onConfirm={() => {
          setAskTakeOver(false)
          run(true, true)
        }}
      />
    </div>
  )
}
