import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useRunAction } from '../../hooks/useRunAction.js'
import { useToast } from '../toast/ToastProvider.js'
import ConfirmDestructiveModal from './ConfirmDestructiveModal.js'
import Callout from '../primitives/Callout.js'

interface RemoveMemberModalProps {
  isOpen: boolean
  memberName: string
  spaceName: string
  memberCount: number
  /** Members on a version that does not apply removals. The amber notice shows only while there are any. */
  notEnforcing: number
  onClose: () => void
  onRemove: () => Promise<void>
}

export default function RemoveMemberModal({ isOpen, memberName, spaceName, memberCount, notEnforcing, onClose, onRemove }: RemoveMemberModalProps) {
  const { t } = useTranslation()
  const toast = useToast()
  const runAction = useRunAction()
  const [removing, setRemoving] = useState(false)

  // A rejection is reported and the dialog returns to its confirm step, where it can be retried.
  function handleRemove() {
    if (removing) return
    setRemoving(true)
    runAction(async () => {
      try {
        await onRemove()
        toast.success(t('member.wasRemoved', { name: memberName, space: spaceName }))
        onClose()
      } finally {
        setRemoving(false)
      }
    })
  }

  return (
    <ConfirmDestructiveModal
      isOpen={isOpen}
      title={t('removeMember.titleConfirm', { name: memberName })}
      body={t('removeMember.body', { name: memberName, space: spaceName })}
      confirmLabel={removing ? t('removeMember.removing') : t('removeMember.action')}
      busy={removing}
      onClose={onClose}
      onConfirm={handleRemove}
    >
      <Callout tone="note" title={t('removeMember.noteTitle')}>{t('removeMember.note', { name: memberName })}</Callout>
      {notEnforcing > 0 && (
        <Callout tone="warning">{t('removeMember.olderVersions', { count: notEnforcing, total: memberCount, name: memberName })}</Callout>
      )}
    </ConfirmDestructiveModal>
  )
}
