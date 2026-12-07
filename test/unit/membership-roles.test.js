import test from 'brittle'
import { foldMembership } from '../../src/shared/spaces/membership/fold.js'

const C = 'c'.repeat(64)
const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const D = 'd'.repeat(64)
const E = 'e'.repeat(64)

const sorted = (set) => [...set].sort()
const cut = (length, fork = 0) => ({ length, fork })
const owner = (seq, extra = {}) => ({ role: 'owner', seq, ...extra })
const member = (seq, extra = {}) => ({ role: 'member', seq, ...extra })

// One peer's record from a terse spec. Approvals are `{ key: seq }` or `{ key: { seq, joining } }`.
function rec({ active = true, memberSeq = 1, joining, fork, approvals = {}, roles = {}, removals = {} } = {}) {
  const approvalSeqs = new Map()
  const approvalJoinings = new Map()
  for (const [k, v] of Object.entries(approvals)) {
    approvalSeqs.set(k, typeof v === 'number' ? v : v.seq)
    if (typeof v !== 'number' && v.joining) approvalJoinings.set(k, v.joining)
  }
  return {
    active, memberSeq, joining, fork,
    approvals: Object.keys(approvals), approvalSeqs, approvalJoinings,
    roles: new Map(Object.entries(roles)),
    removals: new Map(Object.entries(removals)),
  }
}

const fold = (spec) => foldMembership(new Map(Object.entries(spec)), C)

// The creator vouches for everyone named, so a test states only the roles it is about.
const space = (others, creator = {}) => ({
  [C]: rec({ ...creator, approvals: Object.fromEntries(Object.keys(others).map((k, i) => [k, 10 + i])) }),
  ...others,
})

test('the creator is the owner with no record saying so', (t) => {
  const r = fold(space({ [A]: rec() }))
  t.alike(sorted(r.owners), [C])
  t.alike(sorted(r.members), [A, C])
  t.alike(sorted(r.removed), [])
})

test('a creator who left is not listed as an owner', (t) => {
  const r = fold(space({ [A]: rec() }, { active: false, memberSeq: 99 }))
  t.absent(r.owners.has(C))
  t.alike(sorted(r.members), [A])
})

test('an owner grant makes an owner, and owners grant onward', (t) => {
  const r = fold(space(
    { [A]: rec({ roles: { [B]: owner(5) } }), [B]: rec() },
    { roles: { [A]: owner(20) } },
  ))
  t.alike(sorted(r.owners), [A, B, C])
})

test('a grant written by someone who is not an owner makes no owner', (t) => {
  const r = fold(space({ [A]: rec({ roles: { [B]: owner(5), [A]: owner(6) } }), [B]: rec() }))
  t.alike(sorted(r.owners), [C])
})

test('a removal by someone who is not an owner removes no one', (t) => {
  const r = fold(space({ [A]: rec({ removals: { [B]: { seq: 5, cut: cut(9) } } }), [B]: rec() }))
  t.alike(sorted(r.members), [A, B, C])
  t.alike(sorted(r.removed), [])
})

test('an owner removes a member, whoever else vouches for them', (t) => {
  const r = fold(space(
    { [A]: rec({ approvals: { [B]: 3 } }), [B]: rec() },
    { removals: { [B]: { seq: 30, cut: cut(9) } } },
  ))
  t.alike(sorted(r.members), [A, C])
  t.alike(sorted(r.removed), [B])
  t.alike(r.cuts.get(B), { all: cut(9) })
})

test('two owners remove the same person: removed once, at the senior owner’s cut', (t) => {
  const r = fold(space(
    { [A]: rec({ removals: { [B]: { seq: 5, cut: cut(40) } } }), [B]: rec() },
    { roles: { [A]: owner(20) }, removals: { [B]: { seq: 30, cut: cut(9) } } },
  ))
  t.alike(sorted(r.removed), [B])
  t.alike(r.cuts.get(B), { all: cut(9) })
})

test('owners at different distances remove each other: the one nearer the creator stays', (t) => {
  const r = fold(space(
    {
      [A]: rec({ roles: { [B]: owner(5) }, removals: { [B]: { seq: 6, cut: cut(9) } } }),
      [B]: rec({ removals: { [A]: { seq: 7, cut: cut(9) } } }),
    },
    { roles: { [A]: owner(20) } },
  ))
  t.alike(sorted(r.removed), [B])
  t.alike(sorted(r.owners), [A, C])
})

test('owners at the same distance remove each other: the lower key stays', (t) => {
  const r = fold(space(
    {
      [A]: rec({ removals: { [B]: { seq: 6, cut: cut(9) } } }),
      [B]: rec({ removals: { [A]: { seq: 7, cut: cut(9) } } }),
    },
    { roles: { [A]: owner(20), [B]: owner(21) } },
  ))
  t.alike(sorted(r.removed), [B])
  t.alike(sorted(r.members), [A, C])
})

test('nobody removes or demotes the creator', (t) => {
  const r = fold(space(
    { [A]: rec({ removals: { [C]: { seq: 6, cut: cut(0) } }, roles: { [C]: member(7, { cut: cut(0) }) } }) },
    { roles: { [A]: owner(20) } },
  ))
  t.alike(sorted(r.removed), [])
  t.alike(sorted(r.owners), [A, C])
})

test('a removed member’s vouch stands before the cut and counts for nothing past it', (t) => {
  const r = fold({
    [C]: rec({ approvals: { [A]: 10 }, removals: { [A]: { seq: 30, cut: cut(9) } } }),
    [A]: rec({ approvals: { [B]: 4, [D]: 9 } }),
    [B]: rec(),
    [D]: rec(),
  })
  t.alike(sorted(r.members), [B, C], 'B was vouched for before the cut, D at it')
  t.absent(r.approved.has(D), 'a vouch past the cut is not an approval at all')
})

test('a removed member’s log read at another fork counts for nothing', (t) => {
  const r = fold({
    [C]: rec({ approvals: { [A]: 10 }, removals: { [A]: { seq: 30, cut: cut(9, 0) } } }),
    [A]: rec({ fork: 1, approvals: { [B]: 4 } }),
    [B]: rec(),
  })
  t.alike(sorted(r.members), [C])
})

test('the removal stays when the remover leaves later', (t) => {
  const r = fold(space(
    { [A]: rec({ active: false, memberSeq: 50, removals: { [B]: { seq: 6, cut: cut(9) } } }), [B]: rec() },
    { roles: { [A]: owner(20) } },
  ))
  t.alike(sorted(r.removed), [B])
  t.alike(sorted(r.owners), [C])
})

test('a removal written after its author left removes no one', (t) => {
  const r = fold(space(
    { [A]: rec({ active: false, memberSeq: 5, removals: { [B]: { seq: 6, cut: cut(9) } } }), [B]: rec() },
    { roles: { [A]: owner(20) } },
  ))
  t.alike(sorted(r.removed), [])
})

test('a demoted owner’s removals stand before the demotion’s cut, not after', (t) => {
  const r = fold(space(
    {
      [A]: rec({ removals: { [B]: { seq: 6, cut: cut(9) }, [D]: { seq: 12, cut: cut(9) } } }),
      [B]: rec(),
      [D]: rec(),
    },
    { roles: { [A]: member(20, { cut: cut(10) }) } },
  ))
  t.alike(sorted(r.removed), [B])
  t.alike(sorted(r.owners), [C])
  t.alike(sorted(r.members), [A, C, D], 'a demoted owner is still a member')
  t.alike(r.cuts.get(A), { owner: cut(10) })
})

test('a removed owner’s grants stand before the cut', (t) => {
  const r = fold(space(
    { [A]: rec({ roles: { [B]: owner(4), [D]: owner(11) } }), [B]: rec(), [D]: rec() },
    { roles: { [A]: owner(20) }, removals: { [A]: { seq: 30, cut: cut(10) } } },
  ))
  t.alike(sorted(r.owners), [B, C])
})

test('a member’s fresh approval does not bring a removed member back', (t) => {
  const r = fold(space(
    { [A]: rec({ approvals: { [B]: 80 } }), [B]: rec({ memberSeq: 70, joining: 'second' }) },
    { removals: { [B]: { seq: 30, cut: cut(9) } } },
  ))
  t.alike(sorted(r.members), [A, C])
})

test('the more senior owner’s word on a role stands', (t) => {
  const granted = fold(space(
    { [A]: rec({ roles: { [B]: member(5) } }), [B]: rec() },
    { roles: { [A]: owner(20), [B]: owner(21) } },
  ))
  t.alike(sorted(granted.owners), [A, B, C], 'a junior owner cannot demote the creator’s owner')

  const refused = fold(space(
    { [A]: rec({ roles: { [B]: owner(5) } }), [B]: rec() },
    { roles: { [A]: owner(20), [B]: member(21) } },
  ))
  t.alike(sorted(refused.owners), [A, C], 'a junior owner cannot grant past the creator’s word')
})

test('an owner removes a junior owner but not a senior one', (t) => {
  const r = fold(space(
    {
      [A]: rec({ roles: { [B]: owner(5) }, removals: { [D]: { seq: 6, cut: cut(9) } } }),
      [B]: rec({ removals: { [A]: { seq: 7, cut: cut(9) } } }),
      [D]: rec(),
    },
    { roles: { [A]: owner(20), [D]: owner(21) } },
  ))
  t.alike(sorted(r.removed), [D], 'A and D are both the creator’s owners; A has the lower key')
  t.alike(sorted(r.owners), [A, B, C])
})

test('an owner who stepped down keeps what they did before, and nothing after', (t) => {
  const r = fold(space(
    {
      [A]: rec({ roles: { [A]: member(8) }, removals: { [B]: { seq: 6, cut: cut(9) }, [D]: { seq: 12, cut: cut(9) } } }),
      [B]: rec(),
      [D]: rec(),
    },
    { roles: { [A]: owner(20) } },
  ))
  t.alike(sorted(r.owners), [C])
  t.alike(sorted(r.removed), [B])
  t.alike(sorted(r.members), [A, C, D])
})

test('a member who stepped down can be removed by a junior owner', (t) => {
  const r = fold(space(
    { [A]: rec({ roles: { [A]: member(8) } }), [B]: rec({ removals: { [A]: { seq: 7, cut: cut(9) } } }) },
    { roles: { [A]: owner(20), [B]: owner(21) } },
  ))
  t.alike(sorted(r.removed), [A])
})

test('an approval admits only the joining it names', (t) => {
  const r = fold({
    [C]: rec({ approvals: { [A]: { seq: 10, joining: 'first' }, [B]: { seq: 11, joining: 'first' } } }),
    [A]: rec({ joining: 'first' }),
    [B]: rec({ joining: 'second' }),
  })
  t.alike(sorted(r.members), [A, C])
  t.ok(r.authorized.has(B), 'still walked, so a later approval heals it')
})

test('a record that names no joining stands for any', (t) => {
  const r = fold({
    [C]: rec({ approvals: { [A]: 10, [B]: { seq: 11, joining: 'first' } } }),
    [A]: rec({ joining: 'second' }),
    [B]: rec(),
  })
  t.alike(sorted(r.members), [A, B, C])
})

test('a peer in a joining nobody vouched for vouches only with what it wrote before', (t) => {
  const r = fold({
    [C]: rec({ approvals: { [A]: { seq: 10, joining: 'first' } } }),
    [A]: rec({ joining: 'second', memberSeq: 20, approvals: { [B]: 5, [D]: 25 } }),
    [B]: rec(),
    [D]: rec(),
  })
  t.alike(sorted(r.members), [B, C])
})

test('a second vouch for the right joining admits the peer and everything it vouched for', (t) => {
  const r = fold({
    [C]: rec({ approvals: { [A]: { seq: 10, joining: 'first' }, [E]: 11 } }),
    [E]: rec({ approvals: { [A]: { seq: 3, joining: 'second' } } }),
    [A]: rec({ joining: 'second', memberSeq: 20, approvals: { [D]: 25 } }),
    [D]: rec(),
  })
  t.alike(sorted(r.members), [A, C, D, E])
})

test('an owner grant is for one joining', (t) => {
  const spec = (joining) => space(
    { [A]: rec({ joining }) },
    { roles: { [A]: owner(20, { joining: 'first' }) } },
  )
  t.alike(sorted(fold(spec('first')).owners), [A, C])
  t.alike(sorted(fold(spec('second')).owners), [C])
})

test('a malformed statement is ignored', (t) => {
  const r = fold(space(
    { [A]: rec(), [B]: rec() },
    { roles: { [A]: { role: 'admin', seq: 20 } }, removals: { [B]: { seq: 21 }, [A]: { seq: 22, cut: { length: -1 } } } },
  ))
  t.alike(sorted(r.owners), [C])
  t.alike(sorted(r.removed), [])
})

test('every owner’s record is named for fetching, member or not', (t) => {
  const r = fold({ [C]: rec({ roles: { [A]: owner(20) } }) })
  t.ok(r.authors.has(A))
  t.absent(r.authorized.has(A))
})

test('the result does not depend on the order records arrive in', (t) => {
  const spec = space(
    {
      [A]: rec({ roles: { [B]: owner(5) }, removals: { [D]: { seq: 6, cut: cut(9) } }, approvals: { [E]: 3 } }),
      [B]: rec({ removals: { [A]: { seq: 7, cut: cut(9) } } }),
      [D]: rec({ approvals: { [E]: 12 } }),
      [E]: rec(),
    },
    { roles: { [A]: owner(20) } },
  )
  const shape = (r) => [sorted(r.members), sorted(r.owners), sorted(r.removed), sorted(r.cuts.keys())]
  const forward = foldMembership(new Map(Object.entries(spec)), C)
  const backward = foldMembership(new Map(Object.entries(spec).reverse()), C)
  t.alike(shape(backward), shape(forward))
  t.alike(shape(forward), [[A, B, C, E], [A, B, C], [D], [D]])
})

test('the fold names the joinings each peer is vouched for', (t) => {
  const r = fold({
    [C]: rec({ approvals: { [A]: { seq: 10, joining: 'j1' }, [B]: 11 } }),
    [A]: rec({ joining: 'j1', approvals: { [B]: { seq: 12, joining: 'j9' } } }),
    [B]: rec({ joining: 'j2' }),
  })
  t.alike([...r.vouchedJoinings.get(A)], ['j1'])
  t.alike([...r.vouchedJoinings.get(B)].map(String).sort(), ['j9', 'null'], 'a vouch that names none is listed as null')
  t.absent(r.vouchedJoinings.has(C), 'nobody vouches for the creator')
})

// A space without an owner (F-9): the creator left and named nobody who still stands.
const gone = { active: false, memberSeq: 99 }

test('when the creator left, every member is an owner', (t) => {
  const r = fold(space({ [A]: rec(), [B]: rec(), [D]: rec({ active: false }) }, gone))
  t.alike(sorted(r.owners), [A, B])
  t.alike(sorted(r.members), [A, B], 'the member set is what it was')
})

test('a creator whose record is not read leaves no stand-ins', (t) => {
  const r = fold({ [A]: rec(), [B]: rec() })
  t.alike(sorted(r.owners), [], 'unread is not departed')
})

test('a creator who stepped down with no other owner leaves every member an owner', (t) => {
  const r = fold(space({ [A]: rec() }, { roles: { [C]: member(50) } }))
  t.alike(sorted(r.owners), [A])
})

test('an owner the departed creator named keeps the space to themselves', (t) => {
  const r = fold(space({ [A]: rec(), [B]: rec() }, { ...gone, roles: { [A]: owner(20) } }))
  t.alike(sorted(r.owners), [A])
})

test('when the named owner left too, every member is an owner', (t) => {
  const r = fold(space({ [A]: rec({ active: false }), [B]: rec(), [D]: rec() }, { ...gone, roles: { [A]: owner(20) } }))
  t.alike(sorted(r.owners), [B, D])
})

test('a member the departed creator demoted is not a stand-in', (t) => {
  const r = fold(space({ [A]: rec(), [B]: rec() }, { ...gone, roles: { [A]: member(20) } }))
  t.alike(sorted(r.owners), [B])
})

test('a stand-in who stepped down is not an owner, and one who joins later is', (t) => {
  const r = fold(space(
    { [A]: rec({ roles: { [A]: member(5) } }), [B]: rec({ approvals: { [E]: 7 } }), [E]: rec() },
    gone,
  ))
  t.alike(sorted(r.owners), [B, E])
})

// B is one approval from the creator, E two (through B), whatever their keys.
const twoDeep = (b = {}, e = {}) => ({
  [C]: rec({ ...gone, approvals: { [B]: 10 } }),
  [B]: rec({ approvals: { [E]: 7 }, ...b }),
  [E]: rec(e),
})

test('a stand-in removes one further from the creator', (t) => {
  const r = fold(twoDeep({ removals: { [E]: { seq: 8, cut: cut(3) } } }))
  t.alike(sorted(r.removed), [E])
  t.alike(sorted(r.owners), [B])
  t.alike(sorted(r.members), [B])
})

test('a stand-in cannot remove or demote one nearer the creator', (t) => {
  const removal = fold(twoDeep({}, { removals: { [B]: { seq: 4, cut: cut(3) } } }))
  t.alike(sorted(removal.removed), [])
  t.alike(sorted(removal.owners), [B, E])

  const demotion = fold(twoDeep({}, { roles: { [B]: member(4) } }))
  t.alike(sorted(demotion.owners), [B, E])
})

test('an account a member let in cannot outrank that member\'s peers by its key', (t) => {
  const low = '0'.repeat(64)
  const r = fold({
    [C]: rec({ ...gone, approvals: { [A]: 10, [B]: 11 } }),
    [A]: rec(),
    [B]: rec({ approvals: { [low]: 7 } }),
    [low]: rec({ removals: { [A]: { seq: 2, cut: cut(1) }, [B]: { seq: 3, cut: cut(1) } } }),
  })
  t.alike(sorted(r.removed), [])
  t.alike(sorted(r.owners), [low, A, B])
})

test('stand-ins at the same distance: the lower key removes the higher, never the reverse', (t) => {
  const r = fold(space({
    [A]: rec({ removals: { [B]: { seq: 4, cut: cut(2) } } }),
    [B]: rec({ removals: { [A]: { seq: 4, cut: cut(2) } } }),
  }, gone))
  t.alike(sorted(r.removed), [B], 'two who remove each other leave one')
  t.alike(sorted(r.owners), [A])
})

test('a stand-in demotes one junior to it', (t) => {
  const r = fold(twoDeep({ roles: { [E]: member(8) } }))
  t.alike(sorted(r.owners), [B])
  t.alike(sorted(r.members), [B, E])
})

test('when the creator comes back, the creator is the only owner', (t) => {
  const r = fold(space({ [A]: rec(), [B]: rec() }, { active: true, memberSeq: 120 }))
  t.alike(sorted(r.owners), [C])
})

test('a space without an owner folds the same in any record order', (t) => {
  const spec = {
    ...twoDeep({ removals: { [D]: { seq: 9, cut: cut(1) } }, approvals: { [E]: 7, [D]: 6, [A]: 5 } }),
    [A]: rec({ removals: { [E]: { seq: 3, cut: cut(2) } } }),
    [D]: rec(),
  }
  const forward = fold(spec)
  const backward = foldMembership(new Map(Object.entries(spec).reverse()), C)
  for (const field of ['members', 'owners', 'removed']) t.alike(sorted(backward[field]), sorted(forward[field]), field)
  t.alike(sorted(forward.owners), [A, B])
  t.alike(sorted(forward.removed), [D, E])
})
