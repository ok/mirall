// @ts-check
// Folder shares: the record a space advertises, and the read paths over one share's contents.
// Creation is split into a refusal half and a replicating half because the composed
// create-and-mount has to record a durable intent between them.

/** @import { WorkerIpc } from '../../shared/core/ipc.js' */
/** @import { Logger } from '../../shared/core/logger.js' */
/** @import { WorkerRoot } from '../boot.js' */
/** @import { OwnedMounter } from '../owned-mount.js' */
/** @import { StoredShare } from '../../shared/shares/shares.js' */
/** @import { StoredSpace } from '../../shared/spaces/space.js' */
/** @import { FolderChooser } from '../download-folder-push.js' */
import { AppError, errorMessage } from '../../shared/core/errors.js'
import { CODES } from '../../shared/contract/errors.js'
import { SHARE_FILE_CEILING } from '../../shared/contract/limits.js'
import { TARGET_KIND } from '../../shared/contract/audit-kinds.js'
import { getLocalPublicKeyHex, requireLocalPublicKeyHex } from '../../shared/spaces/profile.js'
import { getSpace, getSpaceContentKey, isLegacySpace, LEGACY_SPACE_MESSAGE } from '../../shared/spaces/space.js'
import { publishShare, tombstoneShare, readOwnShares, isValidShareName, generateShareId } from '../../shared/shares/shares.js'
import { shareLabel } from '../../shared/shares/share-label.js'
import { listSharesForSpace } from '../../shared/shares/share-registry.js'
import { NOTHING_UNDER_WAY, consumerFilePath, listOverlayShareFiles, listShareFolder, listShareUnderWay, readShareCatalog } from '../../shared/shares/share-listing.js'
import { listShareChanges } from '../../shared/shares/share-changes.js'
import { resolveSelection } from '../../shared/shares/share-selection.js'
import { readRule } from '../../shared/contract/selection-rule.js'
import { catalogKeyField } from '../../shared/shares/catalog-keys.js'
import { ownCatalogPublish } from '../../shared/shares/own-catalog.js'
import { isServableShare } from '../../shared/transfer/content-mode.js'
import { overlayBackend as backend } from '../../shared/transfer/overlay/index.js'
import { revealTarget } from '../../shared/transfer/reveal.js'
import { pathFromMount } from '../../shared/folders/path-guard.js'
import { isSpaceLeaving } from '../../shared/network/leave-protocol.js'
import { spaceStorageSummary } from '../../shared/storage/space-storage.js'
import { validateMountPath } from '../../shared/folders/mount-validate.js'
import { getOwnedMount, getForeignMount } from '../../shared/folders/mount-store.js'
import { record } from '../../shared/audit/audit-log.js'
import { selfActor, targetRef } from '../../shared/audit/audit-record.js'
import { spaceRefOf } from '../audit-refs.js'
import { assertCatalogWritable, assertProfileWritable } from '../../shared/core/restore-guard.js'
import { emptyListing } from '../../shared/transfer/listing-envelope.js'
import { tipHint, TIP_HINT } from '../../shared/tips/tip-hints.js'
import { ownerFolderMissing } from '../../shared/network/source-availability.js'

// The share record the space would see, with every refusal already made and nothing written down
// yet. Split from the publish below because the composed create-and-mount has to record a durable
// intent naming this share AFTER the last refusal and BEFORE the first replicated write, and the
// share's id does not exist until here.
/** @param {string} spaceId @param {string} name */
async function prepareOwnedShare(spaceId, name) {
  const space = await getSpace(spaceId)
  if (!space) throw new AppError(CODES.SPACE_NOT_FOUND, 'Space not found')
  const trimmed = (name || '').trim()
  if (!isValidShareName(trimmed)) throw new AppError(CODES.SHARE_NAME_INVALID, 'Invalid share name')

  const existingOwn = await readOwnShares(spaceId)
  if (existingOwn.some((s) => s.name === trimmed)) {
    throw new AppError(CODES.SHARE_NAME_COLLISION, 'A folder with this name already exists in this space')
  }

  /** @type {StoredShare} */
  const share = {
    id: generateShareId(),
    type: 'owned-folder',
    name: trimmed,
    owner: requireLocalPublicKeyHex(),
    spaceId,
    createdAt: Date.now(),
  }
  // Overlay is the only content backend: serve straight from the source file (no
  // second copy), advertising into a replicated catalog peers list/fetch from.
  // Stamped at creation (replicates).
  // Before the SCK check below, which would otherwise report a pre-encryption space as one we are
  // merely un-approved for.
  if (isLegacySpace(space)) throw new AppError(CODES.SPACE_UNSUPPORTED, LEGACY_SPACE_MESSAGE)
  // A space's catalog is SCK-encrypted; without the SCK (a pending, not-yet-approved member)
  // we can't open our own catalog to advertise into. Refuse cleanly rather than let ownCatalog
  // throw a raw Error out of the IPC handler.
  if (!getSpaceContentKey(spaceId, space)) {
    throw new AppError(CODES.EOWNERSHIP, 'Cannot share into a space you have not been approved for yet')
  }
  share.contentMode = 'overlay'
  const { keyHex, encrypted, epoch } = await ownCatalogPublish(spaceId, space)
  Object.assign(share, catalogKeyField(keyHex, encrypted, 'catalogKey', epoch))
  return { share, space }
}

// The replicated half: the moment this returns, every co-member's view of our profile bee carries
// the folder.
/** @param {WorkerIpc} ipc @param {StoredSpace} space @param {StoredShare} share */
async function publishOwnedShare(ipc, space, share) {
  await publishShare(space.spaceId, share)
  record('share.created', {
    actor: selfActor(),
    space: spaceRefOf(space),
    target: targetRef(TARGET_KIND.SHARE, share.id, share.name),
  })
  ipc.emit('event:shares-updated', { spaceId: space.spaceId })
}

/** @param {string} spaceId @param {string} ownerKey @param {string} shareId */
async function loadShareDescriptor(spaceId, ownerKey, shareId) {
  const all = await listSharesForSpace(spaceId)
  const share = all.find((s) => s.id === shareId && s.owner === ownerKey)
  if (!share) throw new AppError(CODES.SHARE_NOT_FOUND, 'Share not found')
  return share
}

// A member's share only: an own folder has nothing to select for download.
/** @param {string} spaceId @param {string} ownerKey @param {string} shareId @param {string} text the rule, as JSON */
async function selectionOf(spaceId, ownerKey, shareId, text) {
  const share = await loadShareDescriptor(spaceId, ownerKey, shareId)
  if (!isServableShare(share)) throw new AppError(CODES.SHARE_MODE_UNSUPPORTED, 'Share uses an unsupported content mode')
  if (share.owner === getLocalPublicKeyHex()) throw new AppError(CODES.INVALID_ARGUMENT, 'selection: own folder')
  const rule = readRule(text)
  if (!rule) throw new AppError(CODES.INVALID_ARGUMENT, 'selection: not a rule')
  return { share, rule }
}

/**
 * What a windowed list asks beyond its pages: what changed since it last read, what a selection
 * rule covers, and the rows under way.
 * @param {WorkerIpc} ipc
 * @param {FolderChooser} chooseFolder
 */
function registerShareSelection(ipc, chooseFolder) {
  ipc.handle('share:selection-summary', async (msg, ctx) => {
    const { share, rule } = await selectionOf(msg.spaceId, msg.ownerKey, msg.shareId, msg.rule)
    const { relPaths: _relPaths, cut: _cut, preparing: _preparing, ...summary } = await resolveSelection(msg.spaceId, share, backend, { rule, filter: msg.filter, signal: ctx?.signal ?? null })
    return summary
  })

  ipc.handle('share:read-selection', async (msg, ctx) => {
    const { share, rule } = await selectionOf(msg.spaceId, msg.ownerKey, msg.shareId, msg.rule)
    const destDir = await chooseFolder.validate(msg.destDir)
    const { relPaths, bytes, cut, preparing } = await resolveSelection(msg.spaceId, share, backend, { rule })
    const accept = msg.accept === true
    // Part of a selection would read as all of it.
    if (cut) throw new AppError(CODES.SHARE_LIST_UNREAD, 'selection: the file list could not be read to its end')
    if (relPaths.length === 0) return { started: 0, alreadyHere: 0, waitingOnOwner: 0, removed: 0, failed: 0, ...(accept ? { preparing } : {}) }
    // A rule names no file, so it is bound by what a folder may hold, not by what a request may list.
    if (relPaths.length > SHARE_FILE_CEILING) throw new AppError(CODES.INVALID_ARGUMENT, 'selection: more files than a folder may hold')
    // The files start one after the other, so the caller learns what the batch holds now.
    if (ctx?.client) ipc.emit('event:download-batch-progress', { spaceId: msg.spaceId, shareId: share.id, relPaths, bytes }, { to: ctx.client })
    const res = await backend.requestDownloads(msg.spaceId, share, relPaths, { destDir, accept })
    const done = await chooseFolder.commitDownload(msg.spaceId, destDir, res)
    if ('mirrored' in done) return done
    return accept ? { ...done, preparing } : { ...done, relPaths, bytes }
  })

  ipc.handle('share:changes', async (msg, ctx) => {
    const share = await loadShareDescriptor(msg.spaceId, msg.ownerKey, msg.shareId)
    // An unservable or pre-encryption share lists empty and has nothing to follow.
    if (!isServableShare(share) || isLegacySpace(await getSpace(msg.spaceId))) {
      return { token: '', kind: 'unknown', rows: [], folders: [], relisted: [], total: 0, totalBytes: 0, onDevice: 0, onDeviceBytes: 0 }
    }
    return await listShareChanges(msg.spaceId, share, backend, { filter: msg.filter, since: msg.since, signal: ctx?.signal ?? null })
  })

  ipc.handle('share:list-under-way', async (msg, ctx) => {
    const share = await loadShareDescriptor(msg.spaceId, msg.ownerKey, msg.shareId)
    if (!isServableShare(share) || isLegacySpace(await getSpace(msg.spaceId))) return NOTHING_UNDER_WAY
    return await listShareUnderWay(msg.spaceId, share, backend, { signal: ctx?.signal ?? null })
  })
}

// A member's card says when the owner cannot read the folder; the owner's own card reads its mount.
/** @template {{ id: string, owner: string }} S @param {string} spaceId @param {S[]} shares */
function withOwnerWord(spaceId, shares) {
  return shares.map((s) => (ownerFolderMissing(s.owner, spaceId, s.id) ? { ...s, sourceMissing: true } : s))
}

/**
 * @param {WorkerIpc} ipc
 * @param {{ log: Logger, intents: WorkerRoot['intents'], mountOwnedShare: OwnedMounter, chooseFolder: FolderChooser }} deps
 */
export function registerShares(ipc, { log, intents, mountOwnedShare, chooseFolder }) {
  ipc.handle('share:list', async (msg) => withOwnerWord(msg.spaceId, await listSharesForSpace(msg.spaceId)))

  ipc.handle('share:create', async (msg) => {
    assertProfileWritable()
    const { share, space } = await prepareOwnedShare(msg.spaceId, msg.name)
    await publishOwnedShare(ipc, space, share)
    return share
  })

  // The two writes this runs land in different bees, and the FIRST one replicates: publishOwnedShare
  // puts a row into our profile bee that every co-member reads, while the second sits behind a full
  // disk walk that takes seconds to tens of seconds on a large folder. A crash in between leaves a
  // folder advertised to the whole space with no mount behind it — and every owner-side pass skips a
  // mount-less share, so nothing would notice and the user would have no folder to delete. The
  // compensation lives here, not in the renderer: that is the one process that cannot be relied on
  // to still be running when it is needed.
  //
  // Recorded first, cleared last; the next boot finishes whatever this did not.
  ipc.handle('share:create-and-mount', async (msg) => {
    assertProfileWritable()
    await assertCatalogWritable(msg.spaceId)
    // Both refusal paths run before the intent: a bad path or a name collision is a refusal, not a
    // half-done flow, and an intent recorded for work that never started is an orphan the boot pass
    // would act on. The admission gate (the file-count walk) stays inside the mount, i.e. after the
    // publish — moving it earlier would walk the folder twice, and that walk is the window the intent
    // now covers.
    const validated = await validateMountPath(msg.mountPath, 'owned-folder', { shareId: null })
    const { share, space } = await prepareOwnedShare(msg.spaceId, msg.name)

    const intentId = await intents.beginOrNull('share-create-mount', { spaceId: msg.spaceId, shareId: share.id })
    try {
      await publishOwnedShare(ipc, space, share)
      const result = await mountOwnedShare({ spaceId: msg.spaceId, share, validated, ignore: msg.ignore })
      await intents.complete(intentId)
      tipHint(TIP_HINT.FOLDER_SHARED, { spaceId: msg.spaceId, name: msg.name })
      return { share, ...result }
    } catch (err) {
      // The live compensation. If THIS fails the intent stays and the next boot completes it. The
      // share.deleted row is what lets the activity log explain a folder that appeared and went away.
      try {
        await tombstoneShare(msg.spaceId, share.id)
        record('share.deleted', {
          actor: selfActor(),
          space: spaceRefOf(space),
          target: targetRef(TARGET_KIND.SHARE, share.id, share.name),
        })
        await intents.complete(intentId)
      } catch (tombstoneErr) {
        // The intent is deliberately left standing: this is exactly the state it exists for.
        log.warn('could not retire a folder whose mount failed — the next boot will:', share.id, '-', errorMessage(tombstoneErr))
      }
      ipc.emit('event:shares-updated', { spaceId: msg.spaceId })
      throw err
    }
  })

  // Rename an owned folder — the LABEL, in a field of its own. `share.name` is not a label: it is the
  // first segment of the consumer-side drive path ('/<name>/<relPath>'), which keys every download
  // claim, every pending transfer and every reveal target on every member's machine. Rewriting it
  // would silently orphan all of them — downloaded files would revert to remote, re-downloads would
  // write second copies, and in-flight partials could no longer be cancelled. So the immutable key
  // stays put and `displayName` carries what people read; the renderer resolves one from the other.
  ipc.handle('share:rename', async (msg) => {
    assertProfileWritable()
    const space = await getSpace(msg.spaceId)
    if (!space) throw new AppError(CODES.SPACE_NOT_FOUND, 'Space not found')
    const displayName = (msg.name || '').trim()
    if (!isValidShareName(displayName)) throw new AppError(CODES.SHARE_NAME_INVALID, 'Invalid share name')

    const own = await readOwnShares(msg.spaceId)
    const share = own.find((s) => s.id === msg.shareId)
    if (!share) throw new AppError(CODES.SHARE_NOT_FOUND, 'Share not found')
    if (shareLabel(share) === displayName) return share
    if (own.some((s) => s.id !== msg.shareId && shareLabel(s) === displayName)) {
      throw new AppError(CODES.SHARE_NAME_COLLISION, 'A folder with this name already exists in this space')
    }

    const previousName = shareLabel(share)
    // Renaming back to the on-disk name drops the override rather than storing a duplicate of it.
    const next = { ...share }
    if (displayName === share.name) delete next.displayName
    else next.displayName = displayName
    await publishShare(msg.spaceId, next)
    record('share.renamed', {
      actor: selfActor(),
      space: spaceRefOf(space),
      target: targetRef(TARGET_KIND.SHARE, msg.shareId, displayName),
      subject: { previousName },
    })
    ipc.emit('event:shares-updated', { spaceId: msg.spaceId })
    return next
  })

  ipc.handle('share:delete', async (msg) => {
    assertProfileWritable()
    const space = await getSpace(msg.spaceId)
    const share = (await readOwnShares(msg.spaceId)).find((s) => s.id === msg.shareId)
    await tombstoneShare(msg.spaceId, msg.shareId)
    record('share.deleted', {
      actor: selfActor(),
      space: spaceRefOf(space),
      target: targetRef(TARGET_KIND.SHARE, msg.shareId, shareLabel(share)),
    })
    ipc.emit('event:shares-updated', { spaceId: msg.spaceId })
    return { ok: true }
  })

  ipc.handle('share:list-files', async (msg, ctx) => {
    const share = await loadShareDescriptor(msg.spaceId, msg.ownerKey, msg.shareId)
    // A content mode this build cannot serve renders as unavailable. A
    // pre-encryption space lists empty for the same reason — its catalog cannot be opened, and the
    // renderer already explains why (space.legacyWarning) rather than surfacing a failed read.
    if (!isServableShare(share)) return emptyListing()
    if (isLegacySpace(await getSpace(msg.spaceId))) return emptyListing()
    // The first handler to honour a cancellation, and the one the renderer's query store actually
    // cancels: a folder listing whose view has been superseded or navigated away from.
    return await listOverlayShareFiles(msg.spaceId, share, backend, undefined, { signal: ctx?.signal ?? null })
  })

  ipc.handle('share:list-folder', async (msg, ctx) => {
    const share = await loadShareDescriptor(msg.spaceId, msg.ownerKey, msg.shareId)
    const empty = { dir: msg.dir, folders: [], entries: [], offset: 0, count: 0, complete: true, total: 0, totalBytes: 0, onDevice: 0, onDeviceBytes: 0 }
    // Unservable and pre-encryption shares list empty, for the reasons share:list-files gives.
    if (!isServableShare(share)) return empty
    if (isLegacySpace(await getSpace(msg.spaceId))) return empty
    return await listShareFolder(msg.spaceId, share, backend, { dir: msg.dir, offset: msg.offset, limit: msg.limit, filter: msg.filter, signal: ctx?.signal ?? null })
  })

  ipc.handle('share:reveal-folder', async (msg) => {
    const share = await loadShareDescriptor(msg.spaceId, msg.ownerKey, msg.shareId)
    const isOwn = share.owner === getLocalPublicKeyHex()
    let target
    if (isOwn) {
      const ownedMount = await getOwnedMount(msg.spaceId, msg.shareId)
      if (!ownedMount) throw new AppError(CODES.MOUNT_NOT_ON_DEVICE, 'Folder is not mounted on this device')
      target = ownedMount.mountPath
    } else {
      const foreignMount = await getForeignMount(msg.spaceId, msg.shareId)
      if (!foreignMount) throw new AppError(CODES.MOUNT_NOT_ON_DEVICE, 'Mirror not mounted')
      target = foreignMount.mountPath
    }
    return revealTarget(target, { missingCode: CODES.MOUNT_NOT_ON_DEVICE, requireSelf: true })
  })

  ipc.handle('share:reveal-file', async (msg) => {
    tipHint(TIP_HINT.REVEALED)
    const share = await loadShareDescriptor(msg.spaceId, msg.ownerKey, msg.shareId)
    const isOwn = share.owner === getLocalPublicKeyHex()
    let target
    if (isOwn) {
      const ownedMount = await getOwnedMount(msg.spaceId, msg.shareId)
      if (!ownedMount) throw new AppError(CODES.MOUNT_NOT_ON_DEVICE, 'Folder is not mounted on this device')
      target = pathFromMount(ownedMount.mountPath, msg.relPath)
    } else {
      target = await consumerFilePath(msg.spaceId, share, msg.relPath)
    }
    return revealTarget(target)
  })

  ipc.handle('share:folder-info', async (msg, ctx) => {
    const share = await loadShareDescriptor(msg.spaceId, msg.ownerKey, msg.shareId)
    if (!isServableShare(share)) return { fileCount: 0, totalBytes: 0, blobsLength: null, complete: true }
    // overlay: counts come from the catalog (no drive blobs)
    const isOwn = share.owner === getLocalPublicKeyHex()
    // limit=0 → count + sum the catalog in one pass WITHOUT retaining any rows, so a 150k-file
    // folder (e.g. opened in MirrorFolderModal) can't rebuild the full array here and OOM.
    // A stalled peer read counted part of the folder, and says so.
    const read = await readShareCatalog({ spaceId: msg.spaceId, share, isOwn, backend, limit: 0, signal: ctx?.signal ?? null })
    return { fileCount: read.total, totalBytes: read.totalBytes, blobsLength: null, complete: !read.stalled }
  })

  // Space-wide storage for the space view's storage widget: one aggregate across
  // every folder share plus the loose files (src/shared/storage/space-storage.js).
  ipc.handle('space:storage-summary', async (msg) => {
    if (isSpaceLeaving(msg.spaceId)) return { totalBytes: 0, onDeviceBytes: 0, complete: true } // teardown is closing cores — don't race it
    return await spaceStorageSummary(msg.spaceId)
  })

  // Both reads leave a mirrored folder to the backend, which answers it before writing anything.
  ipc.handle('share:read-file', async (msg) => {
    const share = await loadShareDescriptor(msg.spaceId, msg.ownerKey, msg.shareId)
    const isOwn = share.owner === getLocalPublicKeyHex()
    if (!isServableShare(share)) throw new AppError(CODES.SHARE_MODE_UNSUPPORTED, 'Share uses an unsupported content mode')
    // overlay: request the file via the backend (catalog/overlay), not a drive
    if (isOwn) return { ok: true, alreadyOwned: true }
    const destDir = await chooseFolder.validate(msg.destDir)
    const res = await backend.requestDownload(msg.spaceId, share, msg.relPath, { destDir })
    // A loose file has no label, and is not a folder to mirror.
    const folder = shareLabel(share)
    if (folder) tipHint(TIP_HINT.SINGLE_DOWNLOAD, { spaceId: msg.spaceId, shareId: msg.shareId, folder })
    return await chooseFolder.commitDownload(msg.spaceId, destDir, res)
  })

  // Own files are already on this device and have nothing to download.
  ipc.handle('share:read-files', async (msg) => {
    const share = await loadShareDescriptor(msg.spaceId, msg.ownerKey, msg.shareId)
    if (!isServableShare(share)) throw new AppError(CODES.SHARE_MODE_UNSUPPORTED, 'Share uses an unsupported content mode')
    if (share.owner === getLocalPublicKeyHex()) throw new AppError(CODES.INVALID_ARGUMENT, 'share:read-files: own folder')
    const destDir = await chooseFolder.validate(msg.destDir)
    const res = await backend.requestDownloads(msg.spaceId, share, msg.relPaths, { destDir })
    return await chooseFolder.commitDownload(msg.spaceId, destDir, res)
  })
  registerShareSelection(ipc, chooseFolder)
}
