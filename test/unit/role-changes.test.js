import test from 'brittle'
import { roleChangesFor, sameRoles, seenRolesOf } from '../../src/shared/spaces/membership/role-changes.js'

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const C = 'c'.repeat(64)
const all = new Set([A, B, C])

const seen = ({ before = [A], stepped = {}, ...over } = {}) => roleChangesFor({
  before: before && { owners: before, stepped }, owners: new Set([A]), roleBy: new Map(), steppedDown: new Map(), members: all, selfKey: B, ...over,
})

test('the member made an owner is told who did it', (t) => {
  t.alike(seen({ owners: new Set([A, B]), roleBy: new Map([[B, A]]) }), [{ key: B, owner: true, by: A }])
})

test('the member whose owner role was taken is told who did it', (t) => {
  t.alike(seen({ before: [A, B], roleBy: new Map([[B, A]]) }), [{ key: B, owner: false, by: A }])
})

test('made an owner again after the role was taken: told again', (t) => {
  const taken = seen({ before: [A, B], roleBy: new Map([[B, A]]) })
  const back = seen({ before: [A], owners: new Set([A, B]), roleBy: new Map([[B, A]]) })
  t.is(taken.length, 1)
  t.alike(back, [{ key: B, owner: true, by: A }])
})

test('the other owners are told, a plain member is not', (t) => {
  const change = { owners: new Set([A, B, C]), roleBy: new Map([[C, A]]) }
  t.alike(seen({ before: [A, B], ...change }), [{ key: C, owner: true, by: A }], 'B owns the space')
  t.alike(seen({ before: [A], owners: new Set([A, C]), roleBy: new Map([[C, A]]) }), [], 'B is a member')
})

test('an owner who just lost the role still hears what else changed with it', (t) => {
  const out = seen({ before: [A, B], owners: new Set([A, C]), roleBy: new Map([[B, A], [C, A]]) })
  t.alike(out, [{ key: C, owner: true, by: A }, { key: B, owner: false, by: A }])
})

test('whoever made the change is not told their own act', (t) => {
  t.alike(seen({ selfKey: A, owners: new Set([A, B]), roleBy: new Map([[B, A]]) }), [])
  t.alike(seen({ selfKey: B, before: [A, B], roleBy: new Map([[B, A]]), steppedDown: new Map([[B, 7]]) }), [], 'our own step-down')
})

test('another owner stepping down is told to the owners as their own act', (t) => {
  // The grant that made B an owner still names A: the step-down is B's own, new statement.
  const out = seen({ selfKey: A, before: [A, B], roleBy: new Map([[B, A]]), steppedDown: new Map([[B, 7]]) })
  t.alike(out, [{ key: B, owner: false, by: B }])
})

test('a role taken from someone who once stepped down is the taker\'s act', (t) => {
  const out = seen({ selfKey: C, before: [A, B, C], stepped: { [B]: 7 }, owners: new Set([A, C]), roleBy: new Map([[B, A]]), steppedDown: new Map([[B, 7]]) })
  t.alike(out, [{ key: B, owner: false, by: A }], 'the step-down seen before is not new')
})

test('nothing is news on a device that never saw the owners', (t) => {
  t.alike(seen({ before: null, owners: new Set([A, B]), roleBy: new Map([[B, A]]) }), [])
})

test('a role nobody stated is no one\'s act', (t) => {
  t.alike(seen({ owners: new Set([A, B, C]), roleBy: new Map() }), [], 'a space without an owner')
})

test('an owner who left or was removed is not told as a role change', (t) => {
  t.alike(seen({ selfKey: A, before: [A, C], members: new Set([A, B]), roleBy: new Map([[C, A]]) }), [])
})

test('sameRoles compares owners and step-downs, whatever the order', (t) => {
  const now = seenRolesOf(new Set([B, A]), new Map([[B, 7]]))
  t.ok(sameRoles({ owners: [A, B], stepped: { [B]: 7 } }, now))
  t.absent(sameRoles({ owners: [A], stepped: { [B]: 7 } }, now))
  t.absent(sameRoles({ owners: [A, C], stepped: { [B]: 7 } }, now))
  t.absent(sameRoles({ owners: [A, B], stepped: { [B]: 3 } }, now), 'a new step-down')
  t.absent(sameRoles({ owners: [A, B], stepped: {} }, now))
  t.absent(sameRoles(null, now))
})
