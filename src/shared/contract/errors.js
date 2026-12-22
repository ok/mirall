// Every error code that can cross the IPC boundary, and the only place they are declared. A code's
// spelling is wire-visible — the renderer branches on it — so none is ever renamed.
export const CODES = Object.freeze({
  AVATAR_TOO_LARGE: 'AVATAR_TOO_LARGE',
  BACKUP_CORRUPT: 'BACKUP_CORRUPT',
  BACKUP_FOREIGN_IDENTITY: 'BACKUP_FOREIGN_IDENTITY',
  BACKUP_FOREIGN_REPO: 'BACKUP_FOREIGN_REPO',
  BACKUP_KEY_MISSING: 'BACKUP_KEY_MISSING',
  BACKUP_OTHER_DEVICE_WRITING: 'BACKUP_OTHER_DEVICE_WRITING',
  BACKUP_TARGET_DENIED: 'BACKUP_TARGET_DENIED',
  BACKUP_TARGET_FULL: 'BACKUP_TARGET_FULL',
  BACKUP_TARGET_NOT_EMPTY: 'BACKUP_TARGET_NOT_EMPTY',
  BACKUP_TARGET_OFFLINE: 'BACKUP_TARGET_OFFLINE',
  CREATOR_DIVERGENCE_UNRESOLVED: 'CREATOR_DIVERGENCE_UNRESOLVED',
  DOWNLOAD_FAILED: 'DOWNLOAD_FAILED',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',  // raised by the router when a payload fails its declared shape
  DOWNLOAD_FOLDER_INVALID: 'DOWNLOAD_FOLDER_INVALID',
  DOWNLOAD_FOLDER_OVERLAPS_MOUNT: 'DOWNLOAD_FOLDER_OVERLAPS_MOUNT',
  DRIVE_NOT_FOUND: 'DRIVE_NOT_FOUND',
  ECANCELLED: 'ECANCELLED',
  EHASHMISMATCH: 'EHASHMISMATCH',
  EIO: 'EIO',
  EOWNERSHIP: 'EOWNERSHIP',
  FILE_ALREADY_SHARED: 'FILE_ALREADY_SHARED',
  FILE_NOT_ON_DEVICE: 'FILE_NOT_ON_DEVICE',
  FILE_SOURCE_MISSING: 'FILE_SOURCE_MISSING',
  IDENTITY_AWAITING_KEY: 'IDENTITY_AWAITING_KEY',
  IDENTITY_NO_KEK: 'IDENTITY_NO_KEK',
  IDENTITY_PROVIDER_MISMATCH: 'IDENTITY_PROVIDER_MISMATCH',
  IDENTITY_UNLOCK_FAILED: 'IDENTITY_UNLOCK_FAILED',
  EPATH: 'EPATH',
  ETARGETCHANGED: 'ETARGETCHANGED',
  INVALID_INVITE: 'INVALID_INVITE',
  INVITE_EXPIRED: 'INVITE_EXPIRED',
  INVITE_INVALID: 'INVITE_INVALID',
  LAST_OWNER: 'LAST_OWNER',
  LEAVE_IN_PROGRESS: 'LEAVE_IN_PROGRESS',
  LOOSE_FILE_LIMIT: 'LOOSE_FILE_LIMIT',
  MANAGED_LOCKED: 'MANAGED_LOCKED',
  MANAGED_UNAVAILABLE: 'MANAGED_UNAVAILABLE',
  MEMBER_SENIOR: 'MEMBER_SENIOR',
  MOUNT_CONTAINS_DOWNLOADS: 'MOUNT_CONTAINS_DOWNLOADS',
  MOUNT_FORBIDDEN_APP_DATA: 'MOUNT_FORBIDDEN_APP_DATA',
  MOUNT_FORBIDDEN_CLOUD_SYNC: 'MOUNT_FORBIDDEN_CLOUD_SYNC',
  MOUNT_FORBIDDEN_PERSONAL_ROOT: 'MOUNT_FORBIDDEN_PERSONAL_ROOT',
  MOUNT_FORBIDDEN_SYSTEM: 'MOUNT_FORBIDDEN_SYSTEM',
  MOUNT_FORBIDDEN_WIN_RESERVED: 'MOUNT_FORBIDDEN_WIN_RESERVED',
  MOUNT_INSIDE_DOWNLOADS: 'MOUNT_INSIDE_DOWNLOADS',
  MOUNT_INSIDE_SELF: 'MOUNT_INSIDE_SELF',
  MOUNT_NOT_ON_DEVICE: 'MOUNT_NOT_ON_DEVICE',
  MOUNT_NOT_WRITABLE: 'MOUNT_NOT_WRITABLE',
  MOUNT_OVERLAPS: 'MOUNT_OVERLAPS',
  MOUNT_PATH_MISSING: 'MOUNT_PATH_MISSING',
  NOT_A_MEMBER: 'NOT_A_MEMBER',
  NOT_AN_OWNER: 'NOT_AN_OWNER',
  NOT_AUTHORIZED: 'NOT_AUTHORIZED',  // internal: a client asked for something only the host may ask
  NOT_FOUND: 'NOT_FOUND',  // internal only: a record a background loop expected to be there
  PEER_NOT_AVAILABLE: 'PEER_NOT_AVAILABLE',
  PREPARE_FAILED: 'PREPARE_FAILED',
  PREVIEW_CANCELLED: 'PREVIEW_CANCELLED',
  PUBLISH_STALLED: 'PUBLISH_STALLED',
  PROTOCOL_MISMATCH: 'PROTOCOL_MISMATCH',  // internal: the host's wire version is outside this build's window
  RESTORE_HELD: 'RESTORE_HELD',
  TWIN_STOPPED: 'TWIN_STOPPED',
  TWIN_CONNECTED: 'TWIN_CONNECTED',
  RECOVERY_FILE_INVALID: 'RECOVERY_FILE_INVALID',
  RELAY_SEED_NEEDS_APP: 'RELAY_SEED_NEEDS_APP',
  REMOVABLE_OR_NETWORK: 'REMOVABLE_OR_NETWORK',
  REVEAL_REFUSED: 'REVEAL_REFUSED',  // the client's shell gate declined a path the worker answered
  SERVICE_NOT_STARTED: 'SERVICE_NOT_STARTED',  // the login service was turned on and its back end did not come up
  SHARE_FILE_LIMIT: 'SHARE_FILE_LIMIT',
  SHARE_LIST_UNREAD: 'SHARE_LIST_UNREAD',  // a member's file list could not be read to its end
  SHARE_NAME_COLLISION: 'SHARE_NAME_COLLISION',
  SHARE_NAME_INVALID: 'SHARE_NAME_INVALID',
  SHARE_MODE_UNSUPPORTED: 'SHARE_MODE_UNSUPPORTED',
  SHARE_NOT_FOUND: 'SHARE_NOT_FOUND',
  SOURCE_CHANGED: 'SOURCE_CHANGED',
  SOURCE_NOT_ON_DISK: 'SOURCE_NOT_ON_DISK',
  SOURCE_FOLDER_MISSING: 'SOURCE_FOLDER_MISSING',
  SPACE_EXISTS: 'SPACE_EXISTS',
  SPACE_NOT_FOUND: 'SPACE_NOT_FOUND',
  SPACE_UNSUPPORTED: 'SPACE_UNSUPPORTED',  // created before v1.7.0; no SCK, and no path to one
  TCC_GATED: 'TCC_GATED',
  TIMEOUT: 'TIMEOUT',
  TRANSFER_CHECKSUM: 'TRANSFER_CHECKSUM',
  TRANSFER_DEST_UNAVAILABLE: 'TRANSFER_DEST_UNAVAILABLE',
  TRANSFER_DISK_FULL: 'TRANSFER_DISK_FULL',
  TRANSFER_IN_PROGRESS: 'TRANSFER_IN_PROGRESS',
  TRANSFER_NETWORK: 'TRANSFER_NETWORK',
  TRANSFER_NOT_FOUND: 'TRANSFER_NOT_FOUND',
  TRANSFER_PERMISSION: 'TRANSFER_PERMISSION',
  TRANSFER_REMOVED: 'TRANSFER_REMOVED',
  TRANSFER_RENAME_FAILED: 'TRANSFER_RENAME_FAILED',
  UNKNOWN: 'UNKNOWN',
  UPLOAD_FAILED: 'UPLOAD_FAILED',
  WORKER_STARTED_ELSEWHERE: 'WORKER_STARTED_ELSEWHERE',  // main asked to replace a back end it did not start
  WORKER_UNAVAILABLE: 'WORKER_UNAVAILABLE',  // the renderer's channel has no worker behind it
  WRONG_PASSPHRASE: 'WRONG_PASSPHRASE',
})

/** @internal the declaration-parity guard's list */
export const CODE_NAMES = Object.freeze(Object.keys(CODES))

// Ordinary control flow rather than faults: the user cancelled, or a bounded read gave up as
// designed. The IPC router logs these at debug so the warn level keeps its meaning.
export const EXPECTED_CODES = Object.freeze(['ECANCELLED', 'PREVIEW_CANCELLED'])

// Codes that never become a sentence: folded into another code before they could surface
// (EHASHMISMATCH -> TRANSFER_CHECKSUM, EIO via classifyTransferError), retried before they could
// (ETARGETCHANGED: a file appeared at a download's target, and the retry picks a fresh name), or a
// bug in our own code rather than something the user did. The renderer shows its generic sentence for these and logs
// the detail. Listed here so the mapping test can assert ZERO unmapped codes rather than pin a
// number, and so copy for a code nobody can reach cannot creep back in.
/** @internal the declaration-parity guard's allow-list */
export const INTERNAL_CODES = Object.freeze([
  'EHASHMISMATCH',
  'EIO',
  'EPATH',
  'ETARGETCHANGED',
  // Identity faults: a missing key stops the worker, and a key that cannot open the identity locks
  // it. Neither is thrown to a request the user made; the locked screen reads the code from
  // identity:status and owns its copy. A worker started without a host waits for its key and says
  // so the same way, to a client that unlocks it rather than to a person.
  'IDENTITY_AWAITING_KEY',
  'IDENTITY_NO_KEK',
  'IDENTITY_PROVIDER_MISMATCH',
  'IDENTITY_UNLOCK_FAILED',
  'INVALID_ARGUMENT',
  'NOT_FOUND',
  // Refused before any UI could show it: only the host can reach the requests it guards, and a
  // future CLI renders its own text.
  'NOT_AUTHORIZED',
  // Rejected into bootstrapPromise inside the worker and never responded: the worker exits before
  // any request can be answered, so it reaches no renderer. What the user reads is the fault
  // screen's own copy (workerFault.*), not a per-request sentence.
  'PROTOCOL_MISMATCH',
  // The app seals the relay vault at every start, before a window can ask; only a client that runs
  // without the app meets this, and the command line renders its own text.
  'RELAY_SEED_NEEDS_APP',
  'REMOVABLE_OR_NETWORK',
  'TCC_GATED',
  'UNKNOWN',
])

// Declared but thrown nowhere. Kept rather than deleted: several are the
// vocabulary a planned feature will use, and deleting them would make the parity test pass by
// shrinking the contract instead of fixing the code. The test asserts this list only shrinks.
/** @internal the declaration-parity guard's allow-list */
export const UNUSED_CODES = Object.freeze([
  'INVALID_INVITE',
  'MOUNT_INSIDE_SELF',
  'PEER_NOT_AVAILABLE',
  'PREPARE_FAILED',
  'SOURCE_CHANGED',
  'SPACE_EXISTS',
  'TRANSFER_IN_PROGRESS',
  'TRANSFER_NOT_FOUND',
  'TRANSFER_RENAME_FAILED',
  'UPLOAD_FAILED',
])

// The identity faults a worker answers by locking rather than stopping: the key it was given cannot
// open this identity, which the user resolves with a recovery key. A missing key is the host's bug.
export const IDENTITY_LOCK_CODES = Object.freeze(['IDENTITY_PROVIDER_MISMATCH', 'IDENTITY_UNLOCK_FAILED'])
/** @param {unknown} code */
export const isIdentityLock = (code) => IDENTITY_LOCK_CODES.some((lock) => lock === code)
// Why identity:status reports a worker that serves recovery only: one of the locks above, or
// IDENTITY_AWAITING_KEY, a worker started without a host that has not been handed its key yet. That
// one is no lock — the identity was never tried — so nothing is recovered or set aside while it lasts.
/** @typedef {(typeof IDENTITY_LOCK_CODES)[number] | 'IDENTITY_AWAITING_KEY'} IdentityLockCode */

// Named export for the router's own use; declared inside CODES as well so the "is every
// user-visible code mapped?" ratchet can see it.
export const INVALID_ARGUMENT = CODES.INVALID_ARGUMENT
