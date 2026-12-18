// What a control a restore may hold needs: whether it is held, and the attributes that say why. The
// reason is spoken from the restore banner's element (or one the caller renders) and shown as the
// native tooltip; a held control stays focusable and ignores activation.
import { useTranslation } from 'react-i18next'
import { useRestoreHold } from './useRestoreHold.js'

export const HELD_REASON_ID = 'restore-held-reason'

export function useHeldControl(held: boolean, reasonId: string = HELD_REASON_ID) {
  const { t } = useTranslation()
  const reason = t(useRestoreHold().twin ? 'twin.heldReason' : 'restore.heldReason')
  return {
    held,
    reason,
    attrs: held ? { ariaDisabled: true, ariaDescribedBy: reasonId, title: reason } : {},
    guard: (fn: () => void) => () => { if (!held) fn() },
  }
}
