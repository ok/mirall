// Sender-side download indicator: who is currently pulling a file we own, and how far they have
// got. Fed by the overlay serve path (protocol-v2 _onContentRequest/_onChunkNeed: start, per-chunk
// bytes, end, control, resume baseline), aggregated per file and read by the renderer over worker
// IPC in two tiers: a cheap always-on summary (peer set + aggregate bytes, drives the collapsed
// avatar stack) and a per-peer detail stream emitted only for files whose row is expanded
// (detailSubs), so no per-peer progress is pushed that nobody is looking at. It owns nothing the
// backend needs, so it lives beside the backend rather than inside it.
import { serveIndex } from './overlay/overlay-serve-index.js'
import { createSessionStore, sessionKey } from './serve-sessions.js'
import { LOOSE_SHARE_ID, rendererPath } from './transfer-id.js'
import { SHARE_WAIT_PER_OWNER } from './share-wait-set.js'
import { Subsystem } from '../core/subsystem.js'
import { createLogger } from '../core/logger.js'
import { peerMirrorsShare } from '../folders/mirror-records.js'
import { getSpace } from '../spaces/space.js'
import { noteFileRecipient } from './file-recipients.js'
import { inRoster } from '../spaces/membership/read.js'

const log = createLogger('serve-ledger')

let ipcRef = null
let current = null

const LEDGER_SEP = String.fromCharCode(0)
const SUMMARY_THROTTLE_MS = 750
const DETAIL_THROTTLE_MS = 250
const IDLE_SWEEP_MS = 10000
// Also the waiter TTL: a member re-announces a wait well inside it (SHARE_WAIT_RESEND_MS).
const IDLE_DROP_MS = 30000
// Backstop for a paused row whose peer vanished without a clean onclose. Far longer
// than IDLE_DROP_MS (a deliberate pause should stay visible) but bounded, so a dead
// connection that never fired onclose can't leak the avatar forever.
const PAUSED_DROP_MS = 300000
// Backstop for a subscription no disconnect will ever reclaim: a client that holds its connection
// open but never sends the unsubscribe. A sub with no download entry for this long goes dormant so
// the sweep timer can't re-arm forever. A dropdown legitimately open on a file that quiet is
// already showing the empty set; reopening it re-subscribes.
const DETAIL_SUB_QUIET_MS = 300000

// `bytes` is DISPLAY-progress = max(bytes we served, the downloader's reported have) — a
// hybrid of observed serves and a downloader-asserted floor, NOT pure upload accounting.
// A `waiting` entry is a member waiting on a file we are still hashing (share-wait): it holds no
// bytes, is left out of every sum and of hasRecentServe, and becomes a serving entry when its
// serve starts.
// Every entry records the share it was made for: a folder row is keyed by its bare relPath, so two
// shares carrying the same path share one key, and a waiter must never displace the other share's
// serve.
const downloads = new Map()     // fileKey → { spaceId, path, peers: Map<profileKey, { bytes, total, lastTs, paused, shareId, waiting? }> }
const waitingByPeer = new Map() // profileKey → how many waiting entries it holds
// fileKey → { clients: Map<clientId, n>, spaceId, path } — identity kept so the sweep can push an
// authoritative (possibly empty) snapshot. Two properties, both needed: refcounted WITHIN a client,
// because two open surfaces on one row must not kill each other's stream; partitioned ACROSS
// clients, because an unsubscribe used to be unattributed — any caller could decrement any key, so
// one client closing its dropdown starved another's stream, and a client that vanished left its
// increment behind forever. A bare count had the first property and not the second.
const detailSubs = new Map()
// A caller with no notion of clients — the integration suite driving the ledger directly — is one
// anonymous client, and its frames broadcast, which is exactly what they did before.
const ANONYMOUS_CLIENT = 0
const lastSummaryAt = new Map() // fileKey → ts (throttle)
const lastDetailAt = new Map()  // fileKey → ts (throttle)
const hashKeys = new Map()      // contentHash → fileKey[] (resolved once at serve start; the per-chunk path reads this, not the serve index)
const pendingControls = new Map() // contentHash\0from → 'paused'|'stopped' (control that arrived before the serve started; drained by onServeStart)
const pendingBaselines = new Map() // contentHash\0from → have (resume baseline that arrived before the serve started; drained by onServeStart)
let idleTimer = null

function fileKey(spaceId, path) { return spaceId + LEDGER_SEP + path }

function countWaiting(from, delta) {
  const n = (waitingByPeer.get(from) || 0) + delta
  if (n > 0) waitingByPeer.set(from, n)
  else waitingByPeer.delete(from)
}

// The two ways an entry changes, so the per-peer waiting count cannot drift from the rows.
function putPeer(d, from, entry) {
  if (d.peers.get(from)?.waiting) countWaiting(from, -1)
  if (entry.waiting) countWaiting(from, 1)
  d.peers.set(from, entry)
}

function removePeer(d, from) {
  const prev = d.peers.get(from)
  if (!prev) return false
  if (prev.waiting) countWaiting(from, -1)
  d.peers.delete(from)
  return true
}
function pcKey(contentHash, from) { return contentHash + LEDGER_SEP + from }

function emitBoth(key, force, now = Date.now()) {
  emitSummary(key, force, now)
  if (detailSubs.has(key)) emitDetail(key, force, now)
}

// Iterate the live serve entries for (contentHash, from) — the per-row scaffold shared by
// the chunk-served, paused, and baseline updates. fn(entry, key, now); a plain return skips
// the row (the loop continues).
function forEachServeEntry(contentHash, from, fn) {
  const keys = hashKeys.get(contentHash)
  if (!keys) return
  const now = Date.now()
  for (const key of keys) {
    const d = downloads.get(key)
    const entry = d?.peers.get(from)
    if (!entry || entry.waiting) continue
    fn(entry, key, now)
  }
}

// One session per (file, requester), folded across chunks and reconnects, so completion is judged
// once per transfer. `from` is the requester's profile key, already Noise-authenticated by the serve
// gate — that is what makes the recipient attributable rather than a claim.
const serveSessions = createSessionStore()
const SERVE_SESSION_MAX_IDLE_MS = 300000
const MIRROR_CHECK_MS = 2000
// Recipient notes still deciding whether the requester is a mirror, awaited by the close.
const noting = new Set()

function auditServeKey(contentHash, from) {
  return sessionKey(contentHash, from)
}

// The floor is the downloader's own cumulative figure, which already counts the bytes we served, so
// it is never added to them: a session is complete when our bytes alone cover the file, or when the
// downloader reports holding all of it. A partial or abandoned pull notes nobody.
function isCompleteSession(session) {
  return !!session && session.total > 0 && Math.max(session.bytes, session.floor || 0) >= session.total
}

// The serves that finished lately, so a downloader's confirmation that lands after the serve ended
// can still say how long it took.
const SERVED_TIMINGS_MAX = 256
const servedTimings = new Map()

function serveTiming(session) {
  if (!session || !(session.durationMs > 0) || !(session.bytes > 0)) return null
  return { startedAt: session.startedAt, endedAt: session.endedAt, activeMs: session.durationMs, bytes: session.bytes, pauses: 0, peakRate: null, curve: null }
}

/** @param {string} contentHash @param {string} from */
export function takeServedTiming(contentHash, from) {
  const key = auditServeKey(contentHash, from)
  const timing = servedTimings.get(key) ?? null
  servedTimings.delete(key)
  return timing
}

function endIfComplete(key, session) {
  if (isCompleteSession(session)) noteServedRecipient(serveSessions.end(key, { now: Date.now() }))
}

// The bytes name a file, not the row the requester asked for: one hash can be advertised in several
// spaces or paths. Credit the one row the requester can reach, or nobody when that is still ambiguous.
async function requestedRef(from, refs) {
  if (refs.length === 1) return refs[0]
  const reachable = []
  for (const ref of refs) {
    const space = await getSpace(ref.spaceId)
    if (inRoster(space, from)) reachable.push(ref)
  }
  return reachable.length === 1 ? reachable[0] : null
}

// Resolves whether the requester mirrors the share: true, false, or null when that is unknown. A
// mirror confirms each landed file itself (share-received, noted quietly) and its completion is
// audited once as mirror.peer_synced, so a serve to a mirror notes nobody here.
function mirrorsShare(from, ref, closing) {
  if (ref.shareId === LOOSE_SHARE_ID) return Promise.resolve(false)
  // The peer read is not worth holding the shutdown for.
  if (closing) return Promise.resolve(null)
  return peerMirrorsShare(from, ref.spaceId, ref.shareId, MIRROR_CHECK_MS)
}

// The fallback for a downloader that never confirms its copy (share-received does). Anything it
// cannot establish — which row, whether a mirror — notes nobody rather than guessing.
function noteServedRecipient(session, { closing = false } = {}) {
  if (!isCompleteSession(session)) return
  const { from, contentHash, refs } = session.meta || {}
  if (!from || !contentHash || !refs?.length) return
  const size = session.total
  const timing = serveTiming(session)
  if (timing) {
    servedTimings.set(session.key, timing)
    if (servedTimings.size > SERVED_TIMINGS_MAX) servedTimings.delete(servedTimings.keys().next().value)
  }
  const note = requestedRef(from, refs).then(async (ref) => {
    if (!ref || (await mirrorsShare(from, ref, closing)) !== false) return
    await noteFileRecipient({ spaceId: ref.spaceId, shareId: ref.shareId, relPath: ref.relPath, contentHash, personKey: from, size, timing })
  }).catch((err) => log.warn('served recipient not noted:', contentHash.slice(0, 12), '-', err.message))
  noting.add(note)
  note.finally(() => noting.delete(note))
}

// The rows a serve to this requester is shown on. A request names bytes, not the row it was made
// for, and one hash can back several (space, share, path) rows. A requester can only have asked
// through a space it is in, so the rows of the other spaces are left out. A requester known in none
// of them is shown on every row: a serve is never hidden.
function refsShownFor(contentHash, inSpace) {
  const refs = serveIndex.refsFor(contentHash)
  if (!inSpace) return refs
  const reachable = refs.filter((ref) => inSpace(ref.spaceId))
  return reachable.length > 0 ? reachable : refs
}

// `inSpace(spaceId)` answers whether the requester is connected to this device in that space. It
// is synchronous: the rows must exist before the first chunk is served.
export function onServeStart({ from, contentHash, total, inSpace = null }) {
  if (!from) return
  const refs = refsShownFor(contentHash, inSpace)
  if (refs.length === 0) {
    // No row advertises this hash yet — discard any stash so it can't leak onto a future
    // unrelated serve of the same hash+peer.
    const pk = pcKey(contentHash, from)
    pendingControls.delete(pk)
    pendingBaselines.delete(pk)
    return
  }
  const keys = []
  for (const { spaceId, shareId, relPath } of refs) {
    const path = rendererPath(shareId, relPath)
    const key = fileKey(spaceId, path)
    keys.push(key)
    let d = downloads.get(key)
    if (!d) downloads.set(key, (d = { spaceId, path, peers: new Map() }))
    const wasServed = isServed(d)
    // Preserve an already-tracked peer's accumulated bytes: a pause→resume re-issues
    // the content-request, and resetting to 0 would both rewind the bar and — since
    // resume re-fetches only the missing chunks — keep bytes below total forever.
    const prev = d.peers.get(from)
    // paused:false — resume re-issues the content-request and lands here, clearing the flag.
    putPeer(d, from, { bytes: prev?.bytes ?? 0, total: total || prev?.total || 0, lastTs: Date.now(), paused: false, shareId })
    if (!wasServed) pokeTransfers()
    // A fresh serve wakes a dormant detail subscription (see runIdleSweep) so an open
    // dropdown that sat quiet past the window starts streaming again without a reopen.
    const sub = detailSubs.get(key)
    if (sub) sub.quietSince = 0
    emitBoth(key, true)
  }
  // Resolve hash→keys once so the per-chunk path below never re-parses the serve index.
  hashKeys.set(contentHash, keys)
  serveSessions.start(auditServeKey(contentHash, from), {
    now: Date.now(),
    total: total || 0,
    meta: { from, contentHash, refs: refs.map(({ spaceId, shareId, relPath }) => ({ spaceId, shareId, relPath })) },
  })
  // Apply a pause/stop that raced ahead of the serve-prep (it was stashed because
  // hashKeys wasn't populated yet).
  const pk = pcKey(contentHash, from)
  const pending = pendingControls.get(pk)
  if (pending) {
    pendingControls.delete(pk)
    if (pending === 'stopped') onServeEnd({ from, contentHash })
    else onServePaused({ from, contentHash })
  }
  const baseline = pendingBaselines.get(pk)
  if (baseline != null) {
    pendingBaselines.delete(pk)
    applyBaseline(from, contentHash, baseline)
  }
  scheduleIdleSweep()
}

// Route a downloader pause/stop control. If the serve hasn't started yet (hashKeys
// not populated), stash it so onServeStart applies it — otherwise the control races
// ahead of the async serve-prep and is lost.
export function onServeControl({ from, contentHash, state }) {
  if (!from) return
  if (!hashKeys.has(contentHash)) {
    pendingControls.set(pcKey(contentHash, from), state === 'stopped' ? 'stopped' : 'paused')
    return
  }
  if (state === 'stopped') onServeEnd({ from, contentHash })
  else onServePaused({ from, contentHash })
}

// A downloader reported its on-disk have-bytes for a hash we serve. Raise the entry's
// bytes to the reported have — never lower it (we may already have served more) — so the
// bar mirrors the downloader's true progress, not only the bytes we re-serve. The value is
// downloader-asserted, so it is DISPLAY-progress only: it caps at total and NEVER
// completes/drops the row (a peer can't self-hide by claiming have>=total) — only real
// served bytes, serve-end, or the idle sweep drop a row. Throttled like onChunkServed so a
// peer spamming frames can't flood the renderer. Stashed if the serve hasn't started yet.
export function onServeBaseline({ from, contentHash, have }) {
  if (!from || !have) return
  if (!hashKeys.has(contentHash)) {
    const pk = pcKey(contentHash, from)
    pendingBaselines.set(pk, Math.max(have, pendingBaselines.get(pk) || 0))
    return
  }
  applyBaseline(from, contentHash, have)
}

function applyBaseline(from, contentHash, have) {
  const auditKey = auditServeKey(contentHash, from)
  endIfComplete(auditKey, serveSessions.raiseFloor(auditKey, have))
  forEachServeEntry(contentHash, from, (entry, key, now) => {
    const capped = entry.total > 0 ? Math.min(have, entry.total) : have
    if (capped <= entry.bytes) return
    entry.bytes = capped
    entry.lastTs = now
    emitBoth(key, false, now)
  })
}

// A downloader paused (kept its partial). Mark the entry so the indicator shows a
// paused state; the idle sweep then keeps it for PAUSED_DROP_MS (vs IDLE_DROP_MS for
// active rows) so a deliberate pause stays visible but a vanished peer still gets reaped.
/** @internal */
export function onServePaused({ from, contentHash }) {
  if (!from) return
  forEachServeEntry(contentHash, from, (entry, key, now) => {
    entry.paused = true
    entry.lastTs = now
    emitBoth(key, true, now)
  })
}

export function onChunkServed({ from, contentHash, bytes }) {
  if (!from) return
  forEachServeEntry(contentHash, from, (entry, key, now) => {
    // Don't clear `paused` here: trailing in-flight chunks served after a pause are
    // drain, not a resume. Resume goes through onServeStart, which clears the flag.
    entry.bytes += bytes
    entry.lastTs = now
    if (entry.total > 0 && entry.bytes >= entry.total) { dropPeer(key, from); return }
    emitBoth(key, false, now)
  })
  // Tracked separately from the per-row entries above: those are cleared the moment a row
  // completes, while the session must survive until the transfer is genuinely over.
  //
  // Completion has to be detected HERE. The protocol emits onServeEnd only on channel close or
  // grant revocation — never on a successful transfer — and the idle sweep stops being scheduled
  // once the last live row is dropped, so neither the end callback nor the reaper would ever
  // close a completed serve.
  const auditKey = auditServeKey(contentHash, from)
  endIfComplete(auditKey, serveSessions.advance(auditKey, { now: Date.now(), delta: bytes }))
}

export function onServeEnd({ from, contentHash }) {
  if (!from) return
  noteServedRecipient(serveSessions.end(auditServeKey(contentHash, from), { now: Date.now() }))
  pendingControls.delete(pcKey(contentHash, from))
  pendingBaselines.delete(pcKey(contentHash, from))
  const keys = hashKeys.get(contentHash)
  if (!keys) return
  // A waiter is not part of this serve: it waits on content newer than this hash.
  for (const key of keys) if (!downloads.get(key)?.peers.get(from)?.waiting) dropPeer(key, from)
  // Forget the cache once no row for this hash has a downloader left (the
  // completion path leaves a benign stale entry that the next serve overwrites).
  if (keys.every((key) => !downloads.has(key))) hashKeys.delete(contentHash)
}

// A member is waiting on a file we are still hashing. Only the share-wait intake calls this, after
// it has proven the file is ours and unhashed — so this peer's serving entry for the same share
// belongs to content other than what the path advertises now, and the wait replaces it. A serving
// entry of another share under the same key is left alone ('busy'); 'capped' at the peer's cap.
export function markWaiting({ spaceId, shareId, relPath, from }) {
  if (!from) return 'capped'
  const path = rendererPath(shareId, relPath)
  const key = fileKey(spaceId, path)
  let d = downloads.get(key)
  const prev = d?.peers.get(from)
  if (prev && !prev.waiting && prev.shareId !== shareId) return 'busy'
  if (!prev?.waiting && (waitingByPeer.get(from) || 0) >= SHARE_WAIT_PER_OWNER) return 'capped'
  if (!d) downloads.set(key, (d = { spaceId, path, peers: new Map() }))
  putPeer(d, from, { bytes: 0, total: 0, lastTs: Date.now(), paused: false, shareId, waiting: true })
  const sub = detailSubs.get(key)
  if (sub) sub.quietSince = 0
  emitBoth(key, !prev?.waiting)
  scheduleIdleSweep()
  return 'marked'
}

export function clearWaiting({ spaceId, shareId, relPath, from }) {
  const key = fileKey(spaceId, rendererPath(shareId, relPath))
  const e = downloads.get(key)?.peers.get(from)
  if (e?.waiting && e.shareId === shareId) dropPeer(key, from)
}

// The member left the space (spaceId) or disconnected (every space): it is waiting on nothing here.
export function clearWaitingFor(from, spaceId = null) {
  if (!waitingByPeer.has(from)) return
  for (const [key, d] of [...downloads]) {
    if ((spaceId == null || d.spaceId === spaceId) && d.peers.get(from)?.waiting) dropPeer(key, from)
  }
}

function dropPeer(key, from) {
  const d = downloads.get(key)
  const wasServed = d ? isServed(d) : false
  if (!d || !removePeer(d, from)) return
  if (wasServed && !isServed(d)) pokeTransfers()
  if (d.peers.size === 0) {
    ipcRef?.emit('event:awareness', { channel: 'serving', spaceId: d.spaceId, path: d.path, peers: [], bytes: 0, total: 0, pausedKeys: [], waitingKeys: [] })
    emitDetailFrame(key, d.spaceId, d.path, [])
    downloads.delete(key)
    lastSummaryAt.delete(key)
    lastDetailAt.delete(key)
    return
  }
  emitBoth(key, true)
}

function emitSummary(key, force, now = Date.now()) {
  const d = downloads.get(key)
  if (!d) return
  if (!force && now - (lastSummaryAt.get(key) || 0) < SUMMARY_THROTTLE_MS) return
  lastSummaryAt.set(key, now)
  ipcRef?.emit('event:awareness', { channel: 'serving', ...summaryPayload(d) })
}

// bytes/total are aggregate SUMS across the downloaders (so bytes/total is the
// average progress for the collapsed bar) — NOT a single file's size. With N
// downloaders of an F-byte file, total ≈ N·F; never read it as the file size.
// `peers` names the downloaders only; a waiter is in `waitingKeys` and nowhere else.
function summaryPayload(d) {
  let bytes = 0
  let total = 0
  const peers = []
  const pausedKeys = []
  const waitingKeys = []
  for (const [profileKey, e] of d.peers) {
    if (e.waiting) { waitingKeys.push(profileKey); continue }
    peers.push(profileKey)
    bytes += e.bytes
    total += e.total
    if (e.paused) pausedKeys.push(profileKey)
  }
  return { spaceId: d.spaceId, path: d.path, peers, bytes, total, pausedKeys, waitingKeys }
}

// Is any peer receiving bytes from us right now? A paused entry is not: the question is asked
// before dropping the connections, and what a reconnect would do to a paused serve is unpark it.
export function hasRecentServe({ now = Date.now(), quietMs = 0 } = {}) {
  for (const d of downloads.values()) {
    for (const e of d.peers.values()) {
      if (!e.paused && !e.waiting && now - e.lastTs < quietMs) return true
    }
  }
  return false
}

// Snapshot of every live serve row for a space (the same payload the summary events
// carry) — requested by the renderer on mount so a view opened mid-download shows the
// indicator immediately instead of waiting for the next sweep re-announce.
export function listServeSummaries(spaceId) {
  const out = []
  for (const d of downloads.values()) {
    if (d.spaceId === spaceId) out.push(summaryPayload(d))
  }
  return out
}

// Every file a member is fetching from this device, in every space. Each row names the share it is
// served from and the file's size, which the summary's sums do not carry.
/** @returns {import('../contract/responses.js').TransferServing[]} */
export function listServing() {
  const out = []
  for (const d of downloads.values()) {
    let shareId = ''
    let size = 0
    for (const e of d.peers.values()) {
      shareId = e.shareId
      if (e.total > size) size = e.total
    }
    out.push({ ...summaryPayload(d), shareId, size })
  }
  return out
}

// A file is served while a member is fetching it; members only waiting for its hash do not count.
function isServed(d) {
  for (const e of d.peers.values()) if (!e.waiting) return true
  return false
}

// A file starting or ceasing to be served changes the transfer list; a peer joining a file that is
// already served does not, the awareness frames carry that.
function pokeTransfers() {
  ipcRef?.emit('event:transfers-updated', {})
}

function emitDetail(key, force, now = Date.now()) {
  const d = downloads.get(key)
  if (!d) return
  if (!force && now - (lastDetailAt.get(key) || 0) < DETAIL_THROTTLE_MS) return
  lastDetailAt.set(key, now)
  emitDetailFrame(key, d.spaceId, d.path, serveSnapshot(key).peers)
}

// Detail goes only to the clients that asked for this row. The summary channel stays a broadcast:
// it drives the collapsed avatar stack, which every view shows.
function emitDetailFrame(key, spaceId, path, peers) {
  const sub = detailSubs.get(key)
  if (!sub) return
  const payload = { channel: 'serving-detail', spaceId, path, peers }
  for (const clientId of sub.clients.keys()) {
    ipcRef?.emit('event:awareness', payload, clientId === ANONYMOUS_CLIENT ? undefined : { to: clientId })
  }
}

function serveSnapshot(key) {
  const d = downloads.get(key)
  if (!d) return { peers: [] }
  const peers = []
  for (const [profileKey, e] of d.peers) peers.push({ personKey: profileKey, bytes: e.bytes, total: e.total, paused: !!e.paused, waiting: !!e.waiting })
  return { peers }
}

// The owner is last and defaulted: a caller that has no client to name keeps the behaviour it had.
export function subscribeServeDetail(spaceId, path, clientId = ANONYMOUS_CLIENT) {
  const key = fileKey(spaceId, path)
  let sub = detailSubs.get(key)
  if (!sub) detailSubs.set(key, (sub = { clients: new Map(), spaceId, path }))
  // Refcount so two open surfaces on the same row don't kill each other's stream: detail flows
  // while this client's count is > 0, and one of its consumers closing only decrements.
  sub.clients.set(clientId, (sub.clients.get(clientId) || 0) + 1)
  // Explicitly, not as a side effect: subscribing re-arms a sub the quiet window had put to sleep,
  // so reopening a dropdown on a long-idle row starts streaming again. The previous shape got this
  // by replacing the whole entry on every subscribe, which also discarded the dormancy clock.
  sub.quietSince = 0
  // A subscription on a quiet file must still get sweep-driven authoritative frames.
  scheduleIdleSweep()
  return serveSnapshot(key)
}

// Read the current serve detail without touching the subscription refcount — used by the
// integration suite to assert snapshots without arming a stream.
/** @internal */
export function _getServeDetailForTests(spaceId, path) {
  return serveSnapshot(fileKey(spaceId, path))
}

export function unsubscribeServeDetail(spaceId, path, clientId = ANONYMOUS_CLIENT) {
  const key = fileKey(spaceId, path)
  const sub = detailSubs.get(key)
  const n = sub?.clients.get(clientId)
  // A client that holds nothing on this key decrements nothing. The unattributed decrement — any
  // caller able to drive any key to zero — is the bug this replaces.
  if (!n) return { ok: true }
  if (n > 1) sub.clients.set(clientId, n - 1)
  else sub.clients.delete(clientId)
  if (sub.clients.size === 0) { detailSubs.delete(key); lastDetailAt.delete(key) }
  return { ok: true }
}

// Every key a departed client held, whatever its counts — exact, rather than the dormancy window's
// timed approximation. It only fires for a client that truly detaches, which in the shipped
// single-pipe app is nothing: a renderer reload keeps the same client, so the window above is still
// what covers it until a daemon gives each client its own pipe.
export function dropServeDetailClient(clientId) {
  for (const [key, sub] of [...detailSubs]) {
    if (!sub.clients.delete(clientId)) continue
    if (sub.clients.size === 0) { detailSubs.delete(key); lastDetailAt.delete(key) }
  }
}

// Push the authoritative snapshot for a subscribed file — including the empty set, so a missed
// "peer gone" frame self-corrects on the next sweep instead of leaving a ghost row in the
// expanded dropdown. This replaces the renderer's serving:detail-get poll.
function emitDetailAuthoritative(key, now = Date.now()) {
  const sub = detailSubs.get(key)
  if (!sub) return
  lastDetailAt.set(key, now)
  emitDetailFrame(key, sub.spaceId, sub.path, serveSnapshot(key).peers)
}

function scheduleIdleSweep() {
  if (idleTimer || !current) return
  idleTimer = current.timers.setTimeout(runIdleSweep, IDLE_SWEEP_MS)
}

// A peer that stops requesting bytes without completing (e.g. it found the rest
// from another holder, or dropped) is evicted after IDLE_DROP_MS so its avatar
// doesn't linger; a paused peer gets the longer PAUSED_DROP_MS so a deliberate pause
// stays visible. Disconnect (onServeEnd) and completion handle the common cases; this
// is the backstop. Re-arms itself while any download is live.
function runIdleSweep(now = Date.now()) {
  idleTimer = null
  const stale = []
  for (const [key, d] of downloads) {
    for (const [from, e] of d.peers) {
      const ttl = e.paused ? PAUSED_DROP_MS : IDLE_DROP_MS
      if (now - e.lastTs > ttl) stale.push([key, from])
    }
  }
  for (const [key, from] of stale) dropPeer(key, from)
  // A peer that vanished without an end frame would otherwise pin its session forever.
  for (const session of serveSessions.reap(now, SERVE_SESSION_MAX_IDLE_MS)) noteServedRecipient(session)
  // Re-announce every still-live row (active AND paused): the renderer's soft-state TTL only
  // survives if summaries re-arrive without chunk traffic — a paused downloader otherwise
  // emits exactly one frame and is erased at the renderer TTL while this ledger keeps it for
  // PAUSED_DROP_MS. The sweep cadence IS the re-announce throttle — for detail too: every
  // subscribed file gets its authoritative (possibly empty) snapshot pushed each tick.
  for (const key of downloads.keys()) emitSummary(key, true, now)
  // A sub quiet past the window goes DORMANT, not evicted: it stops receiving sweep
  // frames and stops holding the timer (a leaked subscription costs one map entry, not a
  // forever-armed sweep), but stays registered so a new serve for its key (onServeStart)
  // wakes it — an open dropdown is never starved after a quiet spell.
  let wakefulSubs = 0
  for (const [key, sub] of detailSubs) {
    if (downloads.has(key)) sub.quietSince = 0
    else if (!sub.quietSince) sub.quietSince = now
    if (sub.quietSince && now - sub.quietSince > DETAIL_SUB_QUIET_MS) continue
    wakefulSubs++
    emitDetailAuthoritative(key, now)
  }
  // Open audit sessions keep the sweep armed too. A serve that never reaches its total — the peer
  // found the rest from another holder, paused, or resumed from an existing partial — is closed
  // only by the reaper, and without this the sweep stops the moment the last live row drops and
  // those bytes are never recorded at all.
  if (downloads.size > 0 || wakefulSubs > 0 || serveSessions.size() > 0) scheduleIdleSweep()
}

/** @internal */
export function _sweepServeLedgerNow(now) { runIdleSweep(now) }

function resetServeLedger() {
  serveSessions.clear()
  servedTimings.clear()
  if (idleTimer) { current?.timers.clear(idleTimer); idleTimer = null }
  downloads.clear()
  waitingByPeer.clear()
  detailSubs.clear()
  lastSummaryAt.clear()
  lastDetailAt.clear()
  hashKeys.clear()
  pendingControls.clear()
  pendingBaselines.clear()
}

export class ServeLedger extends Subsystem {
  constructor(name, deps) { super(name, deps); this.require('ipc') }

  async _open() {
    ipcRef = this.deps.ipc
    current = this
  }

  // Runs after the overlay teardown, which is what emits the serve-end events in the first place.
  // End the sessions still open: one that covered its file still notes its recipient. The notes
  // are handed to the file recipients before this resolves, and their own close, which the boot
  // root's start order runs next, drains the writes.
  async _close() {
    for (const session of serveSessions.reap(Date.now(), 0)) noteServedRecipient(session, { closing: true })
    await Promise.allSettled([...noting])
    resetServeLedger()
    ipcRef = null
    current = null
  }
}
