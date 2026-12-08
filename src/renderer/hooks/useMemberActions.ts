// What an owner can do with the members of one space, for the space screen: the roles read, the row
// menu's handler, and the two actions its dialogs confirm.
import { useTranslation } from 'react-i18next'
import { useMemberRoles } from './useMemberRoles.js'
import { useSpaces } from './useSpaces.js'
import { useRunAction } from './useRunAction.js'
import { useToast } from '../components/toast/ToastProvider.js'
import type { MemberAction } from '../model/member-actions.js'
import type { SpaceDialog } from '../components/modals/SpaceDialogs.js'
import type { SpaceMember } from '../types/types.js'

interface MemberActionsInput {
  spaceId: string
  spaceName: string
  selfKey: string | null
  /** While a restore is being confirmed nothing is written, so the row menus are not offered. */
  writeHeld: boolean
  openDialog: (dialog: SpaceDialog) => void
}

export function useMemberActions({ spaceId, spaceName, selfKey, writeHeld, openDialog }: MemberActionsInput) {
  const { t } = useTranslation()
  const toast = useToast()
  const runAction = useRunAction()
  const roles = useMemberRoles(spaceId)
  const { removeMember, setMemberRole } = useSpaces()

  // Making someone an owner or a member acts at once: it takes nothing away that an owner could not
  // give back. Removing and stepping down ask first.
  function onMemberAction(action: MemberAction, member: SpaceMember) {
    if (action === 'remove') return openDialog({ kind: 'remove-member', member })
    if (action === 'step-down') return openDialog({ kind: 'step-down' })
    const owner = action === 'make-owner'
    runAction(async () => {
      await setMemberRole(spaceId, member.publicKey, owner)
      toast.success(t(owner ? 'member.nowOwner' : 'member.nowMember', { name: member.displayName || t('member.unknown'), space: spaceName }))
    })
  }

  return {
    roles,
    leaveBlocked: roles?.leave?.block === 'last-owner',
    membership: { roles, selfKey, onMemberAction: writeHeld ? undefined : onMemberAction },
    onRemoveMember: (publicKey: string) => removeMember(spaceId, publicKey),
    onStepDown: async () => { if (selfKey) await setMemberRole(spaceId, selfKey, false) },
  }
}
