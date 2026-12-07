// Builds the durable audit record. Pure — no store, no clock — so the shape is testable
// without a Corestore.
//
// The governing rule is ZERO JOINS AT RENDER TIME: everything the viewer displays or searches
// must be in the row itself. Live state cannot be joined against — leaving a space deletes its
// record, and a peer's name needs that peer online or replicated — so a row holding only ids
// would render raw hex forever. Hence a name snapshot on every participant, taken at write time.
//
// buildRecord below IS the row schema — every `audit-log` bee row is one of its results, and
// nothing else writes one. The contract derives the vocabularies (category, outcome, actor type,
// target kind) from audit-kinds.js, but still hand-writes the FIELD LIST in AuditEntry, so a field
// added here has to be added there too; bumping SCHEMA_VERSION without doing so leaves the two
// disagreeing with no gate between them.
//
// `installId` is the anonymous per-install UUID, not a key: it groups a machine's own rows and
// never leaves it except through an export the user asks for. The word `device` is reserved for a
// real device key, and the bee's `by-device/` index is the no-space index, unrelated to either.
import { isKnownKind, categoryOf, tierOf, ACTOR_TYPE, OUTCOME, OUTCOMES, TARGET_KINDS } from '../contract/audit-kinds.js'
import { NAME_MAX } from '../contract/limits.js'
import { shownSubject } from '../contract/audit-subject.js'
import { foldSearchText } from '../contract/text-fold.js'

export const SCHEMA_VERSION = 2

// The participant shapes every row is assembled from. A row's shape is not a per-site decision:
// normalizeActor, normalizeSpace and normalizeTarget below are their only readers, and they read
// exactly these fields.

// The key and name default to null because most producers do not know them; audit-log fills them
// from the live identity at write time and calls this with both.
export function selfActor(key = null, name = null) {
  return { type: ACTOR_TYPE.SELF, key: key ?? null, name: name ?? null }
}

// The name is resolved by the caller: it needs the live roster or the space record, which this
// module deliberately cannot reach.
export function peerActor(key, name) {
  return { type: ACTOR_TYPE.PEER, key: key ?? null, name: name ?? null }
}

export function systemActor() {
  return { type: ACTOR_TYPE.SYSTEM, key: null, name: null }
}

export function spaceRef(id, name) {
  return id ? { id, name: name ?? null } : null
}

export function targetRef(kind, id, name) {
  return { kind, id: id ?? null, name: name ?? null }
}

const SEARCH_MAX = 300
const CODE_MAX = 64

// Composed before the clamp: a decomposed name is longer in code units, so clamping it first would
// keep less of it than its composed spelling and could cut an accent off its letter.
function clampName(value) {
  return typeof value === 'string' && value ? value.normalize('NFC').slice(0, NAME_MAX) : null
}

function normalizeActor(actor) {
  if (!actor) return null
  return { type: actor.type, key: actor.key || null, name: clampName(actor.name) }
}

function normalizeSpace(space) {
  if (!space || !space.id) return null
  return { id: space.id, name: clampName(space.name) }
}

// Refused rather than stored, exactly as an unknown kind or outcome is: the viewer groups and links
// on this field, so a spelling it does not know is a row that no filter can ever surface.
function normalizeTarget(target) {
  if (!target) return null
  if (!TARGET_KINDS.includes(target.kind)) throw new Error('audit: unknown target kind ' + target.kind)
  return { kind: target.kind, id: target.id || null, name: clampName(target.name) }
}

// Proper nouns only, deliberately language-independent: the participant names, then the names and
// paths the subject shows. The kind is NOT included: the renderer resolves a typed term against its
// translated kind text and passes the matches as `searchKinds`, so search works in all five
// locales without storing localized text. A query derives this from the row rather than reading
// the stored `search`, so a row written by any version is found by everything it shows.
export function searchText(rec) {
  return foldSearchText(
    [rec.actor?.name, rec.space?.name, rec.target?.name, ...Object.values(shownSubject(rec.kind, rec.subject))]
      .filter(Boolean)
      .join(' '),
  )
}

const objectOrNull = (value) => (value && typeof value === 'object' ? value : null)

export function buildRecord({
  seq,
  ts,
  tzOffset = 0,
  kind,
  actor = null,
  space = null,
  target = null,
  subject = null,
  timing = null,
  outcome = OUTCOME.OK,
  code = null,
  installId = null,
}) {
  if (!isKnownKind(kind)) throw new Error('audit: unknown kind ' + kind)
  if (!OUTCOMES.includes(outcome)) throw new Error('audit: unknown outcome ' + outcome)
  if (!Number.isInteger(seq) || seq < 0) throw new Error('audit: seq must be a non-negative integer')
  const a = normalizeActor(actor)
  const s = normalizeSpace(space)
  const t = normalizeTarget(target)
  const rec = {
    v: SCHEMA_VERSION,
    seq,
    ts,
    tzOffset,
    kind,
    category: categoryOf(kind),
    tier: tierOf(kind),
    outcome,
    code: typeof code === 'string' && code ? code.slice(0, CODE_MAX) : null,
    installId: installId || null,
    actor: a,
    space: s,
    target: t,
    subject: objectOrNull(subject),
    timing: objectOrNull(timing),
  }
  return { ...rec, search: searchText(rec).slice(0, SEARCH_MAX) }
}
