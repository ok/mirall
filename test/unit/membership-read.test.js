import test from 'brittle'
import { hasRoster, rosterOf, rosterEntryOf, inRoster, verifiedMembersOf, isVerifiedMemberOf, isUnverifiedMemberOf } from '../../src/shared/spaces/membership/read.js'

const a = { publicKey: 'a', displayName: 'Ada' }
const seed = { publicKey: 'b', displayName: 'Bo', unverified: true }
const space = { spaceId: 's', members: [a, seed] }

test('the roster is every held entry, the members only the verified ones', (t) => {
  t.alike(rosterOf(space), [a, seed])
  t.alike(verifiedMembersOf(space), [a])
  t.is(rosterEntryOf(space, 'b'), seed)
  t.is(rosterEntryOf(space, 'z'), null)
  t.ok(inRoster(space, 'b'))
  t.absent(inRoster(space, 'z'))
})

test('an unverified seed is in the roster and carries no authority', (t) => {
  t.ok(isVerifiedMemberOf(space, 'a'))
  t.absent(isVerifiedMemberOf(space, 'b'))
  t.ok(isUnverifiedMemberOf(space, 'b'))
  t.absent(isUnverifiedMemberOf(space, 'a'))
})

test('a record without a roster holds nobody and says so', (t) => {
  for (const none of [null, undefined, {}, { members: null }]) {
    t.absent(hasRoster(none))
    t.alike(rosterOf(none), [])
    t.alike(verifiedMembersOf(none), [])
    t.absent(inRoster(none, 'a'))
    t.absent(isVerifiedMemberOf(none, 'a'))
  }
  t.ok(hasRoster({ members: [] }), 'an empty roster is still a roster')
})
