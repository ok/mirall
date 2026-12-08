// @ts-check
// Which sentence tells a role another owner changed: to the member concerned, or to an owner about
// someone else, who may have stepped down themselves.

/**
 * @typedef {{ spaceId: string, publicKey: string, displayName?: string | null, self: boolean,
 *   owner: boolean, changedBy: string, changedByName?: string | null }} RoleChangedMessage
 */

/** @param {RoleChangedMessage} msg @returns {string} the i18n key */
export function roleChangeKey(msg) {
  if (msg.self) return msg.owner ? 'member.madeYouOwner' : 'member.madeYouMember'
  if (msg.changedBy === msg.publicKey) return 'member.steppedDownBy'
  return msg.owner ? 'member.madeOwnerBy' : 'member.madeMemberBy'
}
