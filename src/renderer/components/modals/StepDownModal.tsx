import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useRunAction } from '../../hooks/useRunAction.js'
import { useToast } from '../toast/ToastProvider.js'
import ConfirmDestructiveModal from './ConfirmDestructiveModal.js'

interface StepDownModalProps {
  isOpen: boolean
  spaceName: string
  onClose: () => void
  onStepDown: () => Promise<void>
}

// Asked first because the person cannot undo it themselves: only another owner can.
export default function StepDownModal({ isOpen, spaceName, onClose, onStepDown }: StepDownModalProps) {
  const { t } = useTranslation()
  const toast = useToast()
  const runAction = useRunAction()
  const [stepping, setStepping] = useState(false)

  function handleStepDown() {
    if (stepping) return
    setStepping(true)
    runAction(async () => {
      try {
        await onStepDown()
        toast.success(t('member.steppedDown', { space: spaceName }))
        onClose()
      } finally {
        setStepping(false)
      }
    })
  }

  return (
    <ConfirmDestructiveModal
      isOpen={isOpen}
      title={t('stepDownOwner.title')}
      body={t('stepDownOwner.body', { space: spaceName })}
      confirmLabel={stepping ? t('stepDownOwner.stepping') : t('stepDownOwner.action')}
      busy={stepping}
      onClose={onClose}
      onConfirm={handleStepDown}
    />
  )
}
