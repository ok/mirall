import test from 'brittle'
import { MAX_NAMED_REMOVALS, allLifted, namedRemovals, removalStands } from '../../src/shared/spaces/membership/removal-notice.js'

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
    owners: new Set([OWNER]), removed: new Set(), seniority: [OWNER],
  }), 'a remover our records do not know as an owner: we may have been offline when they became one')
})

test('a removal the readmission that let us back in lifted does not stand again', (t) => {
  const liftedOver = [{ by: OWNER, seq: 4 }]
  t.absent(removalStands({ named: [{ by: OWNER, seq: 4 }], liftedOver, by: OWNER, selfKey: SELF }))
  t.ok(removalStands({ named: [{ by: OWNER, seq: 7 }], liftedOver, by: OWNER, selfKey: SELF }), 'a removal written after it does')
})

test('our own records outweigh the word of a member that is behind', (t) => {
  const named = [{ by: OTHER, seq: 2 }]
  t.absent(removalStands({ named, liftedOver: [], by: null, selfKey: SELF }), 'nobody is named')
  t.absent(removalStands({ named, liftedOver: [], by: SELF, selfKey: SELF }), 'nobody removes themselves')
  t.absent(removalStands({ named, liftedOver: [], by: OTHER, selfKey: SELF, removed: new Set([OTHER]) }), 'the remover is removed')
  t.absent(removalStands({
    named, liftedOver: [], by: OTHER, selfKey: SELF,
    owners: new Set([SELF, OTHER]), removed: new Set(), seniority: [SELF, OTHER],
  }), 'an owner we outrank cannot remove us')
  t.ok(removalStands({
    named, liftedOver: [], by: OTHER, selfKey: SELF,
    owners: new Set([SELF, OTHER]), removed: new Set(), seniority: [OTHER, SELF],
  }), 'a more senior owner can')
  t.ok(removalStands({
    named, liftedOver: [], by: OTHER, selfKey: SELF,
    owners: new Set([OTHER]), removed: new Set(), seniority: [SELF, OTHER],
  }), 'seniority protects owners only')
})
