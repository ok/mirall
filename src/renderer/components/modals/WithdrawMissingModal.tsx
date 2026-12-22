import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import ConfirmDestructiveModal from './ConfirmDestructiveModal.js'
import { useRunAction } from '../../hooks/useRunAction.js'

interface WithdrawMissingModalProps {
  isOpen: boolean
  onClose: () => void
  onWithdraw: () => Promise<void>
}

// Stops sharing the files a restored folder has not got back. Mirrors remove their copies with it.
export default function WithdrawMissingModal({ isOpen, onClose, onWithdraw }: WithdrawMissingModalProps) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const runAction = useRunAction()

  function confirm() {
    if (busy) return
    setBusy(true)
    runAction(async () => {
      try {
        await onWithdraw()
        onClose()
      } finally { setBusy(false) }
    })
  }

  return (
    <ConfirmDestructiveModal
      isOpen={isOpen}
      title={t('withdrawMissing.title')}
      body={t('withdrawMissing.body')}
      confirmLabel={busy ? t('withdrawMissing.busy') : t('withdrawMissing.action')}
      busy={busy}
      onClose={onClose}
      onConfirm={confirm}
    />
  )
}
