import test from 'brittle'
import { MAX_LENT_RECORDS, MAX_NAMED_REMOVALS, allLifted, asksToComeBack, keptThroughUnread, lentRecords, namedRemovals, ownRemovalSettled, recordsToLend, removalStands } from '../../src/shared/spaces/membership/removal-notice.js'

const key = (c) => c.repeat(64)
const SELF = key('a')
const OWNER = key('b')
const OTHER = key('c')

test('removals named on the wire are read as a short list of owner key and log position, or as none', (t) => {
  t.alike(namedRemovals([{ by: OWNER, seq: 4, extra: 'dropped' }]), [{ by: OWNER, seq: 4 }])
  t.alike(namedRemovals(undefined), [])
  t.alike(namedRemovals('nope'), [])
  t.alike(namedRemovals([{ by: OWNER, seq: -1 }]), [], 'a negative position')
  t.alike(namedRemovals([{ by: OWNER, seq: 1.5 }]), [], 'a fractional position')
  t.alike(namedRemovals([{ by: 'short', seq: 1 }]), [], 'not a person key')
  t.alike(namedRemovals([{ by: OWNER, seq: 1 }, null]), [], 'one bad entry spoils the list')
  const many = Array.from({ length: MAX_NAMED_REMOVALS + 1 }, (_, seq) => ({ by: OWNER, seq }))
  t.alike(namedRemovals(many), [], 'longer than a readmission can lift')
})

test('a notice lends the removers\' profiles and those of every owner the fold read, and nothing without a removal', (t) => {
  t.alike(recordsToLend([{ by: OTHER }], [OWNER, OTHER, SELF]), [OTHER, OWNER, SELF], 'the remover first, each profile once')
  t.alike(recordsToLend([{ by: OWNER }], null), [OWNER], 'a fold that named no owners still lends the remover')
  t.alike(recordsToLend([], [OWNER, OTHER]), [], 'no removal stands: nothing to show')
  const many = Array.from({ length: MAX_LENT_RECORDS + 5 }, (_, i) => i.toString(16).padStart(64, '0'))
  const lent = recordsToLend([{ by: OWNER }], many)
  t.is(lent.length, MAX_LENT_RECORDS, 'never more than one notice lends')
  t.is(lent[0], OWNER, 'and the remover is among them')
})

test('the profiles a notice names are read as a short list of person keys, or as none', (t) => {
  t.alike(lentRecords([OWNER, OTHER, OWNER]), [OWNER, OTHER], 'each once')
  t.alike(lentRecords(undefined), [], 'a notice from a build that lends nothing')
  t.alike(lentRecords('nope'), [])
  t.alike(lentRecords([OWNER, 'short']), [], 'one bad entry spoils the list')
  t.alike(lentRecords([OWNER, null]), [])
  t.alike(lentRecords(Array.from({ length: MAX_LENT_RECORDS + 1 }, () => OWNER)), [], 'longer than a notice lends')
})

test('every named removal has to be lifted, and naming none lifts nothing', (t) => {
  const lifted = [{ by: OWNER, seq: 4 }, { by: OTHER, seq: 9 }]
  t.ok(allLifted([{ by: OWNER, seq: 4 }], lifted))
  t.ok(allLifted([{ by: OTHER, seq: 9 }, { by: OWNER, seq: 4 }], lifted))
  t.absent(allLifted([{ by: OWNER, seq: 4 }, { by: OWNER, seq: 5 }], lifted), 'a later removal by the same owner')
  t.absent(allLifted([], lifted))
})

test('a removal we are told of stands when nothing we hold speaks against it', (t) => {
  t.ok(removalStands({ named: [{ by: OWNER, seq: 4 }], liftedOver: [], by: OWNER, selfKey: SELF }))
  t.ok(removalStands({ named: [], liftedOver: [], by: OWNER, selfKey: SELF }), 'a member that names no removal is still believed')
  t.ok(removalStands({
    named: [{ by: OTHER, seq: 2 }], liftedOver: [], by: OTHER, selfKey: SELF,
    owners: new Set([OWNER]), seniority: [OWNER],
  }), 'a remover our records do not know as an owner: we may have been offline when they became one')
})

test('a removal the readmission that let us back in lifted does not stand again', (t) => {
  const liftedOver = [{ by: OWNER, seq: 4 }]
  t.absent(removalStands({ named: [{ by: OWNER, seq: 4 }], liftedOver, by: OWNER, selfKey: SELF }))
  t.ok(removalStands({ named: [{ by: OWNER, seq: 7 }], liftedOver, by: OWNER, selfKey: SELF }), 'a removal written after it does')
})

test('a removal does not stand against what our own records say of the one who made it', (t) => {
  const named = [{ by: OTHER, seq: 2 }]
  t.absent(removalStands({ named, liftedOver: [], by: null, selfKey: SELF }), 'nobody is named')
  t.absent(removalStands({ named, liftedOver: [], by: SELF, selfKey: SELF }), 'nobody removes themselves')
  t.absent(removalStands({
    named, liftedOver: [], by: OTHER, selfKey: SELF,
    owners: new Set([SELF, OTHER]), seniority: [SELF, OTHER],
  }), 'an owner we outrank cannot remove us')
  t.ok(removalStands({
    named, liftedOver: [], by: OTHER, selfKey: SELF,
    owners: new Set([SELF, OTHER]), seniority: [OTHER, SELF],
  }), 'a more senior owner can')
  t.ok(removalStands({
    named, liftedOver: [], by: OTHER, selfKey: SELF,
    owners: new Set([OTHER]), seniority: [SELF, OTHER],
  }), 'seniority protects owners only')
})

// REGRESSION (FIX-5: any member's notice took the space off the creator's device)
test('a creator who has not stepped down believes no removal, whoever is named', (t) => {
  const facts = { named: [], liftedOver: [], by: OTHER, selfKey: SELF, creatorKey: SELF }
  t.absent(removalStands(facts), 'a key our records do not know as an owner')
  t.absent(removalStands({ ...facts, by: OWNER, owners: new Set([SELF, OWNER]), seniority: [SELF, OWNER] }))
  t.absent(removalStands({ ...facts, steppedDown: new Map() }))
  t.ok(removalStands({ ...facts, steppedDown: new Map([[SELF, 7]]) }), 'having stepped down, they are a member like any other')
  t.ok(removalStands({ ...facts, creatorKey: OWNER }), 'and the rule is the creator\'s alone')
})

// REGRESSION (FIX-6: an owner who learned of a removal late never saw the request to come back)
test('a request that names a joining nobody vouched for asks to come back, whatever the clocks say', (t) => {
  const J1 = '1'.repeat(64)
  const J2 = '2'.repeat(64)
  const vouched = new Set([J1])
  t.ok(asksToComeBack({ joining: J2, ts: 100 }, vouched, 500), 'carried before this device applied the removal')
  t.absent(asksToComeBack({ joining: J1, ts: 900 }, vouched, 500), 'the receipt of the joining they were removed from')
})

test('with no joining to go by, a request counts when heard after the removal was applied here', (t) => {
  const J = '1'.repeat(64)
  t.ok(asksToComeBack({ joining: null, ts: 600 }, new Set([J]), 500))
  t.absent(asksToComeBack({ joining: null, ts: 400 }, new Set([J]), 500))
  t.absent(asksToComeBack({ joining: J, ts: 400 }, new Set([null]), 500), 'a vouch that names no joining stands for any')
  t.ok(asksToComeBack({ joining: J, ts: 600 }, null, 500), 'nobody\'s vouch is known')
  t.absent(asksToComeBack({ joining: J, ts: 600 }, null, null), 'a removal not applied here yet')
})

// REGRESSION (FIX-7: one fold that could not read the remover's record let the removed peer back in)
test('an applied removal stands through a fold that could not read the owner who made it', (t) => {
  const X = 'e'.repeat(64)
  const held = { by: OWNER, standing: [{ by: OWNER, seq: 4 }] }
  const before = { removals: new Map([[X, held]]), seniority: [OWNER] }
  const applied = new Map([[X, 1000]])
  const bare = { removed: new Set(), removals: new Map(), owners: new Set([SELF]) }

  const kept = keptThroughUnread({ roles: bare, unread: new Set([OWNER]), applied, before })
  t.ok(kept.removed.has(X))
  t.alike(kept.removals.get(X), held, 'and is still named as that owner\'s')
  t.is(kept.owners, bare.owners, 'nothing else of the fold is touched')

  t.is(keptThroughUnread({ roles: bare, unread: new Set(), applied, before }), bare, 'a fold that read everything is believed')
  t.is(keptThroughUnread({ roles: bare, unread: new Set([OTHER]), applied, before }), bare, 'so is one that read the owner who made it')
  t.ok(keptThroughUnread({ roles: bare, unread: new Set([OTHER]), applied, before: null }).removed.has(X), 'before any fold named who made it, any unread record keeps it')
})

test('REGRESSION (a removed member waited for records nobody sends them): only an unread owner holds our own removal back', (t) => {
  const roles = { seniority: [OWNER], standIns: false }
  t.ok(ownRemovalSettled({ roles, unread: new Set() }))
  t.ok(ownRemovalSettled({ roles, unread: new Set([OTHER]) }), 'a member let in since')
  t.absent(ownRemovalSettled({ roles, unread: new Set([OWNER]) }), 'an owner may have let us back in')
  t.absent(ownRemovalSettled({ roles: { ...roles, standIns: true }, unread: new Set([OTHER]) }), 'without an owner, any member may have')
})

test('REGRESSION (a removal was forgotten while the owner who made the remover one was unread): it stands', (t) => {
  const X = 'e'.repeat(64)
  const held = { by: OTHER, standing: [{ by: OTHER, seq: 4 }] }
  const facts = { roles: { removed: new Set(), removals: new Map() }, applied: new Map([[X, 1000]]), before: { removals: new Map([[X, held]]), seniority: [OWNER, OTHER] } }
  t.ok(keptThroughUnread({ ...facts, unread: new Set([OWNER]) }).removed.has(X))
  t.absent(keptThroughUnread({ ...facts, unread: new Set([SELF]) }).removed.has(X), 'a member\'s record says nothing of it')
})
