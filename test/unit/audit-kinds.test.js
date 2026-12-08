import test from 'brittle'
import { KINDS, CATEGORY, CATEGORIES, TARGET_KINDS, SPACE_ACTIVITY_KINDS, isKnownKind, categoryOf, tierOf } from '../../src/shared/contract/audit-kinds.js'

const RELAY_SETTING_KINDS = [
  'relay.added',
  'relay.mode_changed',
  'relay.removed',
  'relay.replaced',
  'relay.turned_off',
  'relay.turned_on',
]

test('every kind declares a valid category and tier', (t) => {
  for (const [kind, meta] of Object.entries(KINDS)) {
    t.ok(CATEGORIES.includes(meta.category), kind + ' has a known category')
    t.ok(['A', 'B', 'C'].includes(meta.tier), kind + ' has a known tier')
  }
})

test('accessors agree with the table', (t) => {
  t.is(categoryOf('serve.completed'), CATEGORY.FILES)
  t.is(tierOf('serve.completed'), 'B')
  t.ok(isKnownKind('space.created'))
  t.absent(isKnownKind('space.exploded'))
})

test('app and device housekeeping is deliberately absent', (t) => {
  for (const kind of ['app.updated', 'app.worker_crashed', 'storage.cleanup', 'settings.download_folder', 'feedback.sent']) {
    t.absent(isKnownKind(kind), kind + ' is not an audit event — it answers no "who did what" question')
  }
})

test('recurring folder-sync churn is deliberately absent', (t) => {
  t.absent(isKnownKind('share.scan.completed'), 'the periodic reconcile records nothing')
  t.ok(isKnownKind('share.mounted'), 'the deliberate act of mounting carries the file totals instead')
})

test('a removal is told apart by who made it, and never mistaken for a withdrawn vouch', (t) => {
  t.is(tierOf('membership.removed'), 'A', 'our own removal of a member is our own act')
  t.is(tierOf('member.removed'), 'C', 'another owner\'s removal is read from that owner\'s record')
  t.is(tierOf('space.removed_from'), 'B', 'our own removal may be all a member tells us')
  t.ok(isKnownKind('membership.approval_revoked'), 'withdrawing our own vouch after a leave is its own kind')
  t.is(tierOf('membership.approval_revoked'), 'C', 'it is learned through replication, not a live frame')
})

test('the security category is what remains of the old app bucket', (t) => {
  const security = Object.entries(KINDS).filter(([, m]) => m.category === CATEGORY.SECURITY).map(([k]) => k)
  t.alike(security.sort(), [
    'audit.suppressed',
    'managed.changed',
    'managed.joined',
    'managed.left',
    'security.creator_divergence',
    'security.integrity_failure',
    'security.serve_denied',
  ])
})

test('the network category is exactly the connectivity vocabulary and the relay settings that shape it', (t) => {
  const network = Object.entries(KINDS).filter(([, m]) => m.category === CATEGORY.NETWORK).map(([k]) => k)
  t.alike(network.sort(), [
    'network.at_risk',
    'network.blocked',
    'network.offline',
    'network.peer_back',
    'network.peer_direct',
    'network.peer_lost',
    'network.peer_relayed',
    'network.restored',
    ...RELAY_SETTING_KINDS,
  ])
})

test('a relay settings row is this install acting, and points at a relay', (t) => {
  for (const kind of RELAY_SETTING_KINDS) t.is(tierOf(kind), 'A', kind + ' is first-party')
  t.ok(TARGET_KINDS.includes('relay'))
})

test('the device family is first-party and the peer family is handshake-attributed', (t) => {
  for (const kind of ['network.offline', 'network.blocked', 'network.at_risk', 'network.restored']) {
    t.is(tierOf(kind), 'A', kind + ' is measured on this device')
  }
  for (const kind of ['network.peer_lost', 'network.peer_back', 'network.peer_relayed', 'network.peer_direct']) {
    t.is(tierOf(kind), 'B', kind + ' rides the handshake identity binding')
  }
})

test('a settling verdict and a canary result are deliberately not kinds', (t) => {
  t.absent(isKnownKind('network.unknown'), 'one contentless row per app launch')
  t.absent(isKnownKind('network.canary_failed'), 'our seeder being down must never become the user\'s verdict')
})

// Every kind takes a side, so a new kind cannot reorder the spaces list without a decision.
const NOT_SPACE_ACTIVITY = [
  'space.left',
  'space.removed_from',
  'invite.minted',
  'transfer.failed',
  'file.share_failed',
  'serve.completed',
  'security.serve_denied',
  'security.integrity_failure',
  'security.creator_divergence',
  'audit.suppressed',
  'managed.joined',
  'managed.changed',
  'managed.left',
  'network.offline',
  'network.blocked',
  'network.at_risk',
  'network.restored',
  'network.peer_lost',
  'network.peer_back',
  'network.peer_relayed',
  'network.peer_direct',
  ...RELAY_SETTING_KINDS,
]

test('every kind either makes its space active or deliberately does not', (t) => {
  for (const kind of SPACE_ACTIVITY_KINDS) t.ok(isKnownKind(kind), kind + ' is a known kind')
  for (const kind of Object.keys(KINDS)) {
    const counts = SPACE_ACTIVITY_KINDS.includes(kind)
    const excluded = NOT_SPACE_ACTIVITY.includes(kind)
    t.ok(counts !== excluded, kind + ' is on exactly one side')
  }
})

test('connectivity, security, settings and leaving never reorder the spaces list', (t) => {
  for (const kind of Object.keys(KINDS)) {
    const category = categoryOf(kind)
    if (category === CATEGORY.NETWORK || category === CATEGORY.SECURITY) t.absent(SPACE_ACTIVITY_KINDS.includes(kind), kind)
  }
  t.absent(SPACE_ACTIVITY_KINDS.includes('space.left'), 'a space being left is not active')
})
