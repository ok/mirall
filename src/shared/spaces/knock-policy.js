// How a join request ("knock") is answered. A knock arrives from a peer that is still pending on
// its own side, so it may be a first request, a reconnect, or a replay of one we already settled.
//
// Split in two because resolving the invite is NOT a pure read — an expired invite is revoked as a
// side effect — so a knock the records already settle must be answered without ever looking one
// up. Reading the invite first would revoke a link behind a peer we were about to re-grant.

import { reconnectGrantAllowed } from './membership/fold.js'
import { DENY_OUTCOME } from '../contract/deny-outcome.js'
/** @import { DENY_OUTCOMES } from '../contract/deny-outcome.js' */

// Verdicts the records settle on their own, before any invite is read.
// `null` means the invite has to be resolved to decide.
export function knockSettledByRecords({ selfPending, isMember, hadLeft, isApproved, isRemoved = false }) {
  // We hold no content key ourselves, so we can neither grant nor meaningfully approve.
  if (selfPending) return 'ignore'
  // An owner removed this peer: no standing record lets it back in, only an owner's answer.
  if (isRemoved) return null
  // Still a member with no leave observed: re-grant idempotently. A peer we saw leave falls
  // through to fresh approval instead.
  if (reconnectGrantAllowed(isMember, hadLeft)) return 'regrant'
  // Approved but never confirmed — the joiner's grant frame was undeliverable, so it re-knocks on
  // every reconnect. Re-issue before the invite is consulted: the original link may be spent by
  // now and must not re-deny someone already approved.
  if (isApproved && !hadLeft) return 'regrant'
  return null
}

// The verdict once the invite (if any) has been resolved. `inviteVerdict` is classifyInvite's
// answer, or null when the knock carried no invite id.
export function knockInviteVerdict({ inviteVerdict, hasInviteRecord, hadLeft, isDenied, isRemoved = false, selfIsOwner = false }) {
  // The replicated record is authoritative, so a stripped or forged expiry hint cannot bypass it.
  if (inviteVerdict === 'expired') return 'deny-expired'
  // A removed peer comes back only by an owner's answer: no link admits it by itself, an owner
  // reviews its request, and everyone else carries the request to the owners without showing it.
  if (isRemoved) {
    if (isDenied && !hasInviteRecord) return 'deny-replay'
    return selfIsOwner ? 'review' : 'carry'
  }
  if (inviteVerdict === 'auto') return 'auto-approve'
  // Denied while offline: the tombstone converged among members but the joiner never got the live
  // frame, so it is stuck pending and re-knocks. Re-send the deny so it can discard the space —
  // unless a still-valid reviewable invite backs this knock, which means the door was re-opened.
  if (isDenied && !hadLeft && !hasInviteRecord) return 'deny-replay'
  return 'review'
}

// Who may hand a pending joiner the space key. The invite's inviter or the creator it names are
// recognised at once; anyone else only once the member set rooted at that creator holds them. An
// invite that names no creator (a space from before the root existed) and an older granter that
// names no key leave no member set to check against.
/**
 * @param {{ granterKey: string | null, inviteOwner: string | null, creatorKey: string | null }} facts
 * @returns {'accept' | 'check-fold'}
 */
export function granterVerdict({ granterKey, inviteOwner, creatorKey }) {
  if (granterKey === null || !creatorKey) return 'accept'
  if (granterKey === inviteOwner || granterKey === creatorKey) return 'accept'
  return 'check-fold'
}

// Who may withdraw a pending joiner's request: the joiner itself, or a member clearing the banner
// after its own deny. A frame that names no sender is honoured only until enforcement is on.
/**
 * @param {{ senderKey: string | null, joinerKey: string, senderIsMember: boolean, enforce: boolean }} facts
 * @returns {'accept' | 'accept-unbound' | 'reject'}
 */
export function cancelVerdict({ senderKey, joinerKey, senderIsMember, enforce }) {
  if (senderKey === null) return enforce ? 'reject' : 'accept-unbound'
  return senderKey === joinerKey || senderIsMember ? 'accept' : 'reject'
}

// Who may turn down our pending request: the deciders granterVerdict recognises, except that with no
// creator named nobody but the inviter counts. A wrong grant is harmless without the sealed key; a
// wrong deny throws the request away. Until enforcement is on, any other deny is honoured unvetted:
// a member on an older release names no sender and lends no approval chain to vet it against.
/**
 * @param {{ denierKey: string | null, inviteOwner: string | null, creatorKey: string | null, enforce: boolean }} facts
 * @returns {'accept' | 'accept-unvetted' | 'check-fold' | 'reject'}
 */
export function denierVerdict({ denierKey, inviteOwner, creatorKey, enforce }) {
  if (denierKey !== null && (denierKey === inviteOwner || denierKey === creatorKey)) return 'accept'
  if (!enforce) return 'accept-unvetted'
  return denierKey !== null && creatorKey ? 'check-fold' : 'reject'
}

export const ASK_PEERS = 'ask-peers'

// What a member's Deny does (the rule behind ALREADY_APPROVED: contract/deny-outcome.js). Local
// facts first — the knock gate's own verdict, then a recent answer for the same joiner — and the
// co-members' bees only once a request is known to be open, so a click on a stale row never waits
// on an offline peer. `vouched` is undefined until the peers were asked; the caller asks, re-reads
// the local facts (the read can take the whole admission budget) and decides again.
/**
 * @typedef {{ isMember: boolean, hadLeft: boolean, isApproved: boolean, recentlyApproved: boolean, hasOpenRequest: boolean }} DenyFacts
 * @typedef {(typeof DENY_OUTCOMES)[number]} DenyOutcome
 */
/**
 * @overload
 * @param {DenyFacts & { vouched: boolean }} facts
 * @returns {DenyOutcome}
 */
/**
 * @overload
 * @param {DenyFacts & { vouched?: undefined }} facts
 * @returns {DenyOutcome | typeof ASK_PEERS}
 */
/**
 * @param {DenyFacts & { vouched?: boolean }} facts
 * @returns {DenyOutcome | typeof ASK_PEERS}
 */
export function denyVerdict({ isMember, hadLeft, isApproved, recentlyApproved, hasOpenRequest, vouched }) {
  if (knockSettledByRecords({ selfPending: false, isMember, hadLeft, isApproved }) === 'regrant') return DENY_OUTCOME.ALREADY_APPROVED
  if (recentlyApproved) return DENY_OUTCOME.ALREADY_APPROVED
  if (!hasOpenRequest) return DENY_OUTCOME.NOT_APPLICABLE
  if (vouched === undefined) return ASK_PEERS
  if (vouched && !hadLeft) return DENY_OUTCOME.ALREADY_APPROVED
  return DENY_OUTCOME.DENIED
}
