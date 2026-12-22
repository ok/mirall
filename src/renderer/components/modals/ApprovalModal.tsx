// Review dialog for pending join requests: approve all, approve a selection, or deny individually.
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import ModalFooter from '../layout/ModalFooter.js'
import type { JoinRequest } from '../../types/types.js'
import Modal from '../primitives/Modal.js'
import Avatar from '../primitives/Avatar.js'
import Button from '../primitives/Button.js'
import Checkbox from '../primitives/Checkbox.js'
import IconButton from '../primitives/IconButton.js'
import { useRestoreHold } from '../../hooks/useRestoreHold.js'
import { useHeldControl } from '../../hooks/useHeldControl.js'
import ModalHeader from '../primitives/ModalHeader.js'

interface ApprovalModalProps {
  isOpen: boolean
  requests: JoinRequest[]
  busyKeys: Set<string>
  onApproveMany: (publicKeys: string[]) => void
  onDeny: (publicKey: string) => void
  onClose: () => void
}

export default function ApprovalModal({ isOpen, requests, busyKeys, onApproveMany, onDeny, onClose }: ApprovalModalProps) {
  const { t } = useTranslation()
  const held = useHeldControl(!useRestoreHold().canWriteProfile, 'approval-held-reason')
  const [selected, setSelected] = useState<Set<string>>(new Set())

  // Only requests still listed count: one that was denied or answered elsewhere keeps its tick here.
  const chosen = requests.filter((r) => selected.has(r.publicKey)).map((r) => r.publicKey)

  // Close once every request is resolved (approved or denied) so the dialog never
  // lingers empty.
  useEffect(() => {
    if (isOpen && requests.length === 0) onClose()
  }, [isOpen, requests.length, onClose])

  function toggle(key: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  // A request that comes back after a deny is a new one, so it starts unticked.
  function deny(key: string) {
    if (selected.has(key)) toggle(key)
    onDeny(key)
  }

  // Approve closes rather than waiting, and busyKeys gates Deny alone. The asymmetry is
  // deliberate: approving is the expected outcome and its progress is visible on the space screen
  // the modal closes onto, while a deny is destructive and must not be issued twice. The batch goes
  // out as one call so its outcome can be reported once, rather than as N calls nothing joins back up.
  function approveAll() {
    onApproveMany(requests.map((r) => r.publicKey))
    onClose()
  }

  function approveSelected() {
    onApproveMany(chosen)
    onClose()
  }

  return (
    <Modal isOpen={isOpen} onClose={onClose} onConfirm={chosen.length > 0 && !held.held ? approveSelected : undefined} ariaLabel={t('space.joinRequests')} panelClassName="glass-modal w-full max-w-xl rounded-3xl shadow-2xl shadow-black/30 overflow-hidden relative">
      <ModalHeader
        title={t('space.joinRequests')}
        description={t('space.joinRequestsDesc')}
        descriptionSize="sm"
        onClose={onClose}
      />
      {held.held && <p id="approval-held-reason" className="px-10 pb-4 text-sm text-on-surface-variant">{held.reason}</p>}
      <ul className="px-10 pb-4 space-y-2 max-h-64 overflow-y-auto scrollbar-thin">
        {requests.map((r) => (
          <li key={r.publicKey} className="flex items-center gap-3 rounded-xl bg-surface-container-low p-3">
            <Checkbox
              size="sm"
              checked={selected.has(r.publicKey)}
              onChange={() => toggle(r.publicKey)}
              label={t('space.selectNamed', { name: r.displayName })}
            />
            <Avatar src={r.avatar} displayName={r.displayName} size="md" />
            <div className="flex-1 min-w-0">
              <p className="font-bold text-accent truncate">{r.displayName}</p>
              {r.removedBy && (
                <p className="text-xs text-on-surface-variant">{t('space.removedRequester', { name: r.removedBy.displayName || t('member.unknown') })}</p>
              )}
            </div>
            <IconButton icon="close" disabled={busyKeys.has(r.publicKey) || held.held} onClick={() => deny(r.publicKey)} ariaLabel={t('member.denyNamed', { name: r.displayName })} iconClassName="text-secondary" />
          </li>
        ))}
      </ul>
      <ModalFooter className="px-10 pb-10">
        <Button size="lg" variant="secondary" onClick={held.guard(approveAll)} {...held.attrs}>
          {t('space.approveAll', { count: requests.length })}
        </Button>
        <Button size="lg" variant="primary" disabled={chosen.length === 0} onClick={held.guard(approveSelected)} {...held.attrs}>
          {t('space.approveSelected', { count: chosen.length })}
        </Button>
      </ModalFooter>
    </Modal>
  )
}
