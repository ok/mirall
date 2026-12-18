// How a space comes to exist for this peer: created here, joined from an invite, materialized
// when the creator's grant arrives, and the approval this peer hands to a joiner.
//
// Every space is SCK-encrypted, so one cannot exist without the master secret its key derives
// from. Production always holds one — main.js refuses to start when secure storage is
// unavailable — so the refusals below are invariants, not user-facing outcomes.
import crypto from 'hypercore-crypto'
import b4a from 'b4a'
import { hasMasterSecret, deriveSpaceContentKey } from '../core/store.js'
import { profileWritesPaused } from '../core/restore-guard.js'
import { backupHint } from '../storage/backup/backup-hints.js'
import { URGENCY } from '../storage/backup/schedule-rules.js'
import { putContentKey } from './space-keys.js'
import { markApproval, clearRequest, getLocalPublicKeyHex, ownRequestJoining } from './profile.js'
import { clearJoinRequest, heardJoining } from './join-requests.js'
import { UNKNOWN_DISPLAY_NAME } from '../contract/limits.js'
import { getNewSpaceDownloadDir } from '../core/paths.js'
import {
  getSpace,
  putSpaceRecord,
  mutateSpace,
  upsertMember,
} from './space.js'
import { announceParticipation, makeDriveSuffix, publishLooseCatalogKey, publishParticipationId } from './participation.js'

export async function createSpace(name, icon = 'folder') {
  const topicHex = b4a.toString(crypto.randomBytes(32), 'hex')
  const spaceId = topicHex.slice(0, 16)
  const driveSuffix = makeDriveSuffix()

  if (!hasMasterSecret()) throw new Error('createSpace: an identity is required to create a space')
  const sck = deriveSpaceContentKey(spaceId)
  await putContentKey(spaceId, sck)

  const space = {
    name,
    icon,
    topic: topicHex,
    created: new Date().toISOString(),
    members: [],
    driveSuffix,
    schemaVersion: 2,
    epoch: 0,
    createdBySelf: true,
    // The created-by-me marker an older release reads; nothing here reads it.
    sckDerivable: true,
    // creatorKey is the root of the membership OR-Set (conflict-free add/remove set)
    // fold. I created this space, so I am its root — stamp myself.
    creatorKey: getLocalPublicKeyHex(),
    downloadFolder: getNewSpaceDownloadDir(),
  }
  // Before the record: a failed profile write then leaves no half-created space behind.
  await publishParticipationId(spaceId, space)
  await putSpaceRecord(spaceId, space)
  // The catalog name derives from the SAVED record, so the loose-catalog key is published only
  // after the put — publishing earlier forks a divergent core.
  await publishLooseCatalogKey(spaceId, space)
  backupHint(URGENCY.URGENT)

  return { spaceId, ...space }
}

export async function joinSpace(topicHex, name = 'Unnamed Space', icon = 'folder', { inviteId, creator, owner, ownerName } = {}) {
  const spaceId = topicHex.slice(0, 16)

  const existing = await getSpace(spaceId)
  if (existing) {
    // A surviving durable `leaving` marker (an interrupted leave whose boot completion failed)
    // must not outlive a rejoin — boot would otherwise resume the leave and silently delete the
    // space the user just rejoined. Rejoining is the user's decision that the leave is off.
    if (existing.leaving) {
      await mutateSpace(spaceId, (space) => {
        const next = { ...space }
        delete next.leaving
        return next
      })
      delete existing.leaving
    }
    // The interrupted leave may already have retracted the id; re-publish it for this participation.
    await announceParticipation(spaceId, existing)
    return existing
  }

  if (!hasMasterSecret()) throw new Error('joinSpace: an identity is required to join a space')

  // The inviter the invite names (envelope `owner`) is shown while we wait so the space is not
  // empty. The name is the invite's unauthenticated claim, so the entry is seeded unverified and the
  // key is kept as `inviteOwner` only so the grant check can recognise them as a granter. Only a
  // record minted here is seeded: re-pasting a link into a space we hold adds no one.
  const inviter = owner && owner !== getLocalPublicKeyHex() ? owner : null
  // Pending until the grant: nothing is announced before the space content key arrives.
  const space = {
    name,
    icon,
    topic: topicHex,
    created: new Date().toISOString(),
    members: inviter ? [{ publicKey: inviter, displayName: ownerName || UNKNOWN_DISPLAY_NAME, avatar: null, unverified: true }] : [],
    driveSuffix: makeDriveSuffix(),
    schemaVersion: 2,
    epoch: 0,
    status: /** @type {'pending'} */ ('pending'),
    downloadFolder: getNewSpaceDownloadDir(),
    ...(inviteId ? { inviteId } : {}),
    // The invite's creator (envelope `c`) is an UNAUTHENTICATED bearer hint —
    // pre-seed it so the waiting view isn't empty, but mark it provisional. onGrant
    // authoritatively pins/corrects it from the authenticated SCK-grant before this space
    // ever folds a member set. Distinct from the pre-seeded inviter (`owner`): the fold
    // must seed from the creator, not whichever member's invite we joined through.
    ...(creator ? { creatorKey: creator, creatorUnverified: true } : {}),
    ...(inviter ? { inviteOwner: inviter } : {}),
  }
  await putSpaceRecord(spaceId, space)
  return { spaceId, ...space, pending: true }
}

// Store the granted key at the epoch the grant named, announce, then flip the space out of the
// pending state. The epoch lands first because the announce publishes it from the record; the flip
// lands last so a failed announce leaves the space pending, where the next grant retries it all.
// A restored profile is read-only until it has caught up, and catching up needs this grant to
// complete, so the announce is left to the next boot's participation backfill.
export async function materializeSpace(spaceId, sck, { epoch = 0 } = {}) {
  await putContentKey(spaceId, sck, { epoch })
  const space = await mutateSpace(spaceId, (s) => ({ ...s, epoch }))
  if (!space) return null
  if (!profileWritesPaused()) {
    await publishParticipationId(spaceId, space)
    await publishLooseCatalogKey(spaceId, space)
  }
  const approved = await mutateSpace(spaceId, (s) => ({ ...s, status: 'approved' }))
  backupHint(URGENCY.URGENT)
  return approved
}

// A member keeps the key of a later epoch beside the ones it holds, so it can read what is published
// under it. Its own epoch stays: its own cores are encrypted under the key of that epoch, and stay
// readable only as long as the record names it.
export async function keepNextEpochKey(spaceId, sck, epoch) {
  await putContentKey(spaceId, sck, { epoch })
}

// The approval names the joining the request was for: the one heard from the joiner itself, else
// the one our receipt of it holds. With neither it names none and stands for any. A caller that
// holds the request passes what it says, which may be that it names no joining.
/** @param {string} spaceId @param {string} joinerKey @param {string | null} [heard] */
export async function recordApproval(spaceId, joinerKey, heard = undefined) {
  const joining = heard !== undefined ? heard : heardJoining(spaceId, joinerKey) ?? await ownRequestJoining(spaceId, joinerKey)
  await markApproval(spaceId, joinerKey, joining)
  await upsertMember(spaceId, { publicKey: joinerKey, status: 'approved' }, { verified: true })
  await clearRequest(spaceId, joinerKey)
  clearJoinRequest(spaceId, joinerKey)
}
