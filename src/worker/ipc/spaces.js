// @ts-check
// Spaces: create, join, invite, update, and the per-space reads the renderer polls. space:leave
// is its own module — its teardown order is shared with boot's interrupted-leave pass.

/** @import { WorkerIpc } from '../../shared/core/ipc.js' */
/** @import { Logger } from '../../shared/core/logger.js' */
/** @import { FolderChooser } from '../download-folder-push.js' */
import { AppError } from '../../shared/core/errors.js'
import { tipHint, TIP_HINT } from '../../shared/tips/tip-hints.js'
import { AUTO_ADMIT_DEFAULT_MS } from '../../shared/contract/limits.js'
import { CODES } from '../../shared/contract/errors.js'
import { joiningOf } from '../../shared/spaces/participation.js'
import { TARGET_KIND } from '../../shared/contract/audit-kinds.js'
import { encodeInvite, decodeInvite } from '../../shared/contract/invite-envelope.js'
import { getProfile, getLocalPublicKeyHex, markInvite, mintInviteId, markOwnMembership } from '../../shared/spaces/profile.js'
import {
  getSpace,
  mutateSpace,
  updateSpace,
  toggleFavorite,
  isLegacySpace,
  LEGACY_SPACE_MESSAGE,
} from '../../shared/spaces/space.js'
import { createSpace, joinSpace } from '../../shared/spaces/space-lifecycle.js'
import { clearPendingLeave } from '../../shared/spaces/leave-records.js'
import { getConnectedPeers } from '../../shared/network/presence-leases.js'
import { joinSpaceTopic } from '../../shared/network/space-topics.js'
import { peersInSpace } from '../../shared/network/swarm-registries.js'
import { isRelayedSocket } from '../../shared/network/relayed-connections.js'
import { socketsOf } from '../../shared/network/member-sockets.js'
import { memberReach } from '../../shared/network/member-reach.js'
import {
  isSpaceLeaving,
  hasPendingLeave,
  unregisterPendingLeave,
  leavePendingLeaveTopic,
} from '../../shared/network/leave-protocol.js'
import { listMirrorsForShare, listMirrorsForSpace } from '../../shared/folders/mirror-registry.js'
import { setSpaceDownloadRoot } from '../../shared/core/paths.js'
import { record } from '../../shared/audit/audit-log.js'
import { selfActor, targetRef } from '../../shared/audit/audit-record.js'
import { spaceRefOf } from '../audit-refs.js'
import { fullRoster, stripWorkerFields, slimSpaces } from '../space-projection.js'

import { openMemberView } from '../../shared/spaces/member-registry.js'
import { dropRemovedNotice } from '../../shared/spaces/removed-notice.js'
import { assertProfileWritable, profileWritesPaused } from '../../shared/core/restore-guard.js'

// Joining a space this device does not hold is coming back to it. A notice that an owner removed us
// from it has been answered by asking again. And when it is the creator coming back to its own, what
// the members who stood in as owners did is kept once the space's records are read (membership.js,
// keepStandIns).
/** @param {{ spaceId: string, creatorKey?: string }} space */
async function noteComingBack(space) {
  await dropRemovedNotice(space.spaceId)
  if (!space.creatorKey || space.creatorKey !== getLocalPublicKeyHex()) return
  await mutateSpace(space.spaceId, (s) => ({ ...s, keepStandIns: true }))
}

/** @param {WorkerIpc} ipc @param {{ log: Logger, chooseFolder: FolderChooser }} deps */
export function registerSpaces(ipc, { log, chooseFolder }) {
  ipc.handle('spaces:list', async () => slimSpaces(await getProfile()))

  ipc.handle('space:members', async (msg) => {
    const space = await getSpace(msg.spaceId)
    if (!space || space.leaving) return []
    return fullRoster(space, await getProfile()).map(stripWorkerFields)
  })
  ipc.handle('space:mirrors', async (msg) => {
    const mirrors = msg.shareId
      ? await listMirrorsForShare(msg.spaceId, msg.shareId)
      : await listMirrorsForSpace(msg.spaceId)
    return mirrors.map((m) => ({ mirrorer: m.mirrorer, shareId: m.shareId, state: m.state, mountedAt: m.mountedAt, updatedAt: Number.isFinite(m.ts) ? m.ts : null }))
  })
  ipc.handle('space:create', async (msg) => {
    assertProfileWritable()
    log.info('creating space:', msg.name)
    const space = await createSpace(msg.name, msg.icon ?? undefined)
    setSpaceDownloadRoot(space.spaceId, space.downloadFolder)
    await markOwnMembership(space.spaceId, { refresh: true, joining: joiningOf(space.spaceId, space) })
    await joinSpaceTopic(space.spaceId)
    await openMemberView(space.spaceId)   // the creator's own space derives its membership too
    log.info('space created:', space.spaceId)
    record('space.created', {
      actor: selfActor(),
      space: spaceRefOf(space),
      target: targetRef(TARGET_KIND.SPACE, space.spaceId, space.name),
    })
    return space
  })
  // Block a rejoin until a concurrent leave of the same space has fully torn down (the leaving flag
  // clears only after the space record and own catalog are purged), so the rejoin sees no stale
  // record and mints a fresh driveSuffix instead of resurrecting the just-purged deterministic keys.
  /** @param {string} spaceId @param {number} [capMs] */
  async function awaitSpaceLeaveSettled(spaceId, capMs = 15000) {
    if (!isSpaceLeaving(spaceId)) return true
    log.info('join: waiting for in-progress leave to settle:', spaceId)
    const start = Date.now()
    while (isSpaceLeaving(spaceId) && Date.now() - start < capMs) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return !isSpaceLeaving(spaceId)
  }
  ipc.handle('space:join', async (msg) => {
    const decoded = decodeInvite(msg.inviteCode)
    if (!decoded) {
      throw new AppError(CODES.INVITE_INVALID, 'Invalid invite code')
    }
    // A v0 code carries only the topic; everything else on an invite comes from the v1 envelope.
    const envelope = decoded.v === 1 ? decoded : null
    // Soft pre-check for instant feedback. `x` is a strippable hint, so allow 60s for clock skew;
    // the minting member's record is the authority on the handshake.
    if (envelope?.expiresAt && envelope.expiresAt + 60_000 < Date.now()) {
      throw new AppError(CODES.INVITE_EXPIRED, 'This invite link has expired')
    }
    const name = (typeof msg.name === 'string' && msg.name.trim()) || envelope?.name || 'Shared Space'
    // Rejoining a space we just left: wait for the leave teardown to settle. While it runs the
    // space record still holds the old driveSuffix, and joinSpace would reuse it — resurrecting the
    // deterministic catalog key and forking replication against the blocks co-members still hold
    // (the INVALID_OPERATION "Nodes is out of bounds" reconnect loop). Once leaving clears, the
    // record is gone, so the rejoin mints a fresh suffix → a new participation and a fork-free
    // catalog. If the teardown is still running past the cap, refuse the join rather than fork —
    // the user retries.
    if (!(await awaitSpaceLeaveSettled(decoded.topic.slice(0, 16)))) {
      throw new AppError(CODES.LEAVE_IN_PROGRESS, 'A leave of this space is still finishing — try joining again in a moment')
    }
    const rejoinSpaceId = decoded.topic.slice(0, 16)
    const comingBack = !(await getSpace(rejoinSpaceId))
    log.info('joining space', decoded.v === 1 ? '(envelope)' : '(legacy)')
    const { inviteId, creator, owner, ownerName } = envelope ?? {}
    const space = await joinSpace(decoded.topic, name, msg.icon ?? undefined, { inviteId, creator, owner, ownerName })
    setSpaceDownloadRoot(space.spaceId, space.downloadFolder)
    // A restored profile records the membership once it has caught up: the next boot's backfill, which
    // the flag tells to stamp it newer than any tombstone co-members hold.
    if (profileWritesPaused()) await mutateSpace(space.spaceId, (s) => ({ ...s, membershipRefresh: true }))
    else await markOwnMembership(space.spaceId, { refresh: true, joining: joiningOf(space.spaceId, space) })
    if (comingBack) await noteComingBack(space)
    // A genuine rejoin supersedes any pending outbound leave: the fresh member/<S> record (strictly
    // newer ts) outranks the old tombstone on co-members, so retire the marker + its replay topic.
    // Guard on an ACTIVE marker (never touch the shared topic maps otherwise — re-pasting an invite
    // for a space we already belong to reaches here with no marker, and an unguarded
    // leavePendingLeaveTopic would tear down that LIVE space's topic), and only after the rejoin is
    // durable so a joinSpace failure can't drop a still-needed replay. joinSpaceTopic below re-joins.
    if (hasPendingLeave(rejoinSpaceId)) {
      unregisterPendingLeave(rejoinSpaceId)
      await clearPendingLeave(rejoinSpaceId)
      await leavePendingLeaveTopic(rejoinSpaceId)
    }
    await joinSpaceTopic(space.spaceId)
    await openMemberView(space.spaceId)   // no-op while pending; opens on re-join of an approved space
    log.info('space joined:', space.spaceId)
    record('space.joined', {
      actor: selfActor(),
      space: spaceRefOf(space),
      target: targetRef(TARGET_KIND.SPACE, space.spaceId, space.name),
      subject: { inviteId: envelope?.inviteId || null, autoAdmit: !!envelope?.autoAdmit },
    })
    return space
  })
  ipc.handle('space:invite', async (msg) => {
    assertProfileWritable()
    const space = await getSpace(msg.spaceId)
    // Throw rather than return null: a null resolves as success and the modal re-enables its button
    // with no code and no reason on screen.
    if (!space?.topic) throw new AppError(CODES.SPACE_NOT_FOUND, 'Space not found')
    // Hard block: a member-only capability. While pending we hold no content key, so
    // any invite we minted could never confer read access (the redeemer would stall
    // pending exactly as we do) — but it WOULD leak the space topic to outsiders. Refuse
    // at the data layer, not just in the UI, so membership is enforced where it's authored.
    if (space.status === 'pending') {
      throw new AppError(CODES.NOT_A_MEMBER, 'Cannot invite to a space you have not joined')
    }
    // We hold no SCK for a pre-encryption space, so nobody redeeming this link could ever be
    // approved — the joiner would mint a v2 pending record (legacy on OUR side, not theirs) and
    // wait forever with no way to learn why.
    if (isLegacySpace(space)) throw new AppError(CODES.SPACE_UNSUPPORTED, LEGACY_SPACE_MESSAGE)
    // Embed our identity so the joiner can show us as an offline member before we
    // first connect. Display name is a snapshot at invite time; the handshake later
    // corrects it if we've since renamed.
    const profile = await getProfile()
    // Mint a replicated per-link record when the caller asks for auto-approve OR an expiry. A bare
    // call (no opts) stays record-less: a plain manual, never-expiring invite.
    const ttlMs = msg.expiresInMs != null && Number.isInteger(msg.expiresInMs) ? msg.expiresInMs : msg.autoAdmit ? AUTO_ADMIT_DEFAULT_MS : null
    let inviteId, expiresAt
    if (msg.autoAdmit || ttlMs !== null) {
      inviteId = mintInviteId()
      expiresAt = ttlMs !== null ? Date.now() + ttlMs : null
      await markInvite(space.spaceId, inviteId, { autoApprove: !!msg.autoAdmit, expiresAt })
      record('invite.minted', {
        actor: selfActor(),
        space: spaceRefOf(space),
        target: targetRef(TARGET_KIND.INVITE, inviteId, null),
        subject: { autoAdmit: !!msg.autoAdmit, expiresAt },
      })
    }
    tipHint(TIP_HINT.INVITED, { spaceId: space.spaceId, autoAdmit: !!msg.autoAdmit })
    return encodeInvite({
      topic: space.topic,
      name: space.name,
      owner: profile?.personKey,
      ownerName: profile?.displayName,
      // The OR-Set root (whoever created the space), so every joiner — and every member
      // who re-shares this invite — seeds its membership fold from the same peer. Distinct
      // from `owner` above, which is us (the inviter). Absent on pre-creatorKey joined
      // spaces; the fold's transition fallback covers those.
      creator: space.creatorKey,
      schemaVersion: 2,
      autoAdmit: !!(inviteId && msg.autoAdmit),
      inviteId,
      expiresAt,
    })
  })

  ipc.handle('members:online', async (msg) => {
    // Include self: the local peer never leases itself in presence, and every consumer
    // wants "who is reachable INCLUDING me".
    const me = getLocalPublicKeyHex()
    const peers = getConnectedPeers(msg.spaceId)
    return me ? [me, ...peers] : [...peers]
  })

  // The path per connected member, folded over both planes. Self is never here: there is no socket
  // to oneself.
  ipc.handle('members:reach', async (msg) => ({
    members: memberReach(socketsPerMember(msg.spaceId), isRelayedSocket),
  }))

  // The folder is checked before anything is written and committed after the rename, so the move
  // every client hears already carries the new name. A folder pick alone renames nothing.
  ipc.handle('space:update', async (msg) => {
    const space = await getSpace(msg.spaceId)
    if (space?.status === 'pending') return null
    log.info('updating space:', msg.spaceId)
    const folder = await chooseFolder.validate(msg.downloadFolder)
    const updated = await updateSpace(msg.spaceId, msg.name, msg.icon)
    if (!updated) return null
    if (updated.name !== space?.name || updated.icon !== space?.icon) {
      record('space.updated', {
        actor: selfActor(),
        space: spaceRefOf(updated),
        target: targetRef(TARGET_KIND.SPACE, msg.spaceId, updated.name),
        subject: { previousName: space?.name ?? null },
      })
    }
    if (!folder) return updated
    const { spaceChanged } = await chooseFolder.commit(msg.spaceId, folder)
    if (spaceChanged) tipHint(TIP_HINT.DOWNLOAD_FOLDER_SET)
    return spaceChanged ? { ...updated, downloadFolder: folder } : updated
  })
  ipc.handle('space:toggle-favorite', async (msg) => {
    return await toggleFavorite(msg.spaceId)
  })
}

/** @param {string} spaceId @returns {Generator<[string, object[]]>} */
function* socketsPerMember(spaceId) {
  for (const [personKey, peer] of peersInSpace(spaceId)) yield [personKey, socketsOf(personKey, peer)]
}
