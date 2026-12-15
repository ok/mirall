// A folder-share row on the space screen: the whole card opens the folder, and the
// action menu adapts to the share's role (owned, mirrored to disk, or browse-only).
import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import { useRestoreHold } from '../../hooks/useRestoreHold.js'
import type { ShareWithRole } from '../../hooks/useShares.js'
import type { Profile, SpaceMember } from '../../types/types.js'
import Icon from '../primitives/Icon.js'
import IconButton from '../primitives/IconButton.js'
import ActionMenu, { type ActionMenuItemConfig } from '../primitives/ActionMenu.js'
import Badge from '../primitives/Badge.js'
import FileName from '../primitives/FileName.js'
import Avatar from '../primitives/Avatar.js'
import { roleBadge } from '../../model/status-badge.js'
import { isMountFault } from '../../../shared/contract/mount-fault.js'
import { shareSizeLine } from '../../model/share-size-line.js'
import { formatSize } from '../../format/utils.js'

interface ShareCardProps {
  share: ShareWithRole
  owner: SpaceMember | null
  selfProfile: Profile | null
  fileCount?: number
  totalBytes?: number
  onOpen: (share: ShareWithRole) => void
  onDelete?: (share: ShareWithRole) => void
  onMirror?: (share: ShareWithRole) => void
  onUnmount?: (share: ShareWithRole) => void
  onPauseMirror?: (share: ShareWithRole) => void
  onResumeMirror?: (share: ShareWithRole) => void
  onOpenInFinder?: (share: ShareWithRole) => void
  onLocate?: (share: ShareWithRole) => void
}

function resolveOwnerView(owner: SpaceMember | null, isYou: boolean, selfProfile: Profile | null) {
  if (isYou && selfProfile) {
    return { avatar: selfProfile.avatar, displayName: selfProfile.displayName }
  }
  if (owner) return { avatar: owner.avatar ?? null, displayName: owner.displayName }
  return { avatar: null, displayName: null }
}

function OwnerAvatar({ owner, isYou, selfProfile }: { owner: SpaceMember | null; isYou: boolean; selfProfile: Profile | null }) {
  const resolved = resolveOwnerView(owner, isYou, selfProfile)
  return (
    <Avatar
      src={resolved.avatar}
      displayName={resolved.displayName}
      size="xs"
      ring="surface-container-lowest"
    />
  )
}

function ShareCard({
  share,
  owner,
  selfProfile,
  fileCount,
  totalBytes,
  onOpen,
  onDelete,
  onMirror,
  onUnmount,
  onPauseMirror,
  onResumeMirror,
  onOpenInFinder,
  onLocate,
}: ShareCardProps) {
  const { t } = useTranslation()
  const isYou = share.role === 'mine'
  const sourceMissing = isYou && share.mountStatus === 'mount-point-gone'
  // Another member's folder whose owner says it cannot read it: the owner's cues, in member words.
  const ownerMissing = !isYou && share.sourceMissing === true
  const mirrorPaused = share.role === 'mirrored' && share.mirrorEnabled === false
  // A paused index is durable state the card must show: without it a folder the user paused looks
  // identical to a healthy one, and there is nothing on this screen to tell them otherwise.
  const indexPaused = isYou && share.mountStatus === 'paused'
  const fault = isMountFault(isYou ? share.mountStatus : share.mirrorStatus)
  const badge = roleBadge(share.role, { paused: mirrorPaused || indexPaused, missing: sourceMissing, unavailable: ownerMissing, fault })

  const sizeLine = shareSizeLine({
    isYou,
    ownerName: owner?.displayName,
    fileCount,
    size: totalBytes != null ? formatSize(totalBytes) : '—',
  }, t)

  // Deleting a share writes the profile, which a restore holds until it is confirmed.
  const deleteHeld = !useRestoreHold().canWriteProfile
  const menuItems: ActionMenuItemConfig[] = (() => {
    const items: ActionMenuItemConfig[] = []
    if (share.role === 'mine') {
      if (sourceMissing && onLocate) items.push({ id: 'locate', label: t('share.locateFolder'), icon: 'folder_open', onAction: () => onLocate(share) })
      if (!sourceMissing && onOpenInFinder) items.push({ id: 'open-finder', label: t('share.openInFinder'), icon: 'folder_open', onAction: () => onOpenInFinder(share) })
      if (onDelete) items.push({ id: 'delete', label: t('share.deleteFolder'), icon: 'delete', variant: 'danger', disabled: deleteHeld, hint: deleteHeld ? t('restore.heldReason') : undefined, onAction: () => onDelete(share) })
      return items
    }
    if (share.role === 'mirrored') {
      if (onOpenInFinder) items.push({ id: 'open-finder', label: t('share.openInFinder'), icon: 'folder_open', onAction: () => onOpenInFinder(share) })
      const enabled = share.mirrorEnabled !== false
      if (enabled && onPauseMirror) items.push({ id: 'pause', label: t('share.pauseSyncing'), icon: 'pause', onAction: () => onPauseMirror(share) })
      if (!enabled && onResumeMirror) items.push({ id: 'resume', label: t('share.resumeSyncing'), icon: 'play_arrow', onAction: () => onResumeMirror(share) })
      if (onUnmount) items.push({ id: 'unmount', label: t('share.unmountMirror'), icon: 'close', variant: 'danger', onAction: () => onUnmount(share) })
      return items
    }
    if (onMirror) items.push({ id: 'mirror', label: t('share.mirrorToDisk'), icon: 'folder_download', onAction: () => onMirror(share) })
    return items
  })()

  return (
    <div className="group relative isolate flex items-center p-5 bg-surface-container-low dark:bg-surface-container-lowest hover:bg-surface-container-highest dark:hover:bg-surface-container-highest hover:[--control-hover:var(--lifted-control-hover)] rounded-xl transition-colors">
      {/* Full-bleed navigation target so the whole card (incl. padding) opens the
          folder. `isolate` confines the action cluster's `z-10` to the card so it
          can't paint over the sticky section header; the content block is
          `pointer-events-none` so its positioned children (icon, avatar, badges)
          don't intercept clicks that should reach this overlay. */}
      <div role="none" title={share.name} className="absolute inset-0">
        <button
          type="button"
          onClick={() => onOpen(share)}
          aria-label={t('share.openFolder', { name: share.name })}
          className="absolute inset-0 rounded-xl cursor-pointer focus-ring"
        />
      </div>

      <div className="flex items-center gap-4 min-w-0 flex-grow pointer-events-none">
        <div className="relative w-12 h-12 shrink-0">
          <div className="w-12 h-12 bg-surface-container-high rounded-lg flex items-center justify-center">
            <Icon name="folder" className="text-accent" />
          </div>
          <div className="absolute -top-1 -right-1">
            <OwnerAvatar owner={owner} isYou={isYou} selfProfile={selfProfile} />
          </div>
          {share.role === 'mirrored' && !ownerMissing && (
            <div className="absolute -bottom-1 -right-1 w-5 h-5 rounded-full bg-surface-container-highest text-accent flex items-center justify-center border-2 border-surface-container-lowest">
              <Icon name="lock" size={12} />
            </div>
          )}
          {(sourceMissing || ownerMissing) && (
            <div className="absolute -bottom-1 -right-1 w-5 h-5 rounded-full bg-warning text-on-warning flex items-center justify-center border-2 border-surface-container-lowest">
              <Icon name="warning" size={12} />
            </div>
          )}
        </div>
        <div className="min-w-0 flex-grow">
          <FileName name={share.name} className="font-bold text-accent" />
          <p className="text-xs truncate mt-0.5 text-on-surface-variant">
            {sourceMissing ? t('share.mountPointGoneHint') : ownerMissing ? t('share.memberSourceMissingHint') : sizeLine}
          </p>
        </div>
      </div>

      <div className="shrink-0 ml-6 mr-3 flex items-center self-center">
        <Badge label={t(badge.labelKey)} classes={badge.classes} />
      </div>

      <div className="relative z-10 flex items-center gap-1 shrink-0">
        {menuItems.length > 0 && (
          <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
            <ActionMenu
              label={t('share.moreActions')}
              icon="more_vert"
              items={menuItems}
              triggerVariant="subtle"
              ariaLabel={t('share.moreActions')}
            />
          </div>
        )}
        <IconButton
          icon="chevron_right"
          iconClassName="text-secondary"
          onClick={() => onOpen(share)}
          ariaLabel={t('share.browseFiles')}
          title={t('share.browseFiles')}
        />
      </div>
    </div>
  )
}

// memo: a share card has nothing to do with a transfer's progress; every handler prop is
// useCallback'd at the call site (src/renderer/hooks/README.md).
export default memo(ShareCard)
