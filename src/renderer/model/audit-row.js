// Pure record -> display-row mapping. Plain JS so it unit-tests under brittle-node alongside the
// worker's audit modules.
//
// Every field it reads is snapshotted in the record itself — nothing here joins against live
// state, because a row routinely outlives the space, share or peer it describes. The one exception
// is the actor's face: the record carries none, so the caller hands in the live profile and roster,
// and a face that is gone falls back to the initials.
import { formatDuration } from './connectivity.js'
import { formatSize } from '../format/bytes.js'
import { RELAY_MODES } from '../../shared/contract/relay-apply.js'
import { RELAY_KINDS } from '../../shared/contract/relay-key.js'
import { shownSubject } from '../../shared/contract/audit-subject.js'
import { foldSearchText } from '../../shared/contract/text-fold.js'
import { leftOutOfSubject, leftOutSplit } from './left-out.js'
/** @import { AuditEntry, AuditFilters } from '../types/types.js' */

/** @typedef {{ key: string | null, name: string | null }} ActorLabel */
/** @typedef {{ labelKey: string, tone: 'error' | 'passive' }} RowBadge */
/** @typedef {{ [key: string]: string, actor: string, space: string, target: string }} SentenceValues */
/** @typedef {{ text: string, key?: never, values?: never } | { key: string, values?: Record<string, string | number>, text?: never }} MetaPart */
/** @typedef {{ key: string, entries: AuditEntry[] }} DayGroup */
/** @typedef {{ text: string, field?: undefined, value?: undefined } | { field: string, value: string, text?: undefined }} SentenceSegment */
/** @typedef {{ key: 'empty' | 'emptyFiltered' | 'emptyNetwork', icon: 'history' | 'search' | 'hub' }} EmptyState */

// Which participant a row is "about". `actorLabelKey` distinguishes the three cases the copy
// has to handle: you did it, a named peer did it, or the app did it on its own.
/** @internal @param {AuditEntry} entry @returns {ActorLabel} */
export function actorLabel(entry) {
  const actor = entry.actor
  if (!actor || actor.type === 'system') return { key: 'activityLog.actorSystem', name: null }
  if (actor.type === 'self') return { key: 'activityLog.actorSelf', name: null }
  return { key: null, name: actor.name || null }
}

// What the row's avatar bubble should render: an icon for the app itself, a short "You" label
// for own actions (matching the sentence copy), initials for a peer.
/** @param {AuditEntry} entry @returns {'self' | 'peer' | 'system'} */
export function avatarKind(entry) {
  if (!entry.actor || entry.actor.type === 'system') return 'system'
  if (entry.actor.type === 'self') return 'self'
  return 'peer'
}

// The image for the row's avatar disc, or null for the initials / "You" fallback. A peer's face is
// read from the CURRENT roster of the row's own space, so it shows only while that peer is still a
// member there with an avatar set.
/**
 * @param {AuditEntry} entry
 * @param {{ selfAvatar: string | null, members: readonly { publicKey: string, avatar?: string | null }[] }} live
 * @returns {string | null}
 */
export function actorAvatar(entry, { selfAvatar, members }) {
  const kind = avatarKind(entry)
  if (kind === 'self') return selfAvatar || null
  if (kind !== 'peer' || !entry.actor?.key) return null
  return members.find((m) => m.publicKey === entry.actor?.key)?.avatar || null
}

/** @param {AuditEntry} entry */
export function actorInitials(entry) {
  const actor = entry.actor
  if (!actor || avatarKind(entry) !== 'peer') return null
  const name = (actor.name || shortKey(actor.key) || '').trim()
  if (!name) return '?'
  const parts = name.split(/\s+/).filter(Boolean)
  const letters = parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : name.slice(0, 2)
  return letters.toUpperCase()
}

// A badge marks an EXCEPTIONAL row: only a denied or failed outcome, in the red token (that token's
// sanctioned meaning). The attribution tier never badges — a peer-observed row is the common case,
// so it would be chrome, and the sentence already names the peer. The tier stays on the record for
// the export and the backend console.
//
// A connectivity row keeps outcome 'ok' — the vocabulary answers "did the described ACT succeed",
// and a network state is not an act, so 'error' would render FAILED and read as a failed transfer.
// Severity is keyed on the kind instead, reusing the SHIPPED connectivity strings so the log, the
// status dot and the toast say the same word. Peer rows get none: a member closing a laptop is
// routine, and a badge on a routine row is chrome.
/** @type {Readonly<Record<string, RowBadge>>} */
const KIND_BADGE = {
  'network.offline': { labelKey: 'connectivity.offline', tone: 'error' },
  'network.blocked': { labelKey: 'connectivity.offline', tone: 'error' },
  'network.at_risk': { labelKey: 'connectivity.limited', tone: 'passive' },
}

/** @param {AuditEntry} entry @returns {RowBadge | null} */
export function rowBadge(entry) {
  if (entry.outcome === 'denied') return { labelKey: 'activityLog.badgeDenied', tone: 'error' }
  if (entry.outcome === 'error') return { labelKey: 'activityLog.badgeFailed', tone: 'error' }
  return KIND_BADGE[entry.kind] || null
}

// `history` is the log's own mark; a device connectivity row gets the app's Network glyph instead,
// so the device family reads as one family. Peer rows are not system rows — they keep the person's
// initials, which is the correct read.
/** @param {AuditEntry} entry @returns {'hub' | 'history'} */
export function systemIcon(entry) {
  return entry.category === 'network' ? 'hub' : 'history'
}

/** @internal @param {AuditEntry} entry */
export function isSystemRow(entry) {
  return !entry.actor || entry.actor.type === 'system'
}

// WHY a request was refused, as an i18n key for the meta line. Without it the two refusals a
// reader can actually act on are indistinguishable: a peer asking for content it is not entitled
// to, and a peer asking before its identity was verified (routine on a fresh connection, since the
// content channel is bound before the hello that authenticates it).
//
// Closed set, not a passthrough: an unknown reason — a row written by another version, or a kind
// whose subject.reason means something else entirely — renders nothing rather than a raw key.
const DENIAL_REASONS = new Set(['not-a-member', 'unauthenticated'])

/** @param {AuditEntry} entry */
export function denialReasonKey(entry) {
  const reason = entry.outcome === 'denied' ? entry.subject?.reason : null
  return typeof reason === 'string' && DENIAL_REASONS.has(reason) ? 'activityLog.denialReason.' + reason : null
}

// The i18n key for the sentence. One key per kind keeps the whole sentence translatable as a
// unit — a sentence assembled from fragments cannot be reordered for other languages.
/** @param {AuditEntry} entry */
export function sentenceKey(entry) {
  return kindSentenceKey(entry.kind)
}

/** @param {string} kind */
function kindSentenceKey(kind) {
  return 'activityLog.kind.' + kind
}

/** @type {SentenceValues} */
const NO_NAMES = { actor: '', space: '', target: '' }

// The kinds a search term reaches through the words the viewer reads for them: the kind's label, or
// its sentence with the names left out. A stored row holds names only, so this is how "approved"
// or "zugelassen" finds a row; the worker passes a row whose names OR kind match. Null for a blank
// term, which searches nothing.
/**
 * @param {string} term
 * @param {readonly string[]} kinds
 * @param {(key: string, values?: SentenceValues) => string} translate
 * @returns {string[] | null}
 */
export function searchKindsFor(term, kinds, translate) {
  const needle = foldSearchText(term.trim())
  if (!needle) return null
  const contains = (/** @type {string} */ text) => foldSearchText(text.replace(/\s+/g, ' ').trim()).includes(needle)
  return kinds.filter((kind) => contains(translate('activityLog.kindLabel.' + kind))
    || contains(translate(kindSentenceKey(kind), NO_NAMES)))
}

// Interpolation values for that sentence. Names are already snapshots; the fallbacks keep a row
// readable when a peer never published a display name.
/** @param {AuditEntry} entry @returns {SentenceValues} */
export function sentenceValues(entry) {
  const requester = entry.subject?.requester
  return {
    // A peer we refused is usually not a member of any space we share — that is why it was
    // refused — so its name rarely resolves. The short key is still an identity a reader can
    // correlate, and beats a sentence with a hole in it.
    actor: entry.actor?.name || (typeof requester === 'string' ? requester : null) || shortKey(entry.actor?.key) || '',
    space: entry.space?.name || '',
    target: entry.target?.name || '',
  }
}

/** @param {string | null | undefined} key */
export function shortKey(key) {
  return typeof key === 'string' && key ? key.slice(0, 12) : null
}

// A sentence is ONE translatable string, split back into parts around U+001F sentinels so the
// entity names inside it can carry emphasis. Interpolate-then-split (not <Trans>) keeps the
// translator's word order because we parse THEIR rendered output; U+001F cannot occur in a display
// name, so a name containing punctuation or two fields sharing a value can never confuse the split.
/** @internal */
export const FIELD_SENTINEL = '\u001F'
/** @internal */
export const SENTENCE_FIELDS = ['actor', 'space', 'target']

/** @returns {SentenceValues} */
export function sentinelValues() {
  /** @type {SentenceValues} */
  const out = { actor: '', space: '', target: '' }
  for (const field of SENTENCE_FIELDS) out[field] = FIELD_SENTINEL + field + FIELD_SENTINEL
  return out
}

// Returns [{ text }] and [{ field, value }] segments in render order. A field whose value is
// empty degrades to nothing rather than leaving a hole in the sentence.
/** @param {string} rendered @param {SentenceValues | null | undefined} values @returns {SentenceSegment[]} */
export function splitSentence(rendered, values) {
  /** @type {SentenceSegment[]} */
  const segments = []
  let buffer = ''
  for (const part of String(rendered).split(FIELD_SENTINEL)) {
    if (SENTENCE_FIELDS.includes(part)) {
      const value = values?.[part] || ''
      if (value) {
        if (buffer) { segments.push({ text: buffer }); buffer = '' }
        segments.push({ field: part, value })
        continue
      }
      continue
    }
    buffer += part
  }
  if (buffer) segments.push({ text: buffer })
  return segments
}

// One byte size means one string everywhere: formatSize.js owns the ladder, and eslint pins it.
/** @internal @param {number} bytes @param {string} [locale] */
export function formatBytes(bytes, locale) {
  if (!Number.isFinite(bytes) || bytes < 0) return null
  return formatSize(bytes, locale)
}

/** @internal @param {number} n @param {string} [locale] */
export function formatCount(n, locale) {
  return Number.isFinite(n) ? n.toLocaleString(locale) : null
}

// Closed set, like DENIAL_REASONS: a cause written by a newer version renders nothing rather than a
// raw key.
const NETWORK_CAUSES = new Set([
  'os-offline', 'dht-unreachable', 'no-public-address', 'symmetric-nat',
  'udp-degraded', 'peers-unreachable', 'vpn-only-route',
])

// The hold-down means a degraded row lands about a minute after the transition. Below this the gap
// is not worth a clause; above it, naming the real start keeps the row honest without backdating
// `ts`, which the prune path's clock hysteresis relies on.
const START_GAP_MS = 30000

/** @param {string | number | boolean | null | undefined} v */
const finiteNumber = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** @param {number} ts */
function formatClock(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

/** @typedef {ReturnType<typeof shownSubject>} ShownSubject */

/** @param {NonNullable<AuditEntry['subject']>} subject @param {ShownSubject} shown @returns {MetaPart[]} */
function relayedMeta(subject, shown) {
  const plane = subject.plane === 'content' ? [{ key: 'activityLog.relay.plane.content' }] : []
  if (subject.via === 'own') {
    const label = shown.relayLabel
    return [...plane, label ? { key: 'activityLog.relay.ownLabelled', values: { label } } : { key: 'activityLog.relay.own' }]
  }
  return [...plane, { key: 'activityLog.relay.providedBy', values: { name: shown.relayProvider ?? '' } }]
}

// What sharing a folder left out: the total, then each reason that has a number.
/** @param {NonNullable<AuditEntry['subject']>} subject @param {string} [locale] @returns {MetaPart[]} */
function leftOutMeta(subject, locale) {
  const { total, reasons } = leftOutSplit(leftOutOfSubject(subject))
  if (total === 0) return []
  return [
    { key: 'activityLog.metaLeftOut', values: { formatted: formatCount(total, locale) ?? String(total) } },
    ...reasons.map((reason) => ({ key: reason.key, values: { count: reason.count } })),
  ]
}

/** @param {NonNullable<AuditEntry['subject']>} subject @returns {MetaPart[]} */
function relayedForMeta(subject) {
  const relayedMs = finiteNumber(subject.relayedMs)
  return relayedMs === null ? [] : [{ key: 'activityLog.relay.relayedFor', values: { duration: formatDuration(relayedMs) } }]
}

/** @type {ReadonlySet<string>} */
const RELAY_KIND_SET = new Set(RELAY_KINDS)
// 'off' is a turned_off row's whole sentence, never a detail.
/** @type {ReadonlySet<string>} */
const ACTIVE_RELAY_MODES = new Set(RELAY_MODES.filter((mode) => mode !== 'off'))

/** @param {NonNullable<AuditEntry['subject']>} subject @returns {MetaPart[]} */
function relayKindMeta(subject) {
  return typeof subject.relayKind === 'string' && RELAY_KIND_SET.has(subject.relayKind)
    ? [{ key: 'networkSettings.relays.kind.' + subject.relayKind }]
    : []
}

/** @param {NonNullable<AuditEntry['subject']>} subject @returns {MetaPart[]} */
function relayModeMeta(subject) {
  return typeof subject.mode === 'string' && ACTIVE_RELAY_MODES.has(subject.mode)
    ? [{ key: 'activityLog.relay.mode.' + subject.mode }]
    : []
}

/** @param {ShownSubject} shown @returns {MetaPart[]} */
function replacedRelayMeta(shown) {
  const previous = shown.previousRelay
  return previous ? [{ key: 'activityLog.relay.previous', values: { previous } }] : []
}

// The detail a kind adds after the generic fields. The relay settings rows read closed sets, like
// DENIAL_REASONS: a relay kind or mode written by another version renders nothing rather than a raw
// key. turned_off adds nothing, because its sentence already names the relay.
/** @type {Readonly<Record<string, (subject: NonNullable<AuditEntry['subject']>, shown: ShownSubject) => MetaPart[]>>} */
const KIND_META = {
  'network.peer_relayed': relayedMeta,
  'network.peer_direct': relayedForMeta,
  'relay.added': (subject) => [...relayKindMeta(subject), ...relayModeMeta(subject)],
  'relay.replaced': (subject, shown) => [...relayKindMeta(subject), ...relayModeMeta(subject), ...replacedRelayMeta(shown)],
  'relay.removed': relayKindMeta,
  'relay.turned_on': relayModeMeta,
  'relay.mode_changed': relayModeMeta,
}

/** @param {string} kind @param {NonNullable<AuditEntry['subject']>} subject @param {ShownSubject} shown @returns {MetaPart[]} */
function kindMeta(kind, subject, shown) {
  return Object.hasOwn(KIND_META, kind) ? KIND_META[kind](subject, shown) : []
}

// The muted second line: space name first (the row's strongest context), then the kind's detail.
// Returns STRUCTURED parts — `{ key, values }` for anything translatable, `{ text }` for a proper
// noun or a formatted number — never a finished string: the component translates. The subject's
// names and paths come from shownSubject, which the search reads too.
/** @param {AuditEntry} entry @param {string} [locale] @returns {MetaPart[]} */
export function metaParts(entry, locale) {
  /** @type {MetaPart[]} */
  const parts = []
  if (entry.space?.name) parts.push({ text: entry.space.name })
  /** @type {NonNullable<AuditEntry['subject']>} */
  const subject = entry.subject || {}
  const shown = shownSubject(entry.kind, subject)
  // Which folder a transferred file came from. A proper noun like the space name, so it is pushed
  // as text and needs no catalogue entry; null on a loose file, which renders no segment.
  if (shown.folder) parts.push({ text: shown.folder })
  const fileCount = finiteNumber(subject.fileCount)
  if (fileCount !== null) {
    const files = formatCount(fileCount, locale)
    if (files !== null) {
      parts.push({ key: 'activityLog.metaFiles', values: { count: fileCount, formatted: files } })
    }
  }
  parts.push(...leftOutMeta(subject, locale))
  const bytes = finiteNumber(subject.bytes)
  if (bytes !== null) {
    const size = formatBytes(bytes, locale)
    if (size) parts.push({ text: size })
  }
  if (shown.mountPath) parts.push({ text: shown.mountPath })
  if (shown.to) parts.push({ text: shown.to })

  parts.push(...kindMeta(entry.kind, subject, shown))
  parts.push(...timingMeta(entry, locale))
  if (entry.category === 'network') {
    if (typeof entry.code === 'string' && NETWORK_CAUSES.has(entry.code)) {
      parts.push({ key: 'activityLog.cause.' + entry.code })
    }
    const durationMs = finiteNumber(subject.durationMs)
    if (durationMs !== null) {
      parts.push({ key: 'activityLog.wasOfflineFor', values: { duration: formatDuration(durationMs) } })
    }
    const sinceTs = finiteNumber(subject.sinceTs)
    if (sinceTs !== null && entry.ts - sinceTs >= START_GAP_MS) {
      parts.push({ key: 'activityLog.startedAt', values: { time: formatClock(sinceTs) } })
    }
  }
  return parts
}

const TIMED_META_MS = 1000

// A finished transfer says how long it took and how fast it went on average while it moved; one
// that stopped says how far it got. A row recorded without timing, or done within a second, says
// neither.
/** @param {AuditEntry} entry @param {string} [locale] @returns {MetaPart[]} */
function timingMeta(entry, locale) {
  const timing = entry.timing
  if (!timing || !(timing.activeMs > 0) || timing.endedAt - timing.startedAt < TIMED_META_MS) return []
  const took = formatDuration(timing.endedAt - timing.startedAt)
  if (entry.outcome !== 'ok') {
    const received = formatBytes(timing.bytes, locale)
    return received ? [{ key: 'activityLog.stoppedAfter', values: { duration: took, received } }] : []
  }
  const speed = formatBytes(Math.round((timing.bytes * 1000) / timing.activeMs), locale)
  return [{ key: 'activityLog.took', values: { duration: took } }, ...(speed ? [{ text: `${speed}/s` }] : [])]
}

// Day buckets for the grouped list. Uses the viewer's current locale day boundaries, not the
// tzOffset stored on the row: the grouping answers "when did this happen for me, now".
/** @internal @param {number} ts @param {number} [now] */
export function dayKey(ts, now = Date.now()) {
  const day = 86400000
  const startOfToday = new Date(now)
  startOfToday.setHours(0, 0, 0, 0)
  const start = startOfToday.getTime()
  if (ts >= start) return 'today'
  if (ts >= start - day) return 'yesterday'
  return new Date(ts).toISOString().slice(0, 10)
}

/** @param {AuditEntry[]} entries @param {number} [now] @returns {DayGroup[]} */
export function groupByDay(entries, now = Date.now()) {
  /** @type {DayGroup[]} */
  const groups = []
  /** @type {DayGroup | null} */
  let current = null
  for (const entry of entries) {
    const key = dayKey(entry.ts, now)
    if (!current || current.key !== key) {
      current = { key, entries: [] }
      groups.push(current)
    }
    current.entries.push(entry)
  }
  return groups
}

// Which empty state the viewer should show, and the glyph for it. Lives here rather than inline in
// the screen so the branching is unit-testable and does not push an already-over-budget component
// further past the complexity guardrail.
//
// An empty NETWORK log is good news, not a failed search — but only when nothing else narrows the
// view: with a date range applied, "the whole time it has been running" is false the moment an
// outage exists outside the window.
/** @param {AuditFilters} filters @param {boolean} active @returns {EmptyState} */
export function emptyStateFor(filters, active) {
  if (!active) return { key: 'empty', icon: 'history' }
  const networkOnly = filters.categories.length === 1
    && filters.categories[0] === 'network'
    && !filters.search.trim()
    && !filters.spaceId
    && !filters.actorKey
    && filters.sinceDays === null
  return networkOnly
    ? { key: 'emptyNetwork', icon: 'hub' }
    : { key: 'emptyFiltered', icon: 'search' }
}
