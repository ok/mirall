// Everything owned-folder:mount does once the share exists and the path has been validated.
// Takes the validation result rather than the raw path so the composed create-and-mount, which
// has to validate before the share exists, does not run it twice. The entry builds one of these
// and hands it to both callers, so the two paths cannot drift.

import { daemonPaths } from '../shared/contract/paths.js'
import { AppError } from '../shared/core/errors.js'
import { CODES } from '../shared/contract/errors.js'
import { MOUNT_STATUS } from '../shared/contract/statuses.js'
import { TARGET_KIND } from '../shared/contract/audit-kinds.js'
import { getSpace } from '../shared/spaces/space.js'
import { DEFAULT_IGNORE } from '../shared/folders/path-keys.js'
import { countFolderFiles } from '../shared/folders/owned-folders.js'
import { runPublishPass } from '../shared/folders/owned-pass.js'
import { exceedsShareFileLimit, shareFileLimitMessage } from '../shared/folders/share-limits.js'
import { mountRootAvailable } from '../shared/folders/publish-service.js'
import { volumeRootOf } from '../shared/folders/volume-root.js'
import { createOwnedMount } from '../shared/folders/mount-store.js'
import { record } from '../shared/audit/audit-log.js'
import { selfActor, targetRef } from '../shared/audit/audit-record.js'
import { spaceRefOf } from './audit-refs.js'
import { shareLabel } from '../shared/shares/share-label.js'
// What the first scan left out, as the flat numbers an Activity Log entry carries. An entry for a
// folder that is shared whole carries none of them.
/** @param {LeftOut | undefined} leftOut */
function leftOutSubject(leftOut) {
  if (!leftOut) return {}
  const total = leftOut.links + leftOut.special + leftOut.unreadable + leftOut.names
  if (total === 0) return {}
  return { leftOut: total, leftOutLinks: leftOut.links, leftOutSpecial: leftOut.special, leftOutUnreadable: leftOut.unreadable, leftOutNames: leftOut.names }
}

/** @import { WorkerIpc } from '../shared/core/ipc.js' */
/** @import { MountsRuntime } from './mounts-runtime.js' */
/** @import { LeftOut, Share, MountValidationResult, OwnedMountResult } from '../shared/contract/responses.js' */

/** @typedef {ReturnType<typeof createOwnedMounter>} OwnedMounter */

/** @param {{ ipc: WorkerIpc, mounts: MountsRuntime }} deps */
export function createOwnedMounter({ ipc, mounts }) {
  /**
   * @param {{ spaceId: string, share: Share, validated: Omit<MountValidationResult, 'host'>, ignore?: readonly string[] | null }} args
   * @returns {Promise<OwnedMountResult>}
   */
  return async function mountOwnedShare({ spaceId, share, validated, ignore: requestedIgnore }) {
    const shareId = share.id
    const { mountPath, advisories } = validated
    const ignore = requestedIgnore && requestedIgnore.length > 0 ? requestedIgnore : DEFAULT_IGNORE

    // The admission gate. This is the CREATE path (the renderer's add-folder wizard is its only
    // caller) — relocate, the periodic reconcile and the watcher's publishAdd are deliberately NOT
    // gated, so a share that grows past the limit does not break on restart: it keeps the files it
    // shares up to date and holds new ones back until it is under the limit again (owned-room.js).
    // The modal blocks first; this is the authoritative check.
    const fileCount = await countFolderFiles(mountPath, ignore)
    if (exceedsShareFileLimit(fileCount)) {
      throw new AppError(CODES.SHARE_FILE_LIMIT, shareFileLimitMessage(fileCount))
    }

    const mount = {
      spaceId,
      shareId,
      mountPath,
      volumeRoot: volumeRootOf(mountPath),
      ignore,
      createdAt: Date.now(),
    }
    await createOwnedMount(mount)
    // Seed the probe baseline so the first mount-point tick doesn't read this brand-new mount as a
    // gone→present transition (which would otherwise run against an unseeded key).
    mounts.lastMountPointStatus.set('owned-folder:' + shareId, mountRootAvailable(mountPath))
    await mounts.recordActivity(spaceId, shareId, MOUNT_STATUS.SCANNING)

    mounts.watchOwned(shareId, mountPath, ignore)

    mounts.settleScanStatus(runPublishPass(spaceId, shareId, mountPath, ignore), spaceId, shareId)
      .then(async (result) => {
        // Cancelled mid-index: whoever cancelled (delete, relocate, leave, pause) owns the
        // follow-up; re-arming the reconcile here would resurrect it for a share that is gone.
        if (result?.cancelled) return
        if (result && !result.skipped) ipc.emit('event:owned-folder-scan-completed', { spaceId, shareId, ...result })
        // One row for the deliberate act, carrying the totals from the initial scan. The recurring
        // reconcile deliberately records nothing — it is machine churn, not a user action.
        record('share.mounted', {
          actor: selfActor(),
          space: spaceRefOf(await getSpace(spaceId)),
          target: targetRef(TARGET_KIND.SHARE, shareId, shareLabel(share)),
          subject: { fileCount: result?.totalOnDisk ?? null, uploaded: result?.uploaded ?? null, mountPath, ...leftOutSubject(result?.leftOut) },
        })
        mounts.schedulePeriodicReconcile(spaceId, shareId, mountPath, ignore)
      })

    return { mount: daemonPaths(mount), advisories }
  }
}
