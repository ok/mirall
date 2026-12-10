// The closed audit vocabulary, in the contract package because the renderer needs the same kind
// names to match a search term typed in any locale against the translated labels.
// The closed audit vocabulary. A kind absent from this table is refused at write time — the
// log's value depends on the vocabulary being reviewed rather than accreted. `category` drives
// the viewer's filter; `tier` is the attribution confidence recorded with every row:
//   A — first-party: this install did it.
//   B — a peer action attributable through the handshake identity binding, or a Noise-authenticated
//       socket (handshake / membership frames, overlay serve requests).
//   C — derived from a peer's replicated bee: authorship is proven, but the timestamp is the
//       author's own clock.
// There is no tier D: what a peer does with bytes after receipt, and transfers between two
// other members, are unobservable here (overlay transfers are point-to-point — only the holder
// sees them).
export const CATEGORY = Object.freeze({
  MEMBERS: 'members',
  FILES: 'files',
  FOLDERS: 'folders',
  SECURITY: 'security',
  NETWORK: 'network',
})

/** @typedef {(typeof CATEGORIES)[number]} AuditCategory */
/** @typedef {'A' | 'B' | 'C'} AuditTier */
/** @typedef {{ category: AuditCategory, tier: AuditTier }} AuditKindSpec */

/** @type {Readonly<Record<string, AuditKindSpec>>} */
export const KINDS = Object.freeze({
  'space.created': { category: CATEGORY.MEMBERS, tier: 'A' },
  'space.joined': { category: CATEGORY.MEMBERS, tier: 'A' },
  'space.updated': { category: CATEGORY.MEMBERS, tier: 'A' },
  'space.left': { category: CATEGORY.MEMBERS, tier: 'A' },
  'invite.minted': { category: CATEGORY.MEMBERS, tier: 'A' },
  'membership.requested': { category: CATEGORY.MEMBERS, tier: 'B' },
  'membership.approved': { category: CATEGORY.MEMBERS, tier: 'A' },
  'membership.denied': { category: CATEGORY.MEMBERS, tier: 'A' },
  'membership.granted': { category: CATEGORY.MEMBERS, tier: 'B' },
  // What this device did as an owner of the space.
  'membership.removed': { category: CATEGORY.MEMBERS, tier: 'A' },
  'membership.owner_granted': { category: CATEGORY.MEMBERS, tier: 'A' },
  'membership.owner_withdrawn': { category: CATEGORY.MEMBERS, tier: 'A' },
  'membership.stepped_down': { category: CATEGORY.MEMBERS, tier: 'A' },
  // NOT a removal: this device withdrawing its own vouch, which in practice follows from
  // observing a leave. Removing a member is `membership.removed`, so copy for this kind must
  // never imply someone was removed.
  'membership.approval_revoked': { category: CATEGORY.MEMBERS, tier: 'C' },
  'member.joined': { category: CATEGORY.MEMBERS, tier: 'B' },
  'member.left': { category: CATEGORY.MEMBERS, tier: 'B' },
  // Another owner's removal of a member, read from that owner's replicated record.
  'member.removed': { category: CATEGORY.MEMBERS, tier: 'C' },
  // A role another owner changed, read the same way: of a member, or of this device's person.
  'member.owner_granted': { category: CATEGORY.MEMBERS, tier: 'C' },
  'member.owner_withdrawn': { category: CATEGORY.MEMBERS, tier: 'C' },
  'member.stepped_down': { category: CATEGORY.MEMBERS, tier: 'C' },
  'membership.owner_received': { category: CATEGORY.MEMBERS, tier: 'C' },
  'membership.owner_lost': { category: CATEGORY.MEMBERS, tier: 'C' },
  // This device's own person was removed: read from the owner's record, or told by a member that
  // refused us, whose identity is bound to the connection.
  'space.removed_from': { category: CATEGORY.MEMBERS, tier: 'B' },
  'file.shared': { category: CATEGORY.FILES, tier: 'A' },
  'file.unshared': { category: CATEGORY.FILES, tier: 'A' },
  // A file the user added that Mirall stopped adding because reading it made no progress.
  'file.share_failed': { category: CATEGORY.FILES, tier: 'A' },
  'transfer.completed': { category: CATEGORY.FILES, tier: 'A' },
  'transfer.failed': { category: CATEGORY.FILES, tier: 'A' },
  'serve.completed': { category: CATEGORY.FILES, tier: 'B' },
  // Tier C throughout: read from a peer's own replicated records. Authorship is proven by the bee
  // signature, but the timing is their clock, and we only learn of it when their append reaches us.
  'peer.file_shared': { category: CATEGORY.FILES, tier: 'C' },
  'peer.file_unshared': { category: CATEGORY.FILES, tier: 'C' },
  'share.created': { category: CATEGORY.FOLDERS, tier: 'A' },
  'share.deleted': { category: CATEGORY.FOLDERS, tier: 'A' },
  'share.mounted': { category: CATEGORY.FOLDERS, tier: 'A' },
  'share.relocated': { category: CATEGORY.FOLDERS, tier: 'A' },
  'share.renamed': { category: CATEGORY.FOLDERS, tier: 'A' },
  'mirror.created': { category: CATEGORY.FOLDERS, tier: 'A' },
  'mirror.removed': { category: CATEGORY.FOLDERS, tier: 'A' },
  'mirror.relocated': { category: CATEGORY.FOLDERS, tier: 'A' },
  'peer.share_created': { category: CATEGORY.FOLDERS, tier: 'C' },
  'peer.share_deleted': { category: CATEGORY.FOLDERS, tier: 'C' },
  'mirror.peer_mirrored': { category: CATEGORY.FOLDERS, tier: 'C' },
  'mirror.peer_unmirrored': { category: CATEGORY.FOLDERS, tier: 'C' },
  // A mirror of OUR folder reaching a complete copy — one row per mirror, never one per file.
  'mirror.peer_synced': { category: CATEGORY.FOLDERS, tier: 'C' },
  'security.serve_denied': { category: CATEGORY.SECURITY, tier: 'B' },
  'security.integrity_failure': { category: CATEGORY.SECURITY, tier: 'A' },
  'security.creator_divergence': { category: CATEGORY.SECURITY, tier: 'B' },
  'audit.suppressed': { category: CATEGORY.SECURITY, tier: 'A' },
  // Tier A: who controls this install's settings. An organization connecting, changing what it locks,
  // or being left decides what the person can change, so these are not settings housekeeping.
  'managed.joined': { category: CATEGORY.SECURITY, tier: 'A' },
  'managed.changed': { category: CATEGORY.SECURITY, tier: 'A' },
  'managed.left': { category: CATEGORY.SECURITY, tier: 'A' },
  // The log's negative space. Every kind above records something that HAPPENED, and the questions a
  // reader brings are usually about what didn't — a file that never arrived, a member who never
  // appeared. Those produce no rows at all, so silence reads as "the other side did nothing". These
  // are the one record that turns it into "nothing could happen, and here is the window", which is
  // why they clear the bar the app-housekeeping kinds below do not.
  //
  // Tier A: measured on this device, by this install.
  'network.offline': { category: CATEGORY.NETWORK, tier: 'A' },
  'network.blocked': { category: CATEGORY.NETWORK, tier: 'A' },
  'network.at_risk': { category: CATEGORY.NETWORK, tier: 'A' },
  'network.restored': { category: CATEGORY.NETWORK, tier: 'A' },
  // Tier B: the socket is Noise-authenticated and the identity bound through the handshake. NOT a
  // membership change — member.left covers leaving — and written only while OUR OWN connectivity is
  // healthy, because a blocked device makes every peer look gone.
  'network.peer_lost': { category: CATEGORY.NETWORK, tier: 'B' },
  'network.peer_back': { category: CATEGORY.NETWORK, tier: 'B' },
  // The path a connected person is reached over: one row per relayed stretch, and one when that
  // stretch ends with the person still connected directly.
  'network.peer_relayed': { category: CATEGORY.NETWORK, tier: 'B' },
  'network.peer_direct': { category: CATEGORY.NETWORK, tier: 'B' },
  // Tier A: this install changed its relay. Unlike the settings listed as absent below, this is not
  // housekeeping: a relay decides who can see that two devices are connected, when, and how much
  // passes between them, and it is the "your relay" every relayed row names.
  'relay.added': { category: CATEGORY.NETWORK, tier: 'A' },
  'relay.replaced': { category: CATEGORY.NETWORK, tier: 'A' },
  'relay.removed': { category: CATEGORY.NETWORK, tier: 'A' },
  'relay.turned_on': { category: CATEGORY.NETWORK, tier: 'A' },
  'relay.turned_off': { category: CATEGORY.NETWORK, tier: 'A' },
  'relay.mode_changed': { category: CATEGORY.NETWORK, tier: 'A' },
})

// Absent on purpose — a kind that can never fire still shows in the search labels and the i18n
// catalogue:
//   invite.revoked      the only revoke path is the expiry sweep (housekeeping, not a user act)
//   share.unmounted     owned-folder:delete already records share.deleted
//   network.unknown     an unknown verdict is boot, suspend or a forming consensus — one empty
//                       row per launch
//   any canary kind     reachability.js: a canary failure is indistinguishable from OUR seeder
//                       being down, so it may confirm a verdict but never create one — a row
//                       would blame the user for our outage
//   app.updated, app.worker_crashed, storage.cleanup, settings.download_folder, feedback.sent
//                       app housekeeping, not "which user did what in a space"
//   per-file folder sync  the deliberate act is mounting (share.mounted carries the totals); the
//                       reconcile and the watcher's per-file publishes produce no rows

// Did the described act succeed? The viewer badges a row on this alone, so the vocabulary is
// closed exactly as the kinds are: buildRecord refuses a spelling absent from it rather than
// defaulting, because a denial stored as `ok` claims the opposite of what happened.
export const OUTCOME = Object.freeze({ OK: 'ok', DENIED: 'denied', ERROR: 'error' })

// Whom a row attributes its act to: this install, an identified peer, or the app acting on its
// own. The renderer picks the sentence, the avatar and the name snapshot from it.
export const ACTOR_TYPE = Object.freeze({ SELF: 'self', PEER: 'peer', SYSTEM: 'system' })

// What a row points AT, as distinct from whom it attributes the act to. Closed like the kinds and
// the outcomes: the viewer groups and links rows on this field, so a spelling it does not know
// renders as a row no filter can reach.
export const TARGET_KIND = Object.freeze({
  FILE: 'file',
  INVITE: 'invite',
  MEMBER: 'member',
  ORGANIZATION: 'organization',
  RELAY: 'relay',
  SHARE: 'share',
  SPACE: 'space',
})

export const CATEGORIES = Object.freeze(Object.values(CATEGORY))
export const OUTCOMES = Object.freeze(Object.values(OUTCOME))
export const ACTOR_TYPES = Object.freeze(Object.values(ACTOR_TYPE))
export const TARGET_KINDS = Object.freeze(Object.values(TARGET_KIND))
/** @typedef {(typeof OUTCOMES)[number]} AuditOutcome */
/** @typedef {(typeof ACTOR_TYPES)[number]} AuditActorType */
/** @typedef {(typeof TARGET_KINDS)[number]} AuditTargetKind */

// What "Check a File" concludes about a local file. IDENTICAL: a transfer row carries its content
// hash. DIFFERENT: none does, but a transfer row names a file of the same name. NOT_FOUND: neither.
// UNCONFIRMED: none does, and the log left some transfer rows out (audit.suppressed counts them
// instead), so the file may be one of those and neither of the two answers above can be given.
export const FILE_CHECK_VERDICT = Object.freeze({
  IDENTICAL: 'identical',
  DIFFERENT: 'different',
  NOT_FOUND: 'not-found',
  UNCONFIRMED: 'unconfirmed',
})
export const FILE_CHECK_VERDICTS = Object.freeze(Object.values(FILE_CHECK_VERDICT))
/** @typedef {(typeof FILE_CHECK_VERDICTS)[number]} FileCheckVerdict */

/** @param {string} kind */
export function isKnownKind(kind) {
  return Object.hasOwn(KINDS, kind)
}

// No fallback on either accessor: buildRecord rejects an unknown kind before these are
// reached, and a silent default would let a typo'd kind land in a bucket the viewer's filter
// can never surface.
/** @param {string} kind */
export function categoryOf(kind) {
  return KINDS[kind].category
}

/** @param {string} kind */
export function tierOf(kind) {
  return KINDS[kind].tier
}

// The kinds pushed to the renderer as `event:activity` the moment they are recorded, which is what
// desktop notifications are raised from. Pushed even while recording is switched off: the log is a
// history the user can disable, notifications are a separate preference.
export const NOTIFIABLE_KIND = Object.freeze({
  PEER_FILE_SHARED: 'peer.file_shared',
  PEER_SHARE_CREATED: 'peer.share_created',
  SERVE_COMPLETED: 'serve.completed',
  MIRROR_PEER_SYNCED: 'mirror.peer_synced',
  PEER_LOST: 'network.peer_lost',
  PEER_BACK: 'network.peer_back',
})
export const NOTIFIABLE_KINDS = Object.freeze(Object.values(NOTIFIABLE_KIND))

// The kinds that make a space active, which orders the spaces list. They count whether or not the
// log records them. Content and membership count; connectivity, security and settings do not, or a
// member's connection dropping would reorder the list all day. space.left and space.removed_from count
// for nothing: the space is going away.
export const SPACE_ACTIVITY_KINDS = Object.freeze([
  'space.created', 'space.joined', 'space.updated',
  'membership.requested', 'membership.approved', 'membership.denied', 'membership.granted',
  'membership.approval_revoked',
  'membership.removed', 'membership.owner_granted', 'membership.owner_withdrawn', 'membership.stepped_down',
  'member.joined', 'member.left', 'member.removed',
  'member.owner_granted', 'member.owner_withdrawn', 'member.stepped_down', 'membership.owner_received', 'membership.owner_lost',
  'file.shared', 'file.unshared', 'transfer.completed',
  'peer.file_shared', 'peer.file_unshared',
  'share.created', 'share.deleted', 'share.mounted', 'share.relocated', 'share.renamed',
  'mirror.created', 'mirror.removed', 'mirror.relocated',
  'peer.share_created', 'peer.share_deleted',
  'mirror.peer_mirrored', 'mirror.peer_unmirrored', 'mirror.peer_synced',
])
