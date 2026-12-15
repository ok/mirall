// The status vocabularies the worker produces and the renderer renders. Each is a name→value
// object so a producer imports the spelling instead of writing it, beside a frozen tuple that is
// Object.values of that object — the tuple is what types.ts derives its unions from, and deriving
// it here is what keeps the two from disagreeing.

// A file row's status, for a loose file and a folder file alike. `synced` is a copy kept on this disk
// by its share — the owner's own file, or a mirror's — and `downloaded` one the user fetched. Whose
// file it is travels beside the status, so "Shared by you" is a badge, never a status. `queued` is an
// own add waiting for a publish slot; `waiting` is a download this device asked for, held behind
// the concurrency limit until a slot frees. `detached` is this file's downloaded copy on a drive
// that is not connected, while its owner is online: its claim is kept, and the file can be
// downloaded again elsewhere. `source-missing` is a file its owner's device cannot read because the
// folder holding it is not there (an unmounted share, an unplugged disk): the owner can locate it,
// and nobody can download it until it is back.
export const FILE_STATUS = Object.freeze({
  REMOTE: 'remote',
  PREPARING: 'preparing',
  DOWNLOADING: 'downloading',
  WAITING: 'waiting',
  VERIFYING: 'verifying',
  QUEUED: 'queued',
  PUBLISHING: 'publishing',
  DOWNLOADED: 'downloaded',
  SYNCED: 'synced',
  MODIFIED: 'modified',
  UNAVAILABLE: 'unavailable',
  PAUSED_INTERRUPTED: 'paused-interrupted',
  PAUSED_OFFLINE: 'paused-offline',
  ERROR: 'error',
  DETACHED: 'detached',
  SOURCE_MISSING: 'source-missing',
})

export const BADGE_STATUS = Object.freeze({
  MINE: 'mine',
  ON_DEVICE: 'on-device',
  MODIFIED: 'modified',
  AVAILABLE: 'available',
  DOWNLOADING: 'downloading',
  WAITING: 'waiting',
  VERIFYING: 'verifying',
  PREPARING: 'preparing',
  QUEUED: 'queued',
  PUBLISHING: 'publishing',
  PAUSED: 'paused',
  OWNER_OFFLINE: 'owner-offline',
  UNAVAILABLE: 'unavailable',
  ERROR: 'error',
  DETACHED: 'detached',
  MISSING: 'missing',
  UNREACHABLE: 'unreachable',
})

export const FILE_STATUSES = Object.freeze(Object.values(FILE_STATUS))
export const BADGE_STATUSES = Object.freeze(Object.values(BADGE_STATUS))

/** @typedef {(typeof FILE_STATUSES)[number]} FileStatus */
/** @typedef {(typeof BADGE_STATUSES)[number]} BadgeStatus */

// The file statuses that mean the bytes are on this disk. A caller asking "is it here?" asks this
// rather than naming the members. MODIFIED is on the disk too: the bytes are local, they are just not
// the ones that were verified.
/** @type {ReadonlySet<string>} */
const ON_DEVICE_STATUSES = new Set([FILE_STATUS.DOWNLOADED, FILE_STATUS.SYNCED, FILE_STATUS.MODIFIED])

/** @param {string} status @returns {boolean} */
export function isOnDeviceStatus(status) {
  return ON_DEVICE_STATUSES.has(status)
}

// A mirror record's sync state, which is not a mount status: it is what the OWNER and every member
// see about a mirror, replicated in the mirror record, while a mount status is local to the device
// that holds the mount.
export const MIRROR_STATE = Object.freeze({
  SYNCING: 'syncing',
  SYNCED: 'synced',
  PAUSED: 'paused',
})

export const MIRROR_STATES = Object.freeze(Object.values(MIRROR_STATE))
/** @typedef {(typeof MIRROR_STATES)[number]} MirrorState */

// What a mirrored folder that is not complete on this device is doing, as the transfers list shows
// it beside single downloads. Local to the device, unlike the replicated MIRROR_STATE: 'waiting' is
// a mirror whose owner cannot be reached, and 'fault' one that stopped on a local fault or has only
// files left that it can no longer fetch.
export const TRANSFER_MIRROR_STATE = Object.freeze({
  SYNCING: 'syncing',
  WAITING: 'waiting',
  PAUSED: 'paused',
  FAULT: 'fault',
})

export const TRANSFER_MIRROR_STATES = Object.freeze(Object.values(TRANSFER_MIRROR_STATE))
/** @typedef {(typeof TRANSFER_MIRROR_STATES)[number]} TransferMirrorState */

// A mount's durable status, per role. Two vocabularies rather than one: 'idle' is a mirror-only
// state, and the two roles mean different things by a fault — a mirror's pause stops its loop,
// while an owner's fault only labels the last pass and the ordinary cadence keeps retrying.
//
// The transitions the tuples alone do not give:
//
//   mirror  idle → scanning → active. A fresh mount and a relocate of an enabled mount enter
//           scanning; the initial scan closes it to active. A resume writes active directly.
//           active → paused is the user's decision and only an explicit resume lifts it;
//           active → paused-enospc / paused-error / mount-point-gone is a local I/O fault — a loop
//           fault pauses the mount and stops the poll loop, an initial-scan fault records the status
//           and leaves the mount enabled. A poll tick writes status only to close what the initial
//           scan left open: the first tick that walks the catalog turns scanning or an initial-scan
//           fault into active.
//   owner   scanning → active on a clean pass, scanning → paused-* when the pass hit a fault. The
//           cadence keeps retrying either way.
//
// The two roles' status fields are differently authoritative. A MIRROR's is assigned: `enabled` is
// its loop switch, and false plus an auto-pause status is what isAutoPaused reads. An OWNER's is
// derived by contract/mount-precedence.js from the two facts beside it — `indexPaused`, the user's
// durable pause, and `lastError`, the code a fault status names itself by — so an owner's pause and
// its fault are both recorded while only one of them shows.
export const MOUNT_STATUS = Object.freeze({
  IDLE: 'idle',
  SCANNING: 'scanning',
  ACTIVE: 'active',
  PAUSED: 'paused',
  PAUSED_ENOSPC: 'paused-enospc',
  PAUSED_ERROR: 'paused-error',
  MOUNT_POINT_GONE: 'mount-point-gone',
})

// Listed rather than derived: 'idle' is mirror-only, so the owned tuple is a deliberate subset of
// the object above and not all of it.
export const OWNED_MOUNT_STATUSES = Object.freeze([
  MOUNT_STATUS.SCANNING,
  MOUNT_STATUS.ACTIVE,
  MOUNT_STATUS.PAUSED,
  MOUNT_STATUS.PAUSED_ENOSPC,
  MOUNT_STATUS.PAUSED_ERROR,
  MOUNT_STATUS.MOUNT_POINT_GONE,
])

export const FOREIGN_MOUNT_STATUSES = Object.freeze(Object.values(MOUNT_STATUS))

/** @typedef {(typeof OWNED_MOUNT_STATUSES)[number]} OwnedMountStatus */
/** @typedef {(typeof FOREIGN_MOUNT_STATUSES)[number]} ForeignMountStatus */

// The owned statuses that mean nothing is wrong. A row shows a status only when it is not one of
// these, so the pair is a vocabulary rather than two comparisons at each caller.
export const HEALTHY_OWNED_STATUSES = Object.freeze([MOUNT_STATUS.ACTIVE, MOUNT_STATUS.SCANNING])
