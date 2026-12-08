// What an owner's row menu holds for one member. An action the viewer cannot take stays in the menu
// with its reason: a menu that only left it out would not say why a person cannot be removed.
/** @import { TFunction } from 'i18next' */
/** @import { ActionMenuItemConfig } from '../components/primitives/ActionMenu.js' */
/** @import { MemberActionBlock, SpaceMemberRole } from '../../shared/contract/responses.js' */

/** @typedef {'make-owner' | 'make-member' | 'remove' | 'step-down'} MemberAction */

/**
 * `nameOf` gives the display name of the person a `senior` block names.
 * @typedef {{ row: SpaceMemberRole, isSelf: boolean, nameOf: (publicKey: string) => string, t: TFunction, onAction: (action: MemberAction) => void }} MemberMenuInput
 */

/** @param {MemberActionBlock | null} block @param {'hintSeniorRole' | 'hintSeniorRemove'} key @param {MemberMenuInput} input */
function reason(block, key, { row, nameOf, t }) {
  if (!block) return undefined
  if (block.block === 'senior') return t(`member.${key}`, { name: nameOf(block.by ?? row.publicKey) })
  if (block.block === 'last-owner') return t('member.hintLastOwner')
  return undefined
}

/** @param {MemberMenuInput} input @returns {ActionMenuItemConfig[]} */
export function memberMenuItems(input) {
  const { row, isSelf, t, onAction } = input
  if (isSelf) {
    if (row.role !== 'owner') return []
    return [{
      id: 'step-down',
      label: t('member.stepDown'),
      icon: 'group',
      disabled: !!row.roleChange,
      description: reason(row.roleChange, 'hintSeniorRole', input),
      onAction: () => onAction('step-down'),
    }]
  }
  const toOwner = row.role !== 'owner'
  return [
    {
      id: toOwner ? 'make-owner' : 'make-member',
      label: toOwner ? t('member.makeOwner') : t('member.makeMember'),
      icon: toOwner ? 'shield' : 'group',
      disabled: !!row.roleChange,
      description: reason(row.roleChange, 'hintSeniorRole', input),
      onAction: () => onAction(toOwner ? 'make-owner' : 'make-member'),
    },
    {
      id: 'remove',
      label: t('member.removeFromSpace'),
      icon: 'close',
      variant: 'danger',
      disabled: !!row.removal,
      description: reason(row.removal, 'hintSeniorRemove', input),
      onAction: () => onAction('remove'),
    },
  ]
}
