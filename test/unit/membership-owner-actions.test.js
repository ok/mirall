import test from 'brittle'
import { foldMembership } from '../../src/shared/spaces/membership/fold.js'
import { leaveBlock, removalBlock, roleChangeBlock } from '../../src/shared/spaces/membership/owner-actions.js'

const C = 'c'.repeat(64)
const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const D = 'd'.repeat(64)

const owner = (seq) => ({ role: 'owner', seq })
function rec({ active = true, memberSeq = 1, approvals = {}, roles = {}, removals = {} } = {}) {
  return {
    active, memberSeq,
    approvals: Object.keys(approvals), approvalSeqs: new Map(Object.entries(approvals)),
    roles: new Map(Object.entries(roles)), removals: new Map(Object.entries(removals)),
  }
}

// The verdicts are read off the same fold the commands' statements are judged by afterwards.
function standing(spec) {
  const r = foldMembership(new Map(Object.entries(spec)), C)
  return { owners: r.owners, members: r.members, seniority: [...r.authors], roleBy: r.roleBy, steppedDown: r.steppedDown, creatorKey: C }
}

// After the statement the verdict allowed is written, the fold agrees with it.
const afterRemoval = (spec, actor, target) => {
  const next = { ...spec, [actor]: { ...spec[actor], removals: new Map([...spec[actor].removals, [target, { seq: 900, cut: { length: 1, fork: null } }]]) } }
  return foldMembership(new Map(Object.entries(next)), C).removed.has(target)
}

const three = (creator = {}) => ({
  [C]: rec({ approvals: { [A]: 10, [B]: 11, [D]: 12 }, ...creator }),
  [A]: rec(), [B]: rec(), [D]: rec(),
})

test('a member who is not an owner may do nothing', (t) => {
  const s = standing(three())
  t.alike(removalBlock(s, A, B), { block: 'not-owner' })
  t.alike(roleChangeBlock(s, A, B), { block: 'not-owner' })
  t.is(leaveBlock(s, A), null, 'but may always leave')
})

test('the only owner cannot step down, or leave a space with other members', (t) => {
  const s = standing(three())
  t.alike(roleChangeBlock(s, C, C), { block: 'last-owner' })
  t.alike(leaveBlock(s, C), { block: 'last-owner' })
  t.is(removalBlock(s, C, A), null)
  t.is(roleChangeBlock(s, C, A), null)
  t.alike(removalBlock(s, C, C), { block: 'self' })
})

test('an owner alone in the space may leave it', (t) => {
  const s = standing({ [C]: rec() })
  t.is(leaveBlock(s, C), null)
})

test('with a second owner, either may step down or leave', (t) => {
  const s = standing(three({ roles: { [A]: owner(20) } }))
  t.is(roleChangeBlock(s, C, C), null)
  t.is(leaveBlock(s, C), null)
  t.is(leaveBlock(s, A), null)
})

test('nobody removes or demotes the creator', (t) => {
  const s = standing(three({ roles: { [A]: owner(20) } }))
  t.alike(removalBlock(s, A, C), { block: 'senior', by: C })
  t.alike(roleChangeBlock(s, A, C), { block: 'senior', by: C })
})

test('an owner removes a junior owner, and not a senior one: the fold agrees', (t) => {
  const spec = three({ roles: { [A]: owner(20), [B]: owner(21) } })
  const s = standing(spec)
  t.is(removalBlock(s, A, B), null, 'A is heard before B')
  t.ok(afterRemoval(spec, A, B))
  t.alike(removalBlock(s, B, A), { block: 'senior', by: A })
  t.absent(afterRemoval(spec, B, A), 'and the statement would indeed count for nothing')
})

test('a role a more senior owner decided is not changed by a junior one', (t) => {
  const s = standing(three({ roles: { [A]: owner(20), [B]: owner(21) } }))
  t.alike(roleChangeBlock(s, A, B), { block: 'senior', by: C }, 'the creator named B')
  t.is(roleChangeBlock(s, A, D), null, 'nobody has spoken about D')
  t.is(roleChangeBlock(s, C, B), null, 'the creator changes what it said itself')
})

test('an owner may change a role a junior owner decided', (t) => {
  const s = standing({
    ...three({ roles: { [A]: owner(20), [B]: owner(21) } }),
    [B]: rec({ roles: { [D]: owner(5) } }),
  })
  t.is(roleChangeBlock(s, A, D), null, 'A is heard before B, so A\'s word would stand')
})

test('among stand-in owners, the one nearer the creator acts on the one further away', (t) => {
  const s = standing({
    [C]: rec({ active: false, memberSeq: 99, approvals: { [A]: 10 } }),
    [A]: rec({ approvals: { [B]: 3 } }),
    [B]: rec(),
  })
  t.ok(s.owners.has(A) && s.owners.has(B), 'both stand in')
  t.is(removalBlock(s, A, B), null)
  t.is(roleChangeBlock(s, A, B), null)
  t.alike(removalBlock(s, B, A), { block: 'senior', by: A })
  t.alike(roleChangeBlock(s, B, A), { block: 'senior', by: A })
})

// A creator who stepped down is a member like any other (F-63), and anyone who stepped down can be
// made an owner again by any owner (F-64).
test('an owner may remove a creator who stepped down, or make them an owner again', (t) => {
  const spec = {
    [C]: rec({ approvals: { [A]: 10 }, roles: { [A]: owner(20), [C]: { role: 'member', seq: 50 } } }),
    [A]: rec(),
  }
  const s = standing(spec)
  t.is(removalBlock(s, A, C), null)
  t.is(roleChangeBlock(s, A, C), null)
  t.ok(afterRemoval(spec, A, C), 'and the fold agrees once the removal is written')
})

test('the creator stays out of reach while they have not stepped down', (t) => {
  const s = standing({ [C]: rec({ approvals: { [A]: 10 }, roles: { [A]: owner(20) } }), [A]: rec() })
  t.alike(removalBlock(s, A, C), { block: 'senior', by: C })
  t.alike(roleChangeBlock(s, A, C), { block: 'senior', by: C })
})

test('a junior owner may make an owner who stepped down an owner again', (t) => {
  const s = standing({
    [C]: rec({ approvals: { [A]: 10, [B]: 11 }, roles: { [A]: owner(20), [B]: owner(21) } }),
    [A]: rec({ roles: { [A]: { role: 'member', seq: 8 } } }),
    [B]: rec(),
  })
  t.is(roleChangeBlock(s, B, A), null, 'the creator\'s old grant no longer stands in the way')
})

test('a creator made an owner again answers to that owner, like any owner', (t) => {
  const s = standing({
    [C]: rec({ approvals: { [A]: 10 }, roles: { [A]: owner(20), [C]: { role: 'member', seq: 50 } } }),
    [A]: rec({ roles: { [C]: { role: 'owner', seq: 6, over: 50, resume: { length: 60, fork: null } } } }),
  })
  t.ok(s.owners.has(C))
  t.is(removalBlock(s, A, C), null)
  t.is(roleChangeBlock(s, A, C), null)
  t.alike(removalBlock(s, C, A), { block: 'senior', by: A })
})

// REGRESSION (FIX-4: an owner made an owner again could demote the owner who let them back)
test('an owner made an owner again cannot demote an owner who ranks before them', (t) => {
  const again = (seq, over, resume) => ({ role: 'owner', seq, over, resume: { length: resume, fork: null } })
  const s = standing({
    [C]: rec({ approvals: { [A]: 10 }, roles: { [A]: owner(20), [C]: { role: 'member', seq: 50 } } }),
    [A]: rec({ roles: { [C]: again(6, 50, 60) } }),
  })
  t.alike(roleChangeBlock(s, C, A), { block: 'senior', by: A }, 'although the grant that made them an owner was the creator\'s own')
  const chain = standing({
    [C]: rec({ approvals: { [A]: 10, [B]: 11 }, roles: { [A]: owner(20) } }),
    [A]: rec({ roles: { [B]: owner(5), [A]: { role: 'member', seq: 8 } } }),
    [B]: rec({ roles: { [A]: again(6, 8, 9) } }),
  })
  t.alike(roleChangeBlock(chain, A, B), { block: 'senior', by: B })
  t.is(roleChangeBlock(chain, C, B), null, 'the creator still may')
})
