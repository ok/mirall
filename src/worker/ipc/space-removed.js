// @ts-check
// The removed member's own side of a removal. When an owner removes this device's person, the app
// stops syncing the space and takes it off the device as a leave does, but says nothing to the
// members (they already hold us as gone) and keeps a notice of who removed us until it was seen.
/** @import { WorkerIpc } from '../../shared/core/ipc.js' */
/** @import { Logger } from '../../shared/core/logger.js' */
/** @import { StoredSpace } from '../../shared/spaces/space.js' */
/** @import { NamedRemoval } from '../../shared/spaces/membership/removal-notice.js' */
import { TARGET_KIND } from '../../shared/contract/audit-kinds.js'
import { record } from '../../shared/audit/audit-log.js'
import { targetRef } from '../../shared/audit/audit-record.js'
import { errorMessage } from '../../shared/core/errors.js'
import { profileHeld } from '../../shared/core/restore-hold.js'
import { isSpaceLeaving, markSpaceLeaving, unmarkSpaceLeaving } from '../../shared/network/leave-protocol.js'
import { rosterEntryOf } from '../../shared/spaces/membership/read.js'
import { removalStands } from '../../shared/spaces/membership/removal-notice.js'
import { requireLocalPublicKeyHex } from '../../shared/spaces/profile.js'
import { dropRemovedNotice, listRemovedNotices, putRemovedNotice } from '../../shared/spaces/removed-notice.js'
import { getSpace } from '../../shared/spaces/space.js'
import { peerActorIn, spaceRefOf } from '../audit-refs.js'

/** @type {{ ipc: WorkerIpc, log: Logger, tearDownRemovedSpace: (spaceId: string, held: StoredSpace | null) => Promise<void> } | null} */
let bound = null

// A removal learned while the worker is still starting: a fold can settle before the handlers are
// registered. Applied at registration.
/** @type {Map<string, OwnRemoval>} */
const early = new Map()

/**
 * What this device knows of its own removal: who removed us and which removals stand, as our own
 * records name them, and what those records say of the owners.
 * @typedef {{ by: string | null, removals: readonly { by: string, seq: number | null }[],
 *   roles?: { owners?: Set<string>, removed?: Set<string>, seniority?: readonly string[], creatorKey?: string | null, steppedDown?: Map<string, number> } | null }} OwnRemoval
 */

/** @param {StoredSpace} space @param {OwnRemoval} removal */
function stands(space, { by, removals, roles }) {
  const named = /** @type {NamedRemoval[]} */ (removals.filter((r) => typeof r.seq === 'number'))
  return removalStands({
    named,
    liftedOver: space.readmittedOver ?? [],
    by,
    selfKey: requireLocalPublicKeyHex(),
    owners: roles?.owners ?? null,
    removed: roles?.removed ?? null,
    seniority: roles?.seniority ?? null,
    creatorKey: space.creatorKey ?? roles?.creatorKey ?? null,
    steppedDown: roles?.steppedDown ?? null,
  })
}

// Called from the fold, which may say so more than once.
/** @param {string} spaceId @param {OwnRemoval} removal */
export async function applyOwnRemoval(spaceId, removal) {
  if (!bound) {
    early.set(spaceId, removal)
    return
  }
  if (isSpaceLeaving(spaceId)) return
  // A held profile waits for this space's members to confirm it, and without them it would be
  // released unconfirmed. The next worker opens it released, and its first fold says this again.
  if (profileHeld()) {
    bound.log.info('own removal waits until the restored profile is confirmed:', spaceId)
    return
  }
  const { ipc, log, tearDownRemovedSpace } = bound
  // Claimed before any await, as a leave is: two folds can say so in a row.
  markSpaceLeaving(spaceId)
  let tornDown = false
  try {
    const space = await getSpace(spaceId)
    if (!space || space.status === 'pending' || space.leaving || !removal.by || !stands(space, removal)) return
    const remover = rosterEntryOf(space, removal.by)
    // The notice first: once the space record is gone, nothing else says what happened here.
    await putRemovedNotice(spaceId, {
      name: space.name,
      icon: space.icon ?? null,
      at: Date.now(),
      removedBy: { publicKey: removal.by, displayName: remover?.displayName ?? null, avatar: remover?.avatar ?? null },
    })
    record('space.removed_from', {
      actor: peerActorIn(space, removal.by),
      space: spaceRefOf(space),
      target: targetRef(TARGET_KIND.SPACE, spaceId, space.name),
    })
    log.info('removed from space by', removal.by.slice(0, 12) + '...', '→', spaceId)
    ipc.emit('event:membership-removed', { spaceId })
    tornDown = true
    await tearDownRemovedSpace(spaceId, space)
  } catch (err) {
    log.warn('own removal not applied:', spaceId, errorMessage(err))
  } finally {
    // The teardown clears the mark itself once it has run.
    if (!tornDown) unmarkSpaceLeaving(spaceId)
    else ipc.emit('event:membership-removed', { spaceId })
  }
}

/**
 * @param {WorkerIpc} ipc
 * @param {{ log: Logger, tearDownRemovedSpace: (spaceId: string, held: StoredSpace | null) => Promise<void> }} deps
 */
export function registerSpaceRemoved(ipc, { log, tearDownRemovedSpace }) {
  bound = { ipc, log, tearDownRemovedSpace }
  for (const [spaceId, removal] of early) void applyOwnRemoval(spaceId, removal)
  early.clear()
  ipc.handle('spaces:removed', () => listRemovedNotices())
  // The person has seen the notice: the space leaves their list for good.
  ipc.handle('space:dismiss-removed', async (msg) => {
    await dropRemovedNotice(msg.spaceId)
    return { ok: /** @type {const} */ (true) }
  })
}
