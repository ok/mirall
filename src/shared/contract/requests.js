// One row per renderer/main -> worker request: the single place a request name and its payload are
// described. The router's validator is driven by `args`, so a field is named once.
//
// kind: 'query' only reads and is safe to retry; 'command' may mutate and is not. Curated from the
// handler bodies rather than the names — files:download reads like a query and is not one.
//
// A FIELD IS REQUIRED UNLESS THE HANDLER DEFINES WHAT ITS ABSENCE MEANS, and every optional field
// below says why in one clause. "Some caller happens to omit it" is not a reason — that caller is
// fixed. The question is answered by reading the handler, not by grepping call sites: a filter, a
// partial update, a tri-state, or a default the handler supplies are all real absences;
// a field the handler then reads unguarded is not.
//
// `null` counts as missing, which is what makes `owned-folder:preview` sending an explicit
// `shareId: null` a legitimate absence rather than a violation. It also means a field that may be
// the EMPTY STRING can still be required — ownerKey is, because useFiles builds an optimistic row
// with an empty owner key and '' is a value.
//
// `max` is a transport bound, not a domain rule: the deep clamps (identity-limits.js) truncate,
// these refuse, and the two are different behaviours. They sit far above any domain limit.
//
// personKey is the one format-checked type (see isPersonKey). ownerKey stays a plain string: it can
// legitimately be '', so a format assertion there would reject traffic the app already sends.
import { ARG_MAX, BATCH_MAX_ITEMS } from './limits.js'

/** @typedef {'string' | 'number' | 'boolean' | 'array' | 'object' | 'spaceId' | 'shareId' | 'path' | 'personKey'} ArgType */
// `minItems`, `maxItems` and `itemMax` bound an array the way `max` bounds a string.
/** @typedef {{ type: ArgType, optional?: boolean, max?: number, minItems?: number, maxItems?: number, itemMax?: number }} ArgRule */
// `deadlineMs` is optional and read by contract/request-deadlines.js: a row that omits it takes its
// kind's default, and 0 means the request is deliberately unbounded. `opensIdentity` marks a request
// whose answer is the worker's own boot: the client waiting for it is not asked to prove it is alive
// (ipc-liveness.js), because a boot can starve the very loop that would read its answer. `hostOnly`
// marks a request its handler refuses from any client but the host (core/client-trust.js).
/** @typedef {{ kind: 'query' | 'command', args: Record<string, ArgRule>, deadlineMs?: number, opensIdentity?: boolean, hostOnly?: boolean }} RequestSpec */
/** @typedef {Record<string, string | number | boolean | readonly string[] | null | undefined>} RequestParams */

/** @internal @satisfies {Readonly<Record<ArgType, ArgType>>} */
export const ARG = Object.freeze({
  string: 'string',
  number: 'number',
  boolean: 'boolean',
  array: 'array',
  object: 'object',
  spaceId: 'spaceId',
  shareId: 'shareId',
  path: 'path',
  personKey: 'personKey',
})

// Where a download lands. Absent: a file under way, and one still waiting on its owner, keep their
// own folder while it can be reached; everything else lands in the space's current folder — a new
// file, a Retry of one that failed before its first byte, one whose folder is gone. Present: it is
// validated, and once the request is accepted it becomes the space's current folder and the newest
// recent folder; every file that has not started lands there, and a file under way keeps its own.
const DEST_DIR = Object.freeze({ type: ARG.path, optional: true, max: ARG_MAX.path })

/** @satisfies {Record<string, RequestSpec>} */
export const REQUESTS = Object.freeze({
  'audit:actors': { kind: 'query', args: {} },
  'backup:configure': { kind: 'command', hostOnly: true, args: { folder: { type: ARG.path, max: ARG_MAX.path } } },
  // What a folder offered for a new backup is. Reads the folder's names and writes nothing.
  'backup:check-folder': { kind: 'query', args: { folder: { type: ARG.path, max: ARG_MAX.path } } },
  'backup:check-key': { kind: 'command', hostOnly: true, deadlineMs: 0, args: { passphrase: { type: ARG.string, max: ARG_MAX.text } } },
  'backup:inspect': { kind: 'command', hostOnly: true, deadlineMs: 0, args: {
    folder: { type: ARG.path, max: ARG_MAX.path },
    passphrase: { type: ARG.string, max: ARG_MAX.text },
  } },
  'backup:new-key': { kind: 'command', hostOnly: true, deadlineMs: 0, args: { passphrase: { type: ARG.string, max: ARG_MAX.text } } },
  'backup:peek': { kind: 'command', hostOnly: true, args: { folder: { type: ARG.path, max: ARG_MAX.path } } },
  'backup:prompt': { kind: 'command', hostOnly: true, args: {
    action: { type: ARG.string, max: ARG_MAX.name },
    prompt: { type: ARG.string, max: ARG_MAX.name },
  } },
  'backup:reminders': { kind: 'command', hostOnly: true, args: { enabled: { type: ARG.boolean } } },
  'backup:restore': { kind: 'command', hostOnly: true, deadlineMs: 0, opensIdentity: true, args: {
    folder: { type: ARG.path, max: ARG_MAX.path },
    passphrase: { type: ARG.string, max: ARG_MAX.text },
    snapshot: { type: ARG.string, max: ARG_MAX.key },
    oldComputerGone: { type: ARG.boolean },
  } },
  'backup:run': { kind: 'command', hostOnly: true, deadlineMs: 0, args: {} },
  'backup:setup': { kind: 'command', hostOnly: true, deadlineMs: 0, args: {
    folder: { type: ARG.path, max: ARG_MAX.path },
    passphrase: { type: ARG.string, max: ARG_MAX.text },
  } },
  'backup:status': { kind: 'query', args: {} },
  'backup:turn-off': { kind: 'command', hostOnly: true, args: {} },
  'audit:cancel-check': { kind: 'command', args: { checkId: { type: ARG.string, max: ARG_MAX.key } } },
  // Unbounded: it hashes a file of any size, then walks the whole log once.
  'audit:check-file': { kind: 'query', deadlineMs: 0, args: {
    checkId: { type: ARG.string, max: ARG_MAX.key },
    filePath: { type: ARG.path, max: ARG_MAX.path },
  } },
  'audit:configure': { kind: 'command', args: {
    enabled: { type: ARG.boolean, optional: true },
    maxEntries: { type: ARG.number, optional: true },
    retentionDays: { type: ARG.number, optional: true },
  } },
  'audit:export': { kind: 'command', deadlineMs: 0, args: {
    since: { type: ARG.number, optional: true },
    spaceId: { type: ARG.spaceId, optional: true },
    until: { type: ARG.number, optional: true },
  } },
  'audit:get-config': { kind: 'query', args: {} },
  'audit:list': { kind: 'query', args: {
    actorKey: { type: ARG.string, optional: true, max: ARG_MAX.key },
    categories: { type: ARG.array, optional: true },
    cursor: { type: ARG.number, optional: true },
    kinds: { type: ARG.array, optional: true },
    limit: { type: ARG.number, optional: true },
    search: { type: ARG.string, optional: true, max: ARG_MAX.text },
    searchKinds: { type: ARG.array, optional: true },
    since: { type: ARG.number, optional: true },
    spaceId: { type: ARG.spaceId, optional: true },
    until: { type: ARG.number, optional: true },
  } },
  'audit:purge': { kind: 'command', args: {} },
  'audit:spaces': { kind: 'query', args: {} },
  'audit:stats': { kind: 'query', args: {} },
  // Unbounded on purpose: this is the request a person makes BECAUSE something is stuck, and it
  // reads the very subsystems that may be stuck. A deadline here fails bundle collection on exactly
  // the worker where the bundle is needed.
  // The newest lines of the back end's own log. Redacted unless `redact` is false.
  // An absent limit takes the handler's default count; an absent redact redacts.
  'diagnostics:log-lines': { kind: 'query', args: { limit: { type: ARG.number, optional: true }, redact: { type: ARG.boolean, optional: true } } },
  'diagnostics:export': { kind: 'query', deadlineMs: 0, args: { redact: { type: ARG.boolean, optional: true } } },
  'downloads:roots-status': { kind: 'query', args: {} },
  'event:foreign-folder-fs-event': { kind: 'command', args: {
    absPath: { type: ARG.path, max: ARG_MAX.path },
    action: { type: ARG.string, max: ARG_MAX.name },
    relPath: { type: ARG.path, max: ARG_MAX.path },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'event:loose-file-fs-event': { kind: 'command', args: {
    absPath: { type: ARG.path, max: ARG_MAX.path },
    action: { type: ARG.string, max: ARG_MAX.name },
    spaceId: { type: ARG.spaceId },
  } },
  'event:owned-folder-fs-event': { kind: 'command', args: {
    absPath: { type: ARG.path, max: ARG_MAX.path },
    action: { type: ARG.string, max: ARG_MAX.name },
    relPath: { type: ARG.path, max: ARG_MAX.path },
    shareId: { type: ARG.shareId },
  } },
  // A query because it only reads: it writes nothing and a caller may ask again. It is not free of
  // consequence, though — a second call replays frames the first already delivered, and while
  // pokes are level-triggered and the OS notifications are keyed by transfer id, the membership
  // toasts are keyed by nothing and would appear twice. A client resumes once per reconnect.
  'events:resume': { kind: 'query', args: {
    // Both optional, and their absence is the first-time-subscriber case: a client with no epoch
    // has seen nothing, so it has missed nothing and is simply told where the stream is.
    epoch: { type: ARG.string, optional: true, max: ARG_MAX.key },
    since: { type: ARG.number, optional: true },
  } },
  'feedback:send': { kind: 'command', args: {
    // The handler substitutes '(no comment)' — a report with only a screenshot is a real report.
    comment: { type: ARG.string, optional: true, max: ARG_MAX.text },
    email: { type: ARG.string, optional: true, max: ARG_MAX.text },
    screenshot: { type: ARG.string, optional: true },
  } },
  'files:add': { kind: 'command', deadlineMs: 0, args: {
    fileName: { type: ARG.string },
    filePath: { type: ARG.path },
    // Absent means the audit row records no size; the transfer itself never reads it.
    fileSize: { type: ARG.number, optional: true },
    spaceId: { type: ARG.spaceId },
  } },
  'files:cancel-download': { kind: 'command', args: { transferId: { type: ARG.string } } },
  // One listing's downloads: a folder share's, or under LOOSE_SHARE_ID the space's loose files.
  'files:cancel-downloads': { kind: 'command', deadlineMs: 0, args: {
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'files:cancel-publish': { kind: 'command', args: { path: { type: ARG.path }, spaceId: { type: ARG.spaceId } } },
  'files:download': { kind: 'command', args: {
    destDir: DEST_DIR,
    ownerKey: { type: ARG.string, max: ARG_MAX.key },
    path: { type: ARG.path, max: ARG_MAX.path },
    spaceId: { type: ARG.spaceId },
  } },
  // A batch of one member's loose files. Lands flat, like a single loose download; writes a
  // pending row per file before it returns, so it has no deadline.
  'files:download-many': { kind: 'command', deadlineMs: 0, args: {
    destDir: DEST_DIR,
    ownerKey: { type: ARG.string, max: ARG_MAX.key },
    paths: { type: ARG.array, minItems: 1, maxItems: BATCH_MAX_ITEMS, itemMax: ARG_MAX.path },
    spaceId: { type: ARG.spaceId },
  } },
  'files:list': { kind: 'query', args: { spaceId: { type: ARG.spaceId } } },
  'files:pause-download': { kind: 'command', args: { transferId: { type: ARG.string } } },
  // Re-points an own loose file at a file the owner picked, keeping its name in the space.
  'files:relocate': { kind: 'command', deadlineMs: 0, args: {
    path: { type: ARG.path },
    sourcePath: { type: ARG.path },
    spaceId: { type: ARG.spaceId },
  } },
  'files:remove': { kind: 'command', args: { path: { type: ARG.path }, spaceId: { type: ARG.spaceId } } },
  'files:reveal': { kind: 'query', args: { path: { type: ARG.path }, spaceId: { type: ARG.spaceId } } },
  'foreign-folder:cancel-preview': { kind: 'command', args: { previewId: { type: ARG.string } } },
  'foreign-folder:get': { kind: 'query', args: {
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'foreign-folder:list-all': { kind: 'query', args: {} },
  'foreign-folder:mount': { kind: 'command', args: {
    mountPath: { type: ARG.path, max: ARG_MAX.path },
    ownerKey: { type: ARG.string, max: ARG_MAX.key },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'foreign-folder:preview': { kind: 'command', deadlineMs: 0, args: {
    mountPath: { type: ARG.path, max: ARG_MAX.path },
    ownerKey: { type: ARG.string, max: ARG_MAX.key },
    previewId: { type: ARG.string, optional: true, max: ARG_MAX.key },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'foreign-folder:retry': { kind: 'command', args: {
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'foreign-folder:set-enabled': { kind: 'command', args: {
    enabled: { type: ARG.boolean },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'foreign-folder:relocate': { kind: 'command', args: {
    mountPath: { type: ARG.path, max: ARG_MAX.path },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'foreign-folder:unmount': { kind: 'command', args: {
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'folders:reveal-roots': { kind: 'query', hostOnly: true, args: {} },
  'foreign-folder:validate': { kind: 'query', args: {
    mountPath: { type: ARG.path, max: ARG_MAX.path },
    shareId: { type: ARG.shareId, optional: true },
  } },
  'identity:set-aside': { kind: 'command', hostOnly: true, opensIdentity: true, args: {} },
  'identity:unlock-from-backup': { kind: 'command', hostOnly: true, deadlineMs: 0, opensIdentity: true, args: {
    folder: { type: ARG.path, max: ARG_MAX.path },
    passphrase: { type: ARG.string, max: ARG_MAX.text },
  } },
  'identity:status': { kind: 'query', args: {} },
  'identity:twin-resume': { kind: 'command', hostOnly: true, args: {} },
  // The identity's key, for a worker that waits for one or is locked by a key that could not open
  // it. Unbounded: a good key boots the data layer, migrations included. relaySeed is optional
  // because a profile with no private relay has none.
  'identity:unlock': { kind: 'command', hostOnly: true, deadlineMs: 0, opensIdentity: true, args: {
    kek: { type: ARG.string, max: ARG_MAX.key },
    relaySeed: { type: ARG.string, optional: true, max: ARG_MAX.key },
  } },
  // The key a back end kept for a start with no host, removed from where it is kept. The back end
  // goes on running with the key it holds. `kek` is the key the host opens the identity with: the
  // stored one goes only once that one is known to open it. Absent, the host has no key to name (the
  // command line), and the key that last opened the identity through identity:unlock stands for it.
  'identity:forget-key': { kind: 'command', hostOnly: true, args: { kek: { type: ARG.string, optional: true, max: ARG_MAX.key } } },
  'members:online': { kind: 'query', args: { spaceId: { type: ARG.spaceId } } },
  'members:reach': { kind: 'query', args: { spaceId: { type: ARG.spaceId } } },
  'mounts:list-all': { kind: 'query', args: {} },
  'managed:accept': { kind: 'command', hostOnly: true, args: { code: { type: ARG.string, max: ARG_MAX.text } } },
  'managed:get': { kind: 'query', args: {} },
  'managed:leave': { kind: 'command', hostOnly: true, args: {} },
  'managed:preview': { kind: 'command', args: { code: { type: ARG.string, max: ARG_MAX.text } } },
  'network:check-liveness': { kind: 'command', args: {} },
  // What a pasted relay key or invite decodes to. Reads nothing stored and answers with no secret.
  'network:check-relay-ticket': { kind: 'query', args: { input: { type: ARG.string, max: ARG_MAX.text } } },
  'network:online-hint': { kind: 'command', args: { online: { type: ARG.boolean, optional: true } } },
  'network:probe-canary': { kind: 'command', args: { force: { type: ARG.boolean, optional: true } } },
  'network:reconnect': { kind: 'command', args: {} },
  'network:relay-restart:get': { kind: 'query', args: {} },
  // A partial update of the stored slot: an omitted mode or relay keeps the stored one, a null relay
  // clears it, and lastTest patches the stored slot with a probe verdict. An absent deferApply applies
  // the change now.
  'network:set-relay': { kind: 'command', args: {
    deferApply: { type: ARG.boolean, optional: true },
    lastTest: { type: ARG.object, optional: true },
    mode: { type: ARG.string, optional: true, max: ARG_MAX.name },
    relay: { type: ARG.object, optional: true },
  } },
  // The relay slot from what the person pasted: the secret half is stored first, then the slot as
  // network:set-relay stores it. An absent input removes the relay; an absent mode keeps the stored one;
  // an absent label stores none; an absent deferApply applies the change now.
  'network:set-relay-ticket': { kind: 'command', args: {
    deferApply: { type: ARG.boolean, optional: true },
    input: { type: ARG.string, optional: true, max: ARG_MAX.text },
    label: { type: ARG.string, optional: true, max: ARG_MAX.name },
    mode: { type: ARG.string, optional: true, max: ARG_MAX.name },
  } },
  'network:status:get': { kind: 'query', args: {} },
  'network:test-relay': { kind: 'command', args: { publicKey: { type: ARG.string, max: ARG_MAX.key } } },
  'owned-folder:cancel-preview': { kind: 'command', args: { previewId: { type: ARG.string } } },
  'owned-folder:delete': { kind: 'command', args: {
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'owned-folder:get': { kind: 'query', args: {
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'owned-folder:index-status': { kind: 'query', args: {
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'owned-folder:list-all': { kind: 'query', args: {} },
  'owned-folder:mount': { kind: 'command', args: {
    ignore: { type: ARG.array, optional: true },
    mountPath: { type: ARG.path, max: ARG_MAX.path },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'owned-folder:pause-index': { kind: 'command', args: {
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'owned-folder:preview': { kind: 'command', deadlineMs: 0, args: {
    ignore: { type: ARG.array, optional: true },
    mountPath: { type: ARG.path, max: ARG_MAX.path },
    previewId: { type: ARG.string, optional: true, max: ARG_MAX.key },
    shareId: { type: ARG.shareId, optional: true },
    spaceId: { type: ARG.spaceId },
  } },
  'owned-folder:relocate': { kind: 'command', args: {
    mountPath: { type: ARG.path, max: ARG_MAX.path },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'owned-folder:resume-index': { kind: 'command', args: {
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'owned-folder:validate': { kind: 'query', args: {
    mountPath: { type: ARG.path, max: ARG_MAX.path },
    shareId: { type: ARG.shareId, optional: true },
  } },
  'owned-folder:withdraw-missing': { kind: 'command', args: {
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'ping': { kind: 'query', args: {} },
  'profile:get': { kind: 'query', args: {} },
  'profile:set': { kind: 'command', args: {
    avatar: { type: ARG.string, optional: true },
    displayName: { type: ARG.string, max: ARG_MAX.name },
  } },
  'recipients:list': { kind: 'query', args: { spaceId: { type: ARG.spaceId } } },
  'serving:detail-subscribe': { kind: 'command', args: { path: { type: ARG.path }, spaceId: { type: ARG.spaceId } } },
  'serving:detail-unsubscribe': { kind: 'command', args: { path: { type: ARG.path }, spaceId: { type: ARG.spaceId } } },
  'serving:summary-list': { kind: 'query', args: { spaceId: { type: ARG.spaceId } } },
  'setVerbose': { kind: 'command', args: { verbose: { type: ARG.boolean } } },
  'settings:get': { kind: 'query', args: {} },
  'settings:set-bandwidth': { kind: 'command', args: {
    downloadKBps: { type: ARG.number, optional: true },
    uploadKBps: { type: ARG.number, optional: true },
  } },
  'settings:set-download-folder': { kind: 'command', args: { folder: { type: ARG.path, optional: true, max: ARG_MAX.path } } },
  'share:create': { kind: 'command', args: { name: { type: ARG.string }, spaceId: { type: ARG.spaceId } } },
  'share:create-and-mount': { kind: 'command', args: {
    ignore: { type: ARG.array, optional: true },
    mountPath: { type: ARG.path, max: ARG_MAX.path },
    name: { type: ARG.string, max: ARG_MAX.name },
    spaceId: { type: ARG.spaceId },
  } },
  'share:delete': { kind: 'command', args: {
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'share:rename': { kind: 'command', args: {
    name: { type: ARG.string, max: ARG_MAX.name },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'share:folder-info': { kind: 'query', args: {
    ownerKey: { type: ARG.string, max: ARG_MAX.key },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'share:list': { kind: 'query', args: { spaceId: { type: ARG.spaceId } } },
  // One page of one folder of a share. `dir` is the folder's path inside the share, '' for its top;
  // What changed in a folder share's listing since `since`, the token an earlier answer gave; ''
  // asks for a token to start from. `filter` is the term the listing is read under.
  'share:changes': { kind: 'query', deadlineMs: 60000, args: {
    filter: { type: ARG.string, max: ARG_MAX.text },
    ownerKey: { type: ARG.string, max: ARG_MAX.key },
    shareId: { type: ARG.shareId },
    since: { type: ARG.string, max: ARG_MAX.key },
    spaceId: { type: ARG.spaceId },
  } },
  // `filter` keeps what matches the term, '' for everything; `offset` and `limit` name the file rows
  // wanted, counted in the folder's listing order.
  'share:list-folder': { kind: 'query', deadlineMs: 60000, args: {
    dir: { type: ARG.string, max: ARG_MAX.path },
    filter: { type: ARG.string, max: ARG_MAX.text },
    limit: { type: ARG.number },
    offset: { type: ARG.number },
    ownerKey: { type: ARG.string, max: ARG_MAX.key },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  // The rows of a member's share whose download is under way, wherever in the share they are.
  'share:list-under-way': { kind: 'query', deadlineMs: 60000, args: {
    ownerKey: { type: ARG.string, max: ARG_MAX.key },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'share:list-files': { kind: 'query', deadlineMs: 60000, args: {
    ownerKey: { type: ARG.string, max: ARG_MAX.key },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  // A query by row, but it writes a durable pending row and reserves a transfer slot before it
  // returns, so the "a query is retry-safe, abort it" rule does not hold for this one. Opted out
  // rather than reclassified: `kind` is wire vocabulary other things read.
  // A folder's file keeps its place in that folder: <download folder>/<folder name>/<relPath>.
  'share:read-file': { kind: 'query', deadlineMs: 0, args: {
    destDir: DEST_DIR,
    ownerKey: { type: ARG.string, max: ARG_MAX.key },
    relPath: { type: ARG.path, max: ARG_MAX.path },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  // A batch from a browse folder, landing like share:read-file. Writes a pending row per file
  // before it returns, so it has no deadline.
  'share:read-files': { kind: 'command', deadlineMs: 0, args: {
    destDir: DEST_DIR,
    ownerKey: { type: ARG.string, max: ARG_MAX.key },
    relPaths: { type: ARG.array, minItems: 1, maxItems: BATCH_MAX_ITEMS, itemMax: ARG_MAX.path },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  // A batch download of what a selection rule covers (contract/selection-rule.js, sent as JSON): the
  // worker reads the names from the catalog, so a ticked folder needs none of its rows loaded.
  // `accept` asks for the answer once the batch is accepted, before its files start; without it the
  // answer comes when the last one has been handed over.
  'share:read-selection': { kind: 'command', deadlineMs: 0, args: {
    accept: { type: ARG.boolean, optional: true },
    destDir: DEST_DIR,
    ownerKey: { type: ARG.string, max: ARG_MAX.key },
    rule: { type: ARG.string, max: ARG_MAX.rule },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  // What a selection rule covers: how many files, how much, and what a batch could do with them.
  // `filter` is the term in force, for the count of covered files it hides.
  'share:selection-summary': { kind: 'query', deadlineMs: 60000, args: {
    filter: { type: ARG.string, max: ARG_MAX.text },
    ownerKey: { type: ARG.string, max: ARG_MAX.key },
    rule: { type: ARG.string, max: ARG_MAX.rule },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'share:reveal-file': { kind: 'query', args: {
    ownerKey: { type: ARG.string, max: ARG_MAX.key },
    relPath: { type: ARG.path, max: ARG_MAX.path },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'share:reveal-folder': { kind: 'query', args: {
    ownerKey: { type: ARG.string, max: ARG_MAX.key },
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'shutdown': { kind: 'command', hostOnly: true, args: {} },
  'space:approve-member': { kind: 'command', args: {
    publicKey: { type: ARG.personKey },
    spaceId: { type: ARG.spaceId },
  } },
  // icon is optional: createSpace supplies its own default when a caller omits one.
  'space:create': { kind: 'command', args: {
    icon: { type: ARG.string, optional: true, max: ARG_MAX.name },
    name: { type: ARG.string, max: ARG_MAX.name },
  } },
  'space:deny-member': { kind: 'command', args: {
    publicKey: { type: ARG.personKey },
    spaceId: { type: ARG.spaceId },
  } },
  'space:invite': { kind: 'command', args: {
    autoAdmit: { type: ARG.boolean, optional: true },
    expiresInMs: { type: ARG.number, optional: true },
    spaceId: { type: ARG.spaceId },
  } },
  'space:join': { kind: 'command', args: {
    icon: { type: ARG.string, optional: true, max: ARG_MAX.name },
    inviteCode: { type: ARG.string, max: ARG_MAX.text },
    name: { type: ARG.string, optional: true, max: ARG_MAX.name },
  } },
  // The person has seen that an owner removed them: the space leaves their list.
  'space:dismiss-removed': { kind: 'command', args: { spaceId: { type: ARG.spaceId } } },
  'space:leave': { kind: 'command', deadlineMs: 0, args: { spaceId: { type: ARG.spaceId } } },
  'space:member-roles': { kind: 'query', args: { spaceId: { type: ARG.spaceId } } },
  'space:members': { kind: 'query', args: { spaceId: { type: ARG.spaceId } } },
  'space:mirrors': { kind: 'query', args: {
    shareId: { type: ARG.shareId },
    spaceId: { type: ARG.spaceId },
  } },
  'space:pending-requests': { kind: 'query', args: { spaceId: { type: ARG.spaceId } } },
  'space:remove-member': { kind: 'command', args: {
    publicKey: { type: ARG.personKey },
    spaceId: { type: ARG.spaceId },
  } },
  // owner true gives the role, false takes it; naming yourself with false steps down.
  'space:set-member-role': { kind: 'command', args: {
    owner: { type: ARG.boolean },
    publicKey: { type: ARG.personKey },
    spaceId: { type: ARG.spaceId },
  } },
  'space:storage-summary': { kind: 'query', args: { spaceId: { type: ARG.spaceId } } },
  'space:toggle-favorite': { kind: 'command', args: { spaceId: { type: ARG.spaceId } } },
  // A partial update: an absent field is left as it is. A download folder is validated and becomes
  // the space's folder and the newest recent folder.
  'space:update': { kind: 'command', args: {
    downloadFolder: { type: ARG.path, optional: true, max: ARG_MAX.path },
    icon: { type: ARG.string, optional: true, max: ARG_MAX.name },
    name: { type: ARG.string, optional: true, max: ARG_MAX.name },
    spaceId: { type: ARG.spaceId },
  } },
  'spaces:list': { kind: 'query', args: {} },
  // Spaces an owner removed this person from, until each was seen. They are in no other list.
  'spaces:removed': { kind: 'query', args: {} },
  'storage:free-up': { kind: 'command', args: {} },
  'storage:info': { kind: 'query', args: {} },
  'storage:measure': { kind: 'command', args: {} },
  'tips:answer': { kind: 'command', hostOnly: true, args: {
    action: { type: ARG.string, max: ARG_MAX.name },
    tip: { type: ARG.string, max: ARG_MAX.name },
  } },
  // What only the window process knows: whether Mirall starts at login and alerts a delivered file.
  // Either may be absent while the window has not read it yet, and the tip that needs it then waits.
  'tips:due': { kind: 'query', args: {
    deliveredAlerts: { type: ARG.boolean, optional: true },
    openAtLogin: { type: ARG.boolean, optional: true },
  } },
  // The place is absent for a note that is about no space or folder.
  'tips:noted': { kind: 'command', hostOnly: true, args: {
    note: { type: ARG.string, max: ARG_MAX.name },
    shareId: { type: ARG.shareId, optional: true },
    spaceId: { type: ARG.spaceId, optional: true },
  } },
  'tips:palette-opened': { kind: 'command', args: {} },
  'tips:space-opened': { kind: 'command', args: { spaceId: { type: ARG.spaceId } } },
  // No limit: every download, which is what a script asks for.
  'transfers:list': { kind: 'query', args: { limit: { type: ARG.number, optional: true } } },
  'transfers:pause-all': { kind: 'command', args: {} },
  'transfers:rates': { kind: 'query', args: { window: { type: ARG.string, max: ARG_MAX.key } } },
  'transfers:resume-all': { kind: 'command', args: {} },
})

/** @internal the declaration-parity guard's list; production reads the table above it */
export const REQUEST_NAMES = Object.freeze(/** @type {RequestName[]} */ (Object.keys(REQUESTS)))
/** @typedef {keyof typeof REQUESTS} RequestName */

// Handlers with no caller anywhere in src/ or test/. Recorded rather than deleted: removing one is
// a behaviour change and belongs in its own commit. The test asserts this list only shrinks.
/** @internal the declaration-parity guard's allow-list @type {readonly RequestName[]} */
export const UNREFERENCED_REQUESTS = Object.freeze([])
