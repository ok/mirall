// The single code -> i18n key map: one map, one meaning per code.
/** @type {Readonly<Record<string, string>>} */
export const ERROR_I18N_KEY_BY_CODE = {
  WRONG_PASSPHRASE: 'wrongPassphrase',
  RECOVERY_FILE_INVALID: 'recoveryFileInvalid',
  RESTORE_HELD: 'restoreHeld',
  TWIN_STOPPED: 'twinStopped',
  TWIN_CONNECTED: 'twinConnected',
  BACKUP_CORRUPT: 'backupCorrupt',
  BACKUP_FOREIGN_IDENTITY: 'backupForeignIdentity',
  BACKUP_FOREIGN_REPO: 'backupForeignRepo',
  BACKUP_KEY_MISSING: 'backupKeyMissing',
  BACKUP_OTHER_DEVICE_WRITING: 'backupOtherDevice',
  BACKUP_TARGET_DENIED: 'backupTargetDenied',
  BACKUP_TARGET_FULL: 'backupTargetFull',
  BACKUP_TARGET_NOT_EMPTY: 'backupTargetNotEmpty',
  BACKUP_TARGET_OFFLINE: 'backupTargetOffline',
  MANAGED_LOCKED: 'managedLocked',
  MANAGED_UNAVAILABLE: 'managedUnavailable',
  TRANSFER_DISK_FULL: 'transferDiskFull',
  TRANSFER_PERMISSION: 'transferPermission',
  TRANSFER_CHECKSUM: 'transferChecksum',
  TRANSFER_REMOVED: 'transferRemoved',
  TRANSFER_NETWORK: 'transferNetwork',
  TRANSFER_RENAME_FAILED: 'transferRenameFailed',
  TRANSFER_DEST_UNAVAILABLE: 'transferDestUnavailable',
  // The worker's catch-all for a fetch it could not classify. Mapped EXPLICITLY even though it
  // resolves to the same string as the transfer fallback: leaving it out is what let every
  // unclassified local-filesystem failure reach the user as a bare "Transfer failed".
  DOWNLOAD_FAILED: 'transferFailed',
  SOURCE_NOT_ON_DISK: 'sourceNotOnDisk',
  AVATAR_TOO_LARGE: 'avatarTooLarge',
  FILE_SOURCE_MISSING: 'fileSourceMissing',
  PUBLISH_STALLED: 'publishStalled',
  FILE_NOT_ON_DEVICE: 'fileNotOnDevice',
  FILE_ALREADY_SHARED: 'fileAlreadyShared',
  LOOSE_FILE_LIMIT: 'looseFileLimit',
  SHARE_FILE_LIMIT: 'shareFileLimit',
  SHARE_LIST_UNREAD: 'shareListUnread',
  SHARE_NAME_INVALID: 'shareNameInvalid',
  SHARE_NAME_COLLISION: 'shareNameCollision',
  MOUNT_PATH_MISSING: 'mountNoPath',
  MOUNT_OVERLAPS: 'mountOverlaps',
  MOUNT_FORBIDDEN_SYSTEM: 'mountForbiddenSystem',
  MOUNT_FORBIDDEN_APP_DATA: 'mountForbiddenAppData',
  MOUNT_FORBIDDEN_WIN_RESERVED: 'mountForbiddenWinReserved',
  MOUNT_FORBIDDEN_CLOUD_SYNC: 'mountForbiddenCloudSync',
  MOUNT_FORBIDDEN_PERSONAL_ROOT: 'mountForbiddenPersonalRoot',
  MOUNT_INSIDE_DOWNLOADS: 'mountInsideDownloads',
  MOUNT_CONTAINS_DOWNLOADS: 'mountContainsDownloads',
  MOUNT_INSIDE_SELF: 'mountInsideSelf',
  MOUNT_NOT_WRITABLE: 'mountNotWritable',
  MOUNT_NOT_ON_DEVICE: 'mountNotOnDevice',
  REVEAL_REFUSED: 'revealRefused',
  DOWNLOAD_FOLDER_OVERLAPS_MOUNT: 'downloadFolderOverlapsMount',
  DOWNLOAD_FOLDER_INVALID: 'downloadFolderInvalid',
  SOURCE_FOLDER_MISSING: 'sourceFolderMissing',
  SPACE_NOT_FOUND: 'spaceNotFound',
  SHARE_NOT_FOUND: 'shareNotFound',
  SHARE_MODE_UNSUPPORTED: 'shareModeUnsupported',
  SPACE_UNSUPPORTED: 'spaceUnsupported',
  DRIVE_NOT_FOUND: 'spaceIndexUnavailable',
  INVITE_INVALID: 'inviteInvalid',
  INVITE_EXPIRED: 'inviteExpired',
  LEAVE_IN_PROGRESS: 'leaveInProgress',
  NOT_A_MEMBER: 'notAMember',
  NOT_AN_OWNER: 'notAnOwner',
  LAST_OWNER: 'lastOwner',
  MEMBER_SENIOR: 'memberSenior',
  EOWNERSHIP: 'notApprovedForSpace',
  CREATOR_DIVERGENCE_UNRESOLVED: 'approveBlockedDivergence',
  // The renderer's own channel failures. Without copy of their own they render the generic
  // sentence, which is the one outcome that makes a stalled or dead worker undiagnosable.
  TIMEOUT: 'requestTimedOut',
  WORKER_UNAVAILABLE: 'workerUnavailable',
  WORKER_STARTED_ELSEWHERE: 'workerStartedElsewhere',
  SERVICE_NOT_STARTED: 'serviceNotStarted',
}

/** @param {string | null | undefined} code @param {string} fallbackKey */
export function errorI18nKey(code, fallbackKey) {
  if (!code) return fallbackKey
  return ERROR_I18N_KEY_BY_CODE[code] ?? fallbackKey
}

// A file row's stored errorCode. Its fallback stays "Transfer failed": the row is about a transfer,
// so the generic sentence would be less specific, not more.
/** @param {string | null | undefined} code */
export function errorCodeToI18nKey(code) {
  return errorI18nKey(code, 'transferFailed')
}

// A mount fault reads the same map with its own fallback: the reason lands mid-sentence in the
// folder screen's fault strip, where "Transfer failed" would describe the wrong thing.
/** @param {string | null | undefined} code */
export function mountFaultReasonKey(code) {
  return errorI18nKey(code, 'mountFaultUnknown')
}
