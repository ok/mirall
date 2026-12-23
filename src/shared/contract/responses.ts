// What each request resolves with, and the domain shapes those responses carry. Errors are out of
// band — a thrown AppError becomes { id, error, code } — so a response type describes success only.
//
// The shapes live here rather than in the renderer because they are the WIRE, and the wire is the
// contract's to describe: a second client generating types from it needs them, and the renderer is
// one consumer of the same vocabulary. src/renderer/types/types.ts re-exports every name it used to
// own, so the ~100 sites that import from there are untouched.
//
// Read by both ends. The renderer's request() resolves with RequestResponse[K], and the worker's
// ipc.handle(name, fn) only accepts a handler whose result is RequestResponse[name]; every handler
// module is type-checked by tsconfig.worker.json. The producer side binds only where the result has a
// type: a handler returning a value inferred as `any` from an untyped data-layer callee is not held
// until that callee is typed. The map at the bottom is total over RequestName by construction, so a
// request with no response cannot compile.
import type { FILE_STATUSES, OWNED_MOUNT_STATUSES, FOREIGN_MOUNT_STATUSES, MIRROR_STATES, TRANSFER_MIRROR_STATES } from './statuses.js'
import type { CATEGORIES, OUTCOMES, ACTOR_TYPES, TARGET_KINDS, FILE_CHECK_VERDICTS } from './audit-kinds.js'
import type { CANARY_STATES } from './reachability.js'
import type { DENY_OUTCOMES } from './deny-outcome.js'
import type { TIP_ORDER } from './tips.js'
import type { RESTORE_VERDICTS } from './restore-verdict.js'
import type { TWIN_REASONS } from './twin-reason.js'
import type { MemberReach } from './member-reach.js'
import type { RequestName } from './requests.js'
import type { RelayMode } from './relay-apply.js'
import type { ManagedSettingKey } from './managed-settings.js'
import type { PathHost } from './paths.js'
import type { PersonKey, PrincipalRef } from './principals.js'
import type { IdentityLockCode } from './errors.js'

/** A command that succeeded and has nothing to report. */
export interface Ack { ok: true }

// Our own identity, and the one shape that answers all three principal questions about it. The
// three keys resolve to one value today; they are separate fields so a consumer never has to assume
// that stays true.
export interface Profile extends PrincipalRef {
  displayName: string
  avatar: string | null
}

type MemberStatus = 'pending' | 'approved'

export interface SpaceMember {
  publicKey: PersonKey
  displayName: string
  online?: boolean
  // Folded in by useMembers from members:reach, as `online` is from members:online. Null wherever
  // that map has no entry for the member (network/member-reach.js says when it has none).
  reach?: MemberReach | null
  avatar?: string | null
  status?: MemberStatus
  looseCatalogKey?: string
  looseCatalogKeyEnc?: string
  looseCatalogEpoch?: number
  // Present (true) only on the inviter an invite named, until the fold or an admitted handshake
  // confirms them. Display only: it carries no membership authority.
  unverified?: boolean
}

// The slim roster shape spaces:list ships (no avatar / catalog-key fields — those are heavy or
// worker-internal); the full SpaceMember roster comes from the per-space space:members request.
interface SpaceMemberSummary {
  publicKey: PersonKey
  displayName: string
  online?: boolean
  status?: MemberStatus
  // Set as on SpaceMember.
  unverified?: boolean
}

export interface JoinRequest {
  publicKey: PersonKey
  displayName: string
  avatar?: string | null
  /** Set when an owner removed this person and they ask to come back; only owners are shown it. */
  removedBy?: { publicKey: PersonKey, displayName: string | null }
}

// A space an owner removed this person from. It is on this device as a notice only, until seen.
export interface RemovedSpace {
  spaceId: string
  name: string
  icon: string | null
  /** Epoch ms this device learned of the removal. */
  at: number
  removedBy: { publicKey: PersonKey, displayName: string | null, avatar: string | null } | null
}

// The answer `members:reach` gives, folded per person by network/member-reach.js.
export interface MembersReach {
  members: Record<PersonKey, MemberReach>
}

export interface Space {
  spaceId: string
  name: string
  icon: string
  topic: string
  created: string
  members: SpaceMemberSummary[]
  favorite?: boolean
  schemaVersion?: number
  status?: 'pending' | 'approved'
  pendingCount?: number
  memberCount?: number
  creatorDivergence?: boolean
  /** The folder this space downloads into on this device; every space has one. */
  downloadFolder: string
  /** Epoch ms this device last saw activity in the space, or the time it created or joined it. */
  lastActivity: number
}

export type FileStatus = (typeof FILE_STATUSES)[number]

// One file row, whichever listing built it. The leaf types add what identifies the row in its own
// listing; everything a row says about the file is here. Every field a producer always sets is
// required, and absence is `null`, so a second client generating from this file sees no tri-state.
export interface ContentRow {
  size: number
  // '' while the owner is still hashing.
  hash: string
  mtime: number
  status: FileStatus
  // Where this file's bytes are on the worker's host: an own file's source or mount path, a
  // consumer's verified copy, or a copy on a drive that is not connected (status 'detached'); null
  // when there are none.
  localPath: string | null
  verified?: boolean
  pendingBytes?: number
  errorCode?: string
  // Absent on an own row: nothing is fetched.
  transferId?: string
}

// A files:list row. `path` is the drive path ('/' + name): the row's key, its decoration key and
// what the files:* verbs take.
export interface FileEntry extends ContentRow {
  path: string
  owner: { displayName: string; publicKey: PersonKey }
  sharedByCount?: number
}

// Sender-side download indicator. Summary is the always-on aggregate (who + how
// far, drives the collapsed avatar stack); PeerDownloadPeer is one expanded row.

export interface MirrorParticipant {
  mirrorer: PersonKey
  shareId: string
  state: (typeof MIRROR_STATES)[number]
  mountedAt: number
  updatedAt: number | null
}

type ShareType = 'owned-folder'

export interface Share {
  id: string
  type: ShareType
  /** The immutable on-disk folder name. Also the first segment of the consumer drive path, so it
   *  keys download claims and pending transfers — never rewrite it. `displayName` is the label. */
  name: string
  displayName?: string
  owner: string
  spaceId: string
  createdAt: number
  deletedAt?: number
  /** Set on another member's folder whose owner says it cannot read it right now. */
  sourceMissing?: boolean
}

export type OwnedMountStatus = (typeof OWNED_MOUNT_STATUSES)[number]

export interface OwnedFolderMount {
  // Whose disk mountPath is on. Tagged as the record crosses the wire, never in the store.
  host: PathHost
  spaceId: string
  shareId: string
  mountPath: string
  ignore: string[]
  createdAt: number
  lastScanCompletedAt?: number
  status?: OwnedMountStatus
  lastError?: string | null
  indexPaused?: boolean
  mountPointMissing?: boolean
}

export type ForeignMountStatus = (typeof FOREIGN_MOUNT_STATUSES)[number]

export interface ForeignFolderMount {
  // Whose disk mountPath is on. Tagged as the record crosses the wire, never in the store.
  host: PathHost
  spaceId: string
  shareId: string
  mountPath: string
  enabled: boolean
  attachedAt: number
  initialScanCompletedAt?: number
  status?: ForeignMountStatus
  lastError?: string | null
}

// A share:list-files row.
export interface ShareFileRow extends ContentRow {
  relPath: string
  // Derived from an enabled mirror on this device, whose next pass restores the owner's version.
  mirrored?: boolean
}


interface MountValidationAdvisory {
  code: string
  message: string
}

export interface MountValidationResult {
  mountPath: string
  host: PathHost
  advisories: MountValidationAdvisory[]
}

interface ScanPreviewEntry {
  relPath: string
  size: number
  conflict?: boolean
}

// What a folder holds that its share does not, by reason: links (never followed), special files
// (sockets, pipes, devices), files that cannot be read, and names no share can carry.
export interface LeftOut {
  links: number
  special: number
  unreadable: number
  names: number
}

type ScanPreviewFlow = 'add-owned-folder' | 'mount-foreign-folder' | 'move-foreign-folder'

export interface ScanPreview {
  flow: ScanPreviewFlow
  toUpload: number
  toDownload: number
  conflicts: number
  existingAtDestination: number
  totalBytes: number
  perFile: ScanPreviewEntry[]
  perFileOmitted?: boolean
  // The folder's total file count against the limit, so the confirmation step can act before the
  // user commits. Both flows carry it; only the owned one can REFUSE on overFileLimit, because
  // mounting a peer share creates no share of your own.
  totalFiles?: number
  fileLimit?: number
  overFileLimit?: boolean
  // What the folder holds that sharing it leaves out. Null for a mirror, which leaves nothing out.
  leftOut: LeftOut | null
  // False when the mirror's read of the owner's catalog could not finish, or the owner's share record
  // could not be read: the counts cover part of the folder. Owner presence is not consulted, as for
  // FolderInfo. Always true for a local disk walk.
  complete: boolean
}

export type CanaryState = (typeof CANARY_STATES)[number]

export interface CanaryResult {
  state: CanaryState
  at: number
  stage1?: { announceRecords: number; ms: number }
  stage2?: { dials: number; opened: number; ms: number }
}

export type AuditCategory = (typeof CATEGORIES)[number]
type AuditTier = 'A' | 'B' | 'C'
type AuditOutcome = (typeof OUTCOMES)[number]

interface AuditParty {
  type: (typeof ACTOR_TYPES)[number]
  key: PersonKey | null
  name: string | null
}

export interface AuditSpaceRef {
  id: string
  name: string | null
}

interface AuditTargetRef {
  kind: (typeof TARGET_KINDS)[number]
  id: string | null
  name: string | null
}

// One transfer's speed over its own time, start to end in equal steps: bytes per second per step,
// null for a step inside a pause. `gaps` are the pauses as [from, to].
export interface TransferCurve {
  rates: (number | null)[]
  gaps: [number, number][]
}

// How long a transfer took and how fast it went. `activeMs` leaves out the pauses; `bytes` are the
// bytes this transfer moved; `peakRate` is the best five-second average, in bytes per second.
export interface TransferTiming {
  startedAt: number
  endedAt: number
  activeMs: number
  bytes: number
  pauses: number
  peakRate: number | null
  curve: TransferCurve | null
}

export interface AuditEntry {
  v: number
  seq: number
  ts: number
  tzOffset: number
  kind: string
  category: AuditCategory
  tier: AuditTier
  outcome: AuditOutcome
  code: string | null
  installId: string | null
  actor: AuditParty | null
  space: AuditSpaceRef | null
  target: AuditTargetRef | null
  subject: Record<string, string | number | boolean | null> | null
  timing?: TransferTiming | null
  search: string
}

// The `event:activity` push: a notifiable row as it is recorded, without its place in the log.
export type ActivityEvent = Pick<AuditEntry, 'kind' | 'ts' | 'actor' | 'space' | 'target' | 'subject'>

export interface AuditPage {
  entries: AuditEntry[]
  nextCursor: number | null
}

// `audit:check-file`: what the Activity Log says about one local file. `matches` are the transfer
// rows that decided the verdict, newest first; `sha256` is the fingerprint a person can reproduce
// with any standard tool.
export interface FileCheckResult {
  verdict: (typeof FILE_CHECK_VERDICTS)[number]
  sha256: string
  size: number
  modifiedAt: number
  matches: AuditEntry[]
}

export interface FileCheckProgress {
  checkId: string
  bytes: number
  total: number
}

export interface AuditConfig {
  enabled: boolean
  retentionDays: number
  maxEntries: number
  /** The organization keeps recording on, so the log cannot be deleted or capped lower. */
  deleteLocked: boolean
}

export interface AuditStats {
  count: number
  oldestTs: number | null
  newestTs: number | null
  oldestSeq: number | null
  newestSeq: number | null
}

export interface AuditActorRef {
  key: string
  name: string | null
}

// ---- shapes no renderer type covered -------------------------------------

// The raw space record create/join/update hand back, before slimSpaces has been over it: no counts
// yet, and it carries worker-internal fields the slim shape drops.
export interface SpaceRecord {
  spaceId: string
  name: string
  icon: string
  topic: string
  created: string
  members: SpaceMember[]
  schemaVersion?: number
  downloadFolder: string
  status?: 'pending' | 'approved'
}

// Why an owner action on a member is not available, as the member list and the commands both
// answer it: the viewer holds no owner role, a more senior owner (`by`) stands in the way, the space
// would be left without an owner, or the action does not apply to oneself.
export type MemberActionBlock = { block: 'not-owner' | 'senior' | 'last-owner' | 'self', by?: PersonKey }

// Roles in one space, as this device has settled them. Null while the space's records have not been
// read yet. `enforcesRemoval` is false for a member on a build that does not apply removals; the
// blocks say what the viewer may do about each member, null meaning the action is open.
export interface SpaceMemberRole {
  publicKey: PersonKey
  role: 'owner' | 'member'
  enforcesRemoval: boolean
  roleChange: MemberActionBlock | null
  removal: MemberActionBlock | null
}
export type SpaceMemberRoles = { viewerIsOwner: boolean, leave: MemberActionBlock | null, members: SpaceMemberRole[] } | null

/** `false` when there is no key to grant with; otherwise whether the grant reached the peer. */
export type ApproveMemberResult = false | { granted: true, delivered: boolean }

type DenyOutcome = (typeof DENY_OUTCOMES)[number]
export type DenyMemberResult = { outcome: DenyOutcome }

// What a file listing answers: the rows, and what the rows are short of. `complete` is false when
// the rows are not the whole set — for a folder, a peer read that did not finish or found no
// blocks; for loose files, a member who is online whose read did not finish. `truncated` is the
// worker's fact, never inferred from `total` (an incomplete read makes `total` partial too).
export interface ContentListing {
  complete: boolean
  total: number
  totalBytes: number
  truncated: boolean
  fileLimit: number | null
}

export interface LooseFileListing extends ContentListing {
  entries: FileEntry[]
}

export interface ShareFileListing extends ContentListing {
  entries: ShareFileRow[]
}

// A subfolder in a share:list-folder answer, with what lies below it: files, their size, the
// folders, how many files their owner is still preparing, and how many this device holds or is
// fetching. `onDevice` counts by this device's records, not by the files on its disk.
export interface ShareFolderRow {
  name: string
  path: string
  fileCount: number
  totalBytes: number
  folderCount: number
  preparing: number
  onDevice: number
  downloading: number
}

// One page of one folder. `folders` come with the page at offset 0 only; `entries` are the files
// directly in the folder from `offset` on, in listing order; `count` is how many such files the
// folder holds, so any page of it can be asked for; a `limit` of 0 asks for the numbers alone. `total`
// and `totalBytes` describe what the filter keeps in the whole share. `complete` is false when the
// owner's catalog could not be read whole: the page and the numbers are then a floor.
export interface ShareFolderListing {
  dir: string
  folders: ShareFolderRow[]
  entries: ShareFileRow[]
  offset: number
  count: number
  complete: boolean
  total: number
  totalBytes: number
  // Of those, the files and bytes this device holds, by its records.
  onDevice: number
  onDeviceBytes: number
}

// What changed in a share's listing since the token a reader holds. 'rows': `rows` are the files
// that changed, as they are now; `folders` the folder rows above them; `relisted` the folders whose
// files or subfolders came or went, whose pages the reader reads again. 'many': more files changed
// than one answer lists. 'unknown': the listing cannot be followed from that token. For 'many' and
// 'unknown' the three lists are empty and the reader reads its pages again. The numbers describe
// what the filter keeps in the whole share, and `token` is what to ask from next.
export interface ShareFolderChanges {
  token: string
  kind: 'rows' | 'many' | 'unknown'
  rows: ShareFileRow[]
  folders: ShareFolderRow[]
  relisted: string[]
  total: number
  totalBytes: number
  onDevice: number
  onDeviceBytes: number
}

// `complete` is false when the owner's catalog read could not finish: the counts are a floor. Owner
// presence is deliberately not consulted: the reader is about to mirror, and a floor matters even
// while the owner is away.
export interface FolderInfo { fileCount: number, totalBytes: number, blobsLength: number | null, complete: boolean }

/** Present when the download named a folder and that folder became the space's. A request that throws moved nothing. */
interface FolderChange { folderChanged?: true }

/** A loose download: queued behind the engine, dropped (removed by its owner, or its intent could not be kept), or started with a landing path. */
export type LooseDownloadResult = FolderChange & (
  | { queued: true, refused?: true }
  | { queued: false }
  | { transferId: string, finalPath: string }
)

/** A share read: already ours, refused because a mirror syncs it, queued, dropped (removed by its owner, or its intent could not be kept), or started. */
export type ShareDownloadResult = FolderChange & (
  | { ok: true, alreadyOwned: true }
  | { ok: true, mirrored: true }
  | { queued: true, refused?: true }
  | { queued: false }
  | { transferId: string, finalPath: string }
)

/**
 * A batch download: refused whole because a mirror syncs the folder, or counted per file —
 * started on the bulk lane, already on this device, waiting for an unreachable owner, removed by
 * its owner, or failed to start (refused by its own preflight, or a destination it cannot take).
 */
export type BatchDownloadResult = FolderChange & (
  | { mirrored: true }
  // `cancelled`: the listing's downloads were cancelled while this batch was still starting its
  // files, so the counts cover only what it reached, and none of that is left running.
  | { started: number, alreadyHere: number, waitingOnOwner: number, removed: number, failed: number, cancelled?: boolean }
)

// A member's share rows under way, and what its batches have not handed to the download engine
// yet. `bytes` is null while a batch is still reading what it has to fetch, and `run` when no batch
// has a file open.
export interface ShareUnderWay {
  entries: ShareFileRow[]
  notStarted: { files: number, bytes: number | null }
  run: DownloadRun | null
}

// What the batches of a listing asked for, whichever client asked, and what of it has finished.
export interface DownloadRun { files: number, bytes: number, finished: number, finishedBytes: number }

// A batch the worker accepted, told to the client that asked for it before the first file starts:
// starting them takes as long as the batch is large, and the strip covers the batch from the press.
// Its event is a progress event by name, so it is never replayed: a batch named again to a client
// that reconnected would count as still starting, with no request left to say it has.
export interface DownloadBatchStarted { spaceId: string, shareId: string, relPaths: string[], bytes: number }

// What a selection rule covers in a member's share. `onDevice` goes by this device's records;
// `download` is what a batch would still ask for. `complete` is false when the owner's catalog
// could not be read to its end: the numbers are a floor.
export interface ShareSelectionSummary {
  count: number
  bytes: number
  hidden: number
  onDevice: number
  download: number
  downloadBytes: number
  complete: boolean
}

// A batch asked for by rule also says which files it asked for, so the strip can follow them. One
// answered on acceptance names none, and says how many files the rule reached that the owner is still
// `preparing`: those are not part of the batch.
export type SelectionDownloadResult = BatchDownloadResult & { relPaths?: string[], bytes?: number, preparing?: number }

export interface OwnedMountResult { mount: OwnedFolderMount, advisories: MountValidationAdvisory[] }
export interface ForeignMountResult { mount: ForeignFolderMount, advisories: MountValidationAdvisory[] }
export interface ShareAndMountResult extends OwnedMountResult { share: Share }

export type AnyMount =
  | (OwnedFolderMount & { role: 'owned-folder' })
  | (ForeignFolderMount & { role: 'foreign-folder' })

export interface IndexStatus {
  queued: number
  running: number
  stalled: number
  done: number
  failed: number
  totalOnDisk: number | null
  bytesQueued: number
  // Files new to the folder that are held back because it is at its file limit, and that limit
  // (null when there is none).
  waiting: number
  fileLimit: number | null
  // Files still shared that are not back in the folder since it was restored from a backup.
  missing: number
  adding: number
  order: string
  concurrency: number
}

export interface PauseIndexResult { cancelled: unknown, paused: true, mountPointGone: boolean }
export interface ResumeIndexResult { resumed: true, deep: boolean }

export interface ServeSummary {
  spaceId: string
  path: string
  peers: PersonKey[]
  bytes: number
  total: number
  pausedKeys: PersonKey[]
  // Members waiting on the file while we are still hashing it. Never in `peers`, never in the sums.
  waitingKeys: PersonKey[]
}

// A member confirmed to hold a verified copy of one of our files: the latest version they reported,
// so a row whose hash differs from the file's current one is an earlier version. `path` is the path
// the file's row is keyed by: '/'-rooted for a loose file, the share-relative path in a folder.
export interface FileRecipient {
  shareId: string
  path: string
  personKey: PersonKey
  contentHash: string
  ts: number
  durationMs: number | null
  rate: number | null
}

// One download on the transfers page: the row its own listing would show, with what names the file
// outside that listing. A folder row carries its folder's name; a loose row has none.
export type TransferDownload =
  | { kind: 'loose', shareId: string, ownerKey: PersonKey, folder: null, file: FileEntry }
  | { kind: 'share', shareId: string, ownerKey: PersonKey, folder: string, file: ShareFileRow }

// A file members are fetching from this device. `size` is the file's size, which the summary's
// sums across downloaders are not.
export interface TransferServing extends ServeSummary { shareId: string, size: number }

// A folder this device mirrors that is not complete here: one row for the folder, whatever number
// of its files is still to come. `faultCode` names a local fault that stopped it, and is null for a
// folder whose remaining files it has stopped asking for, which `blocked` counts.
export interface TransferMirror {
  shareId: string
  ownerKey: PersonKey
  ownerName: string
  name: string
  state: (typeof TRANSFER_MIRROR_STATES)[number]
  faultCode: string | null
  blocked: number
}

// `downloads` may be cut to the request's limit of rows per status; `downloadCounts` counts them all.
export interface TransferSpace { spaceId: string, downloads: TransferDownload[], downloadCounts: Partial<Record<FileStatus, number>>, serving: TransferServing[], mirrors: TransferMirror[] }

// One point of the transfer rate history: bytes per second down and up, averaged over the step
// that ends at `t`.
export interface TransferRateSample { t: number, down: number, up: number }

// How many downloads and mirrored folders a pause-all or resume-all reached.
export interface TransferBulkResult { count: number }

export interface ServeDetailPeer { personKey: PersonKey, bytes: number, total: number, paused: boolean, waiting: boolean }
export interface ServeDetailSnapshot { peers: ServeDetailPeer[] }

export interface AuditExport { version: number, exportedAt: number, entries: AuditEntry[] }
export interface AuditPurgeResult { purged: number }

export interface RelaySlot {
  publicKey: string
  kind: 'open' | 'private'
  label: string
  enabled: boolean
  lastTest: { at: number, ok: boolean } | null
}

export interface NetworkSettings { downloadKBps: number, uploadKBps: number, relayMode: RelayMode, relay: RelaySlot | null }

/**
 * `downloads.folder` seeds spaces created or joined from now on (the stored one, or the host's
 * default when isDefault); `recent` is this device's last download folders, newest first.
 */
export interface WorkerSettings {
  downloads: { folder: string, isDefault: boolean, recent: string[] }
  network: NetworkSettings
  links: { baseUrl: string }
  /** How the worker's host writes a path: every path in a response is the worker's. */
  hostPaths: { home: string, sep: string, caseFolds: boolean }
}

export interface RelayApplyResult {
  ok: true
  applied: number
  reason?: string
  mismatch: 'stale-relayed' | 'stale-direct' | 'replaced-relay' | null
  reconnected: boolean
  identityChanged: boolean
  network: NetworkSettings
}

export interface RelayTestResult { ok: boolean, reason?: string }

export type RelayTicketRefusal = 'invalid-format' | 'unsupported-version' | 'checksum-failed' | 'incomplete-invite'
export type RelayTicketCheck =
  | { ok: true, kind: 'open' | 'private', publicKey: string }
  | { ok: false, code: RelayTicketRefusal }

export interface ManagedOrganization { name: string, supportUrl: string | null, supportEmail: string | null }

/** The organization managing this install, or null on every install without an accepted license. */
export interface ManagedView {
  organization: ManagedOrganization
  /** The only list of locked keys the renderer reads. */
  locked: ManagedSettingKey[]
  updatedAt: number
  /** The organization's backup folder resolved for this device, or null when it sets none. */
  backupFolder: string | null
  /** The locked values the Organization page names; null where the key is not locked. */
  values: { relayMode: RelayMode | null, retentionDays: number | null }
  /** The Console answered that this computer's license is revoked; its configuration stays applied. */
  revoked: boolean
  /** Where the organization's administrators manage it, or null when its configuration names no address. */
  consoleUrl: string | null
}

export type ManagedPreview =
  | { kind: 'ready', organization: ManagedOrganization, alreadyConnected: boolean, replaces: string | null }
  | { kind: 'no-configuration' }
  | { kind: 'unreachable' }
  | { kind: 'invalid' }

export type ReconnectResult =
  | { ok: false, throttled: true }
  | { ok: true, control: number, content: number }

// Whether the relay in force needs a new worker to present the right identity, and whether a
// transfer is moving, which the restart waits out.
export interface RelayRestart { owed: boolean, transfersMoving: boolean }

/** Narrower than the full Liveness shape: this handler reports no interfaceKind. */
export interface LivenessCheck { failures: number, checkedAt: number }

// The worker's half of the diagnostics bundle; the client splices its own logs onto it. The shape
// is large and still moving, so the members that are settled are named and the rest are honest
// about being open rather than described wrongly.
export interface WorkerDiagnostics {
  schema: number
  generatedAt: number
  redacted: boolean
  reference: string | null
  app: { version: string, channel: string, build: string }
  system: { platform: string, release: string, arch: string }
  verdict: { current: unknown, history: unknown[] }
  sweeps: unknown[]
  network: Record<string, unknown>
  canary: unknown
  liveness: unknown
  relaying: unknown
  relay: Record<string, unknown>
  requests: { metrics: Record<string, unknown>, failures: Record<string, number> }
  health: Record<string, unknown>
  spaces: { count: number, topics: unknown[] }
}


export interface SpaceStorageUsage {
  spaceId: string
  name: string
  ownCatalogBytes: number
  memberCatalogBytes: number
}

// otherBytes is whatever no category claims, so the parts sum to totalDiskUsage — except when the
// estimates overshoot the total, where otherBytes is 0 and the parts exceed it. `spaces` is largest
// first; a space whose record has no name yet carries ''. `folderBytes` is the whole data folder
// around the store: app updates, keys and caches included. historyBytes and reclaimableBytes come
// from the last history measurement (historyMeasuredAt, null before the first one); reclaimableBytes
// is what a "Free up" would have the next boot rewrite away.
export interface StorageInfo {
  totalDiskUsage: number
  storagePath: string
  folderBytes: number
  folderPath: string
  host: PathHost
  spaces: SpaceStorageUsage[]
  indexBytes: number
  activityLogBytes: number
  downloadHistoryBytes: number
  historyBytes: number
  otherBytes: number
  historyMeasuredAt: number | null
  reclaimableBytes: number
  freeUpMinBytes: number
}

export interface FreeUpResult { restartRequired: boolean, requested: string[] }

// `complete` is false when an own share was skipped, or when the read of a share whose owner is
// online could not finish: the totals are a floor. An offline owner's read always stalls, so it does
// not count, the same rule as the loose listing's `complete`.
export interface SpaceStorageSummary { totalBytes: number, onDeviceBytes: number, complete: boolean }
export interface RootsStatus { unavailable: string[], host: PathHost }
/** Every folder the host may show a reveal under: each download folder and each mount path. */
export interface RevealRoots { roots: string[], host: PathHost }

// Where a reveal lands on the worker's disk. `exists: false` means the file is not there but its
// folder is, and the client shows the folder; a target with neither is an error, never an answer.
export interface RevealTarget { path: string, exists: boolean, host: PathHost }
export interface VerboseState { verbose: boolean }
export interface PingResult { pong: true, timestamp: number }
export interface ResumeResult { epoch: string, head: number, gap: boolean, replayed: number }

// ---- the map --------------------------------------------------------------

export type RestoreVerdict = (typeof RESTORE_VERDICTS)[number]

/** A restored profile catching up with the peers that hold it; `released` once writes may resume. */
export interface RestoreProgress {
  verdict: RestoreVerdict
  length: number
  target: number
  released: boolean
}

/** What a restore is still confirming: the profile's progress (null when this worker did not hold it), and the spaces whose own catalog is held. `source` is how the device was restored. */
export interface RestoreStatus {
  source: 'backup' | 'key'
  profile: RestoreProgress | null
  heldSpaceIds: string[]
}

export type TwinReason = (typeof TWIN_REASONS)[number]

/** Why this installation stopped writing its identity's records, since when, and whether the other installation is still connected. */
export interface TwinStatus {
  reason: TwinReason
  since: number
  connected: boolean
}

/** Whether this worker could open its identity; `code` names why not, `restore` what a restore is still confirming, `twin` why its writes are stopped. */
export interface IdentityStatus {
  locked: boolean
  code: IdentityLockCode | null
  restore: RestoreStatus | null
  twin: TwinStatus | null
}

/** The key the backup keeps: when it was made, whether the folder holds it, when its passphrase was last confirmed, and whether the passphrase check is offered. */
export interface BackupKeyStatus {
  createdAt: string | null
  inFolder: boolean
  checkedAt: number | null
  reminders: boolean
}

/** The local backup as this worker runs it; `off` before a backup is set up, `paused` while a restore is catching up, `suspect` the reasons the latest snapshot looks like a loss, `prompt` the question due on the Spaces screen, `stale` no success for ten days, `verdict` how protected this device is (null when off or paused). */
export interface BackupStatus {
  folder: string | null
  repoId: string | null
  state: 'off' | 'paused' | 'idle' | 'running' | 'error'
  lastSuccessAt: number | null
  lastSnapshot: string | null
  lastError: string | null
  suspect: string[] | null
  key: BackupKeyStatus
  prompt: 'offer' | 'check' | null
  stale: boolean
  verdict: 'protected' | 'at-risk' | 'stopped' | null
  verdictReason: 'not-set-up' | 'required-not-set-up' | 'failing' | 'first-backup' | 'key-not-in-folder' | 'unconfirmed' | 'stale' | 'no-key' | 'offline' | null
}

/** The feature tip due on the Spaces screen, or none; `context` names the space or folder the tip is about. */
export interface TipStatus {
  tip: (typeof TIP_ORDER)[number] | null
  context: { spaceId?: string; spaceName?: string; folder?: string; shareId?: string }
}

/** A folder offered for a new backup: whether it shares the disk of Mirall's data, and whether it holds other files. */
export interface BackupFolderCheck {
  folder: string
  sameDisk: boolean
  otherFiles: boolean
}

/** Lines of the back end's own log, oldest first. */
export interface LogLines {
  lines: { at: number; level: 'info' | 'warn' | 'error'; text: string }[]
}

/** What a backup folder shows before any passphrase: a backup, the date of the key it keeps, and its newest snapshot's time. */
export interface BackupPeek {
  backup: boolean
  keyCreatedAt: string | null
  lastBackupAt: string | null
}

/** A snapshot a recovery key can restore; `suspect` names why it looks like a loss. */
export interface RestorableSnapshot {
  name: string
  createdAt: string
  suspect: string[] | null
  spaces: number | null
  appVersion: string | null
  beforeLoss: boolean
  beforeLeaving: string[] | null
}

/** The snapshots in a backup folder, newest first, and when another computer last backed up into it within the lease window. */
export interface BackupInspect {
  snapshots: RestorableSnapshot[]
  otherComputerAt: number | null
}

/** A restore staged for the next worker, and the settings it carried for main to merge. */
export interface BackupRestore {
  ok: true
  settings: string | null
}

/** Where the data was moved; null when the move waits for the next worker, before the store opens. */
export interface IdentitySetAside {
  folder: string | null
}

interface Responses {
  'audit:actors': AuditActorRef[]
  'backup:check-folder': BackupFolderCheck | null
  'backup:check-key': BackupStatus
  'backup:configure': BackupStatus
  'backup:inspect': BackupInspect
  'backup:new-key': BackupStatus
  'backup:peek': BackupPeek
  'backup:prompt': BackupStatus
  'backup:reminders': BackupStatus
  'backup:restore': BackupRestore
  'backup:run': BackupStatus
  'backup:setup': BackupStatus
  'backup:status': BackupStatus
  'backup:turn-off': BackupStatus
  'audit:cancel-check': Ack
  'audit:check-file': FileCheckResult
  'audit:configure': AuditConfig
  'audit:export': AuditExport
  'audit:get-config': AuditConfig
  'audit:list': AuditPage
  'audit:purge': AuditPurgeResult
  'audit:spaces': AuditSpaceRef[]
  'audit:stats': AuditStats
  'diagnostics:export': WorkerDiagnostics
  'diagnostics:log-lines': LogLines
  'downloads:roots-status': RootsStatus
  'event:foreign-folder-fs-event': Ack
  'event:loose-file-fs-event': Ack
  'event:owned-folder-fs-event': Ack
  'events:resume': ResumeResult
  'feedback:send': Ack
  'files:add': Ack
  'files:cancel-download': Ack
  'files:cancel-downloads': Ack
  'files:cancel-publish': Ack
  'files:download': LooseDownloadResult
  'files:download-many': BatchDownloadResult
  'files:list': LooseFileListing
  'files:pause-download': Ack
  'files:relocate': Ack
  'files:remove': Ack
  'files:reveal': RevealTarget
  'foreign-folder:cancel-preview': Ack
  'foreign-folder:get': ForeignFolderMount | null
  'foreign-folder:list-all': ForeignFolderMount[]
  'foreign-folder:mount': ForeignMountResult
  'foreign-folder:preview': ScanPreview
  'foreign-folder:relocate': ForeignMountResult
  'foreign-folder:retry': Ack
  'foreign-folder:set-enabled': ForeignFolderMount
  'foreign-folder:unmount': Ack
  'folders:reveal-roots': RevealRoots
  'foreign-folder:validate': MountValidationResult
  'identity:set-aside': IdentitySetAside
  'identity:unlock-from-backup': { unlocked: boolean }
  'identity:status': IdentityStatus
  'identity:twin-resume': Ack
  'identity:unlock': Ack
  'identity:forget-key': { removed: boolean }
  'members:online': string[]
  'members:reach': MembersReach
  'mounts:list-all': AnyMount[]
  'managed:accept': ManagedView
  'managed:get': ManagedView | null
  'managed:leave': { left: string | null }
  'managed:preview': ManagedPreview
  'network:check-liveness': LivenessCheck
  'network:online-hint': Ack
  'network:probe-canary': CanaryResult
  'network:reconnect': ReconnectResult
  'network:relay-restart:get': RelayRestart
  'network:set-relay': RelayApplyResult
  'network:set-relay-ticket': RelayApplyResult | { ok: false, code: RelayTicketRefusal }
  'network:check-relay-ticket': RelayTicketCheck
  // The swarm snapshot is wide, still moving, and read by one screen that narrows it itself.
  // Naming it Record keeps this map honest rather than describing a shape that would drift.
  'network:status:get': Record<string, unknown>
  'network:test-relay': RelayTestResult
  'owned-folder:cancel-preview': Ack
  'owned-folder:delete': Ack
  'owned-folder:get': OwnedFolderMount | null
  'owned-folder:index-status': IndexStatus
  'owned-folder:list-all': OwnedFolderMount[]
  'owned-folder:mount': OwnedMountResult
  'owned-folder:pause-index': PauseIndexResult
  'owned-folder:preview': ScanPreview
  'owned-folder:relocate': OwnedMountResult
  'owned-folder:resume-index': ResumeIndexResult
  'owned-folder:validate': MountValidationResult
  'owned-folder:withdraw-missing': Ack
  'ping': PingResult
  'profile:get': Profile | null
  // Not nullable, unlike profile:get: the handler re-reads what it has just written, so by the
  // time this answers there is a profile.
  'profile:set': Profile
  'recipients:list': FileRecipient[]
  'serving:detail-subscribe': ServeDetailSnapshot
  'serving:detail-unsubscribe': Ack
  'serving:summary-list': ServeSummary[]
  'setVerbose': VerboseState
  'settings:get': WorkerSettings
  'settings:set-bandwidth': WorkerSettings
  'settings:set-download-folder': WorkerSettings
  'share:create': Share
  'share:create-and-mount': ShareAndMountResult
  'share:delete': Ack
  'share:folder-info': FolderInfo
  'share:list': Share[]
  'share:list-files': ShareFileListing
  'share:changes': ShareFolderChanges
  'share:list-folder': ShareFolderListing
  'share:list-under-way': ShareUnderWay
  'share:read-file': ShareDownloadResult
  'share:read-files': BatchDownloadResult
  'share:read-selection': SelectionDownloadResult
  'share:selection-summary': ShareSelectionSummary
  'share:rename': Share
  'share:reveal-file': RevealTarget
  'share:reveal-folder': RevealTarget
  'shutdown': Ack
  'space:approve-member': ApproveMemberResult
  'space:create': SpaceRecord
  'space:deny-member': DenyMemberResult
  'space:invite': string
  'space:join': SpaceRecord
  'space:dismiss-removed': Ack
  'space:leave': Ack
  'space:member-roles': SpaceMemberRoles
  'space:members': SpaceMember[]
  'space:mirrors': MirrorParticipant[]
  'space:pending-requests': JoinRequest[]
  'space:remove-member': Ack
  'space:set-member-role': Ack
  'space:storage-summary': SpaceStorageSummary
  'space:toggle-favorite': SpaceRecord | null
  'space:update': SpaceRecord | null
  'spaces:list': Space[]
  'spaces:removed': RemovedSpace[]
  'storage:free-up': FreeUpResult
  'storage:info': StorageInfo
  'storage:measure': StorageInfo
  'tips:answer': TipStatus
  'tips:due': TipStatus
  'tips:noted': Ack
  'tips:palette-opened': Ack
  'tips:space-opened': Ack
  'transfers:list': TransferSpace[]
  'transfers:pause-all': TransferBulkResult
  'transfers:rates': TransferRateSample[]
  'transfers:resume-all': TransferBulkResult
}

// A mapped type over RequestName, not `keyof Responses`: a request added to REQUESTS with no entry
// here is a compile error on THIS line, and an entry naming a request that does not exist is one on
// the line below. Parity is a property of the types, not of a test somebody has to remember to run.
export type RequestResponse = { [K in RequestName]: Responses[K] }

type NoStrayResponses = Exclude<keyof Responses, RequestName> extends never ? true : never
const noStrays: NoStrayResponses = true
void noStrays
