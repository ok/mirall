import test from 'brittle'
import { foldMembership } from '../../src/shared/spaces/membership/fold.js'
import { MAX_ROLE_GAPS, gapsToCarry } from '../../src/shared/spaces/membership/roles.js'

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
function rec({ active = true, memberSeq = 1, joining, fork, approvals = {}, roles = {}, removals = {}, readmissions = {} } = {}) {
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
    readmissions: new Map(Object.entries(readmissions)),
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

test('REGRESSION (FIX-OWNER-REJOIN): an owner who left and came back as a member decides nothing after it', (t) => {
  const back = (joining) => fold(space(
    {
      [A]: rec({
        joining, memberSeq: 20,
        roles: { [E]: owner(30) },
        removals: { [B]: { seq: 5, cut: cut(9) }, [D]: { seq: 25, cut: cut(9) } },
      }),
      [B]: rec(), [D]: rec(), [E]: rec(),
    },
    { roles: { [A]: owner(20, { joining: 'first' }) } },
  ))
  const member = back('second')
  t.alike(sorted(member.owners), [C], 'neither they nor whoever they named since is an owner')
  t.alike(sorted(member.removed), [B], 'what they decided before they left stands, what they wrote since does not')
  t.alike(sorted(member.members), [A, C, D, E])

  const still = back('first')
  t.alike(sorted(still.owners), [A, C, E], 'in the joining the grant names, all of it counts')
  t.alike(sorted(still.removed), [B, D])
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

const removal = (seq, length) => ({ seq, cut: cut(length) })
const readmit = (seq, lifts, resume) => ({ seq, lifts: lifts.map(([by, at]) => ({ by, seq: at })), resume: cut(resume) })

test('a removed member is not approved, whoever vouches for them', (t) => {
  const r = fold(space({ [A]: rec(), [B]: rec({ approvals: { [A]: 50 } }) }, { removals: { [A]: removal(30, 5) } }))
  t.absent(r.approved.has(A), 'no vouch lets a removed member back in')
  t.absent(r.vouchedJoinings.has(A))
  t.absent(r.members.has(A))
  t.alike(r.removals.get(A), { by: C, standing: [{ by: C, seq: 30, cut: cut(5) }] }, 'the removal to lift is named, with its cut')
})

test('what a removed member vouched for before the cut is still reached', (t) => {
  const r = fold(space({ [A]: rec({ approvals: { [B]: 3 } }), [B]: rec() }, { removals: { [A]: removal(30, 5) } }))
  t.ok(r.members.has(B))
  t.ok(r.authorized.has(A), 'so the removed member\'s record is still fetched')
})

test('a readmission that names the removal brings the member back', (t) => {
  const r = fold(space({ [A]: rec({ memberSeq: 40 }) }, { removals: { [A]: removal(30, 5) }, readmissions: { [A]: readmit(31, [[C, 30]], 41) } }))
  t.alike(sorted(r.removed), [])
  t.ok(r.members.has(A))
  t.ok(r.approved.has(A))
})

test('the fold names the removals a readmission lifted, for the member who came back', (t) => {
  const r = fold(space({ [A]: rec({ memberSeq: 40 }) }, { removals: { [A]: removal(30, 5) }, readmissions: { [A]: readmit(31, [[C, 30]], 41) } }))
  t.alike(r.lifted.get(A), [{ by: C, seq: 30 }])
  t.absent(r.lifted.has(B), 'and nobody else')
})

test('a readmission that names another removal lifts nothing', (t) => {
  const r = fold(space({ [A]: rec() }, { removals: { [A]: removal(30, 5) }, readmissions: { [A]: readmit(31, [[C, 29]], 41) } }))
  t.alike(sorted(r.removed), [A])
})

test('a removal written after the readmission removes again', (t) => {
  const r = fold(space({ [A]: rec() }, { removals: { [A]: removal(50, 60) }, readmissions: { [A]: readmit(31, [[C, 30]], 41) } }))
  t.alike(sorted(r.removed), [A], 'the readmission named the earlier removal, not this one')
})

test('a readmission by someone who is not an owner lifts nothing', (t) => {
  const r = fold(space(
    { [A]: rec(), [B]: rec({ readmissions: { [A]: readmit(8, [[C, 30]], 41) } }) },
    { removals: { [A]: removal(30, 5) } },
  ))
  t.alike(sorted(r.removed), [A])
})

test('a junior owner lifts a senior owner\'s removal, heard after it', (t) => {
  const r = fold(space(
    { [A]: rec(), [B]: rec({ readmissions: { [A]: readmit(8, [[C, 30]], 41) } }) },
    { roles: { [B]: owner(20) }, removals: { [A]: removal(30, 5) } },
  ))
  t.alike(sorted(r.removed), [])
  t.ok(r.members.has(A))
})

test('a senior owner lifts a junior owner\'s removal, heard before it', (t) => {
  const r = fold(space(
    { [A]: rec(), [B]: rec({ removals: { [A]: removal(8, 5) } }) },
    { roles: { [B]: owner(20) }, readmissions: { [A]: readmit(31, [[B, 8]], 41) } },
  ))
  t.alike(sorted(r.removed), [])
})

test('two owners removed the member: both removals have to be lifted', (t) => {
  const others = { [A]: rec(), [B]: rec({ removals: { [A]: removal(8, 6) } }) }
  const both = { roles: { [B]: owner(20) }, removals: { [A]: removal(30, 5) } }
  const one = fold(space(others, { ...both, readmissions: { [A]: readmit(31, [[C, 30]], 41) } }))
  t.alike(sorted(one.removed), [A], 'the other owner\'s removal still stands')
  t.alike(one.removals.get(A), { by: B, standing: [{ by: B, seq: 8, cut: cut(6) }] })
  t.alike(one.cuts.get(A), { all: cut(6) }, 'and gives the cut')
  const all = fold(space(others, { ...both, readmissions: { [A]: readmit(31, [[C, 30], [B, 8]], 41) } }))
  t.alike(sorted(all.removed), [])
})

test('what a member vouched for while removed never counts, before or after coming back', (t) => {
  const spec = (creator) => space(
    { [A]: rec({ approvals: { [D]: 3, [E]: 7, [B]: 45 } }) },
    creator,
  )
  const peers = { [B]: rec(), [D]: rec(), [E]: rec() }
  const back = fold({ ...spec({ removals: { [A]: removal(30, 5) }, readmissions: { [A]: readmit(31, [[C, 30]], 41) } }), ...peers })
  t.alike(sorted(back.members), [A, B, C, D].sort(), 'before the cut and after the resume count, in between does not')
})

test('an owner statement written while removed never counts', (t) => {
  const r = fold({
    ...space(
      { [A]: rec({ removals: { [B]: removal(7, 1), [D]: removal(45, 1) } }) },
      { roles: { [A]: owner(20) }, removals: { [A]: removal(30, 5) }, readmissions: { [A]: readmit(31, [[C, 30]], 41) } },
    ),
    [B]: rec(), [D]: rec(),
    [C]: rec({ approvals: { [A]: 10, [B]: 11, [D]: 12 }, roles: { [A]: owner(20) }, removals: { [A]: removal(30, 5) }, readmissions: { [A]: readmit(31, [[C, 30]], 41) } }),
  })
  t.absent(r.removed.has(B), 'written between the cut and the resume')
  t.ok(r.removed.has(D), 'written after the resume, as an owner again')
})

test('a readmission measured on another fork brings the member back with no word', (t) => {
  const r = fold({
    ...space({ [A]: rec({ fork: 2, approvals: { [B]: 3 } }) }, { removals: { [A]: removal(30, 5) }, readmissions: { [A]: readmit(31, [[C, 30]], 41) } }),
    [B]: rec(),
  })
  t.ok(r.members.has(A))
  t.absent(r.members.has(B), 'the log was rewritten since')
})

test('a malformed readmission is ignored', (t) => {
  for (const bad of [{ seq: 31, lifts: [{ by: C, seq: 30 }] }, { seq: 31, resume: cut(41) }, { seq: 31, lifts: [{ by: 'x', seq: 30 }], resume: cut(41) }, null]) {
    const r = fold(space({ [A]: rec() }, { removals: { [A]: removal(30, 5) }, readmissions: { [A]: bad } }))
    t.alike(sorted(r.removed), [A])
  }
})

test('removal and readmission fold the same in any record order', (t) => {
  const spec = space(
    { [A]: rec({ approvals: { [D]: 3 } }), [B]: rec({ removals: { [A]: removal(8, 6) }, readmissions: { [E]: readmit(9, [[C, 32]], 12) } }), [D]: rec(), [E]: rec() },
    { roles: { [B]: owner(20) }, removals: { [A]: removal(30, 5), [E]: removal(32, 2) }, readmissions: { [A]: readmit(31, [[C, 30]], 41) } },
  )
  const entries = Object.entries(spec)
  const shape = (r) => JSON.stringify([sorted(r.members), sorted(r.owners), sorted(r.removed), sorted(r.approved), [...r.removals].sort()])
  const first = shape(foldMembership(new Map(entries), C))
  for (let i = 1; i < entries.length; i++) {
    const rotated = [...entries.slice(i), ...entries.slice(0, i)]
    t.is(shape(foldMembership(new Map(rotated), C)), first)
    t.is(shape(foldMembership(new Map(rotated.reverse()), C)), first)
  }
})

test('fifty members and five owners: removals and readmissions settle', (t) => {
  const key = (i) => i.toString(16).padStart(2, '0').repeat(32)
  const others = {}
  for (let i = 1; i <= 49; i++) others[key(i)] = rec()
  const roles = Object.fromEntries([1, 2, 3, 4].map((i) => [key(i), owner(100 + i)]))
  others[key(1)] = rec({ removals: { [key(40)]: removal(5, 1), [key(41)]: removal(6, 1) } })
  others[key(2)] = rec({ readmissions: { [key(41)]: readmit(5, [[key(1), 6]], 9) } })
  const r = fold(space(others, { roles, removals: { [key(42)]: removal(200, 1) } }))
  t.is(r.owners.size, 5)
  t.alike(sorted(r.removed), [key(40), key(42)])
  t.is(r.members.size, 48)
})

// Stepping down, and being made an owner again (F-63, F-64).
const lift = (seq, over, resume) => owner(seq, { over, resume: cut(resume) })
const backAgain = (granter, extra = {}) => space(
  {
    [A]: rec({ roles: { [A]: member(8) }, ...extra }),
    [B]: rec(granter),
  },
  { roles: { [A]: owner(20), [B]: owner(21) } },
)

test('a grant from before the stepping down does not make them an owner again', (t) => {
  const r = fold(backAgain({ roles: { [A]: owner(30) } }))
  t.alike(sorted(r.owners), [B, C], 'a grant that names no stepping down lifts none')
  t.is(r.steppedDown.get(A), 8, 'the fold says which statement a grant has to name')
})

test('a grant that names the stepping down makes them an owner again, whoever wrote it', (t) => {
  const r = fold(backAgain({ roles: { [A]: lift(30, 8, 9) } }))
  t.alike(sorted(r.owners), [A, B, C], 'a junior owner lifts it although the creator\'s old grant stands')
  const bySenior = fold(space({ [A]: rec({ roles: { [A]: member(8) } }) }, { roles: { [A]: lift(40, 8, 9) } }))
  t.alike(sorted(bySenior.owners), [A, C])
})

test('a grant that names another stepping down, or another fork, lifts nothing', (t) => {
  t.alike(sorted(fold(backAgain({ roles: { [A]: lift(30, 7, 9) } })).owners), [B, C], 'the wrong position')
  const forked = backAgain({ roles: { [A]: owner(30, { over: 8, resume: cut(9, 1) }) } })
  forked[A].fork = 0
  t.alike(sorted(fold(forked).owners), [B, C], 'a log rewritten since the grant')
})

test('stepping down again after being made an owner again holds', (t) => {
  const spec = backAgain({ roles: { [A]: lift(30, 8, 9) } })
  spec[A].roles.set(A, member(15))
  const r = fold(spec)
  t.alike(sorted(r.owners), [B, C], 'the old grant does not name the new statement')
  t.is(r.steppedDown.get(A), 15)
})

test('what they wrote between stepping down and coming back never counts', (t) => {
  const r = fold(backAgain(
    { roles: { [A]: lift(30, 8, 12) } },
    { removals: { [D]: { seq: 6, cut: cut(1) }, [E]: { seq: 10, cut: cut(1) }, [B]: { seq: 14, cut: cut(1) } } },
  ))
  t.ok(r.removed.has(D), 'written as an owner, before stepping down')
  t.absent(r.removed.has(E), 'written while a member')
  t.absent(r.removed.has(B), 'written as an owner again, but about the owner who is senior by that grant')
})

test('a creator who stepped down is removed like any member', (t) => {
  const r = fold(space(
    { [A]: rec({ removals: { [C]: { seq: 6, cut: cut(60) } } }) },
    { roles: { [A]: owner(20), [C]: member(50) } },
  ))
  t.alike(sorted(r.removed), [C])
  t.alike(sorted(r.owners), [A])
})

test('a creator who stepped down is made an owner again, and ranks by that grant', (t) => {
  const again = (creatorRemovals = {}, aRemovals = {}) => fold(space(
    { [A]: rec({ roles: { [C]: lift(6, 50, 60) }, removals: aRemovals }) },
    { roles: { [A]: owner(20), [C]: member(50) }, removals: creatorRemovals },
  ))
  const r = again()
  t.alike(sorted(r.owners), [A, C])
  t.alike([...r.authors], [A, C], 'the owner who made them an owner again is the senior one now')
  t.absent(again({ [A]: { seq: 70, cut: cut(1) } }).removed.has(A), 'the creator no longer removes the owner they answer to')
  t.ok(again({}, { [C]: { seq: 9, cut: cut(80) } }).removed.has(C), 'and that owner can remove the creator')
})

test('what the creator did before stepping down stands after they come back', (t) => {
  const r = fold(space(
    { [A]: rec({ roles: { [C]: lift(6, 50, 60) } }), [B]: rec() },
    { roles: { [A]: owner(20), [C]: member(50) }, removals: { [B]: { seq: 30, cut: cut(1) } } },
  ))
  t.alike(sorted(r.removed), [B])
  t.is(r.removals.get(B).standing.length, 1, 'read once, although the creator is heard twice')
})

test('stepping down and coming back fold the same in any record order', (t) => {
  const spec = backAgain({ roles: { [A]: lift(30, 8, 12) } }, { removals: { [D]: { seq: 6, cut: cut(1) } } })
  const want = fold(spec)
  const keys = Object.keys(spec)
  for (let i = 0; i < keys.length; i++) {
    const order = [...keys.slice(i), ...keys.slice(0, i)].reverse()
    const got = foldMembership(new Map(order.map((k) => [k, spec[k]])), C)
    t.alike(sorted(got.owners), sorted(want.owners))
    t.alike(sorted(got.removed), sorted(want.removed))
    t.alike([...got.authors], [...want.authors])
  }
})

// REGRESSION (FIX-1: a stand-in's grant to someone who stepped down was never read)
test('a stand-in makes a senior stand-in who stepped down an owner again', (t) => {
  const r = fold(twoDeep({ roles: { [B]: member(8) } }, { roles: { [B]: lift(4, 8, 9) } }))
  t.alike(sorted(r.owners), [B, E])
  const stale = fold(twoDeep({ roles: { [B]: member(8) } }, { roles: { [B]: owner(4) } }))
  t.alike(sorted(stale.owners), [E], 'a grant that names no stepping down still lifts none')
})

test('a stand-in makes a creator who stepped down an owner again', (t) => {
  const r = fold(space({ [A]: rec({ roles: { [C]: lift(4, 50, 60) } }) }, { roles: { [C]: member(50) } }))
  t.alike(sorted(r.owners), [A, C])
  t.is(r.roleBy.get(C), A)
})

// REGRESSION (FIX-2: removing a member again forgot the stretch they were out the first time)
const liftOf = (by, seq, length, resume) => ({ by, seq, cut: cut(length), ...(resume ? { resume: cut(resume) } : {}) })

test('a second removal does not bring back what the member wrote while out the first time', (t) => {
  const records = (removals) => ({
    [C]: rec({ approvals: { [A]: 10 }, removals, readmissions: { [A]: { seq: 31, lifts: [liftOf(C, 30, 20)], resume: cut(25) } } }),
    [A]: rec({ approvals: { [B]: 22 } }),
    [B]: rec(),
  })
  t.alike(sorted(fold(records({})).members), [A, C], 'back in, and the vouch from while they were out does not count')
  const again = fold(records({ [A]: removal(50, 40) }))
  t.alike(sorted(again.removed), [A])
  t.alike(sorted(again.members), [C], 'the second removal admits nobody')
})

// REGRESSION (FIX-3: letting a member back in a second time forgot the first removal it lifted)
test('a readmission carries the removals lifted before, each with its own stretch', (t) => {
  const r = fold({
    [C]: rec({
      approvals: { [A]: 10, [B]: 11 }, roles: { [B]: owner(12) },
      removals: { [A]: removal(40, 38) },
      readmissions: { [A]: { seq: 46, lifts: [liftOf(B, 10, 5, 25), liftOf(C, 40, 38)], resume: cut(45) } },
    }),
    [B]: rec({ removals: { [A]: removal(10, 5) } }),
    [A]: rec({ approvals: { [D]: 30, [E]: 41 } }),
    [D]: rec(), [E]: rec(),
  })
  t.alike(sorted(r.removed), [], 'both removals are lifted')
  t.ok(r.members.has(D), 'a vouch between the first return and the second removal counts')
  t.absent(r.members.has(E), 'a vouch from while they were out the second time does not')
})

test('the joinings a removed member was vouched for are kept apart from the approved ones', (t) => {
  const J = '1'.repeat(64)
  const r = fold({
    [C]: rec({ approvals: { [A]: { seq: 10, joining: J } }, removals: { [A]: removal(30, 5) } }),
    [A]: rec({ joining: J }),
  })
  t.alike([...r.outJoinings.get(A)], [J])
  t.absent(r.vouchedJoinings.has(A))
  t.absent(r.approved.has(A))
})

// REGRESSION (FIX-794: demoting an owner who once stepped down dropped what they did as an owner since)
// What an owner did while holding the role stands after the role is taken away, in every stretch
// they held it: the one before a stepping down, and each one after a grant that resumed it. The
// word that stands about them carries the stretches in between.
const W = D
const out = (from, to) => ({ cut: cut(from), resume: cut(to) })
const demoted = (seq, length, gaps) => member(seq, { cut: cut(length), ...(gaps ? { gaps } : {}) })

// A stepped down at 8 and was made an owner again from 9. The creator removed W at 22, and A let W
// back in at 10. `word` is what the creator says of A's role now.
const readmittedByReturnedOwner = (word, own = { [A]: member(8) }) => ({
  [C]: rec({ approvals: { [A]: 10, [W]: 11 }, roles: { [A]: word }, removals: { [W]: removal(22, 5) } }),
  [A]: rec({ roles: own, readmissions: { [W]: { seq: 10, lifts: [liftOf(C, 22, 5)], resume: cut(6) } } }),
  [W]: rec(),
})

test('a readmission by an owner who came back after stepping down outlives their demotion', (t) => {
  const before = fold(readmittedByReturnedOwner(lift(21, 8, 9)))
  t.alike(sorted(before.members), [A, C, W], 'back in while the owner who let them in holds the role')
  const never = fold(readmittedByReturnedOwner(demoted(23, 12), {}))
  t.alike(sorted(never.members), [A, C, W], 'and after the demotion of an owner who never stepped down')

  const after = fold(readmittedByReturnedOwner(demoted(23, 12, [out(8, 9)])))
  t.alike(sorted(after.owners), [C], 'a demotion makes no owner, whatever it carries')
  t.alike(sorted(after.removed), [], 'the removal stays lifted')
  t.alike(sorted(after.members), [A, C, W], 'the demotion removes nobody')
})

test('a member let back in by an owner in their third stretch stays in when that owner is demoted', (t) => {
  // The creator: grants A (replaced), names A's stepping down at 22 (replaced), demotes A at 23
  // (replaced), removes W at 24 and lets them back at 25, makes A an owner again at 26, lets W back
  // at 27 after A's removal, removes W at 28. A: steps down at 8, an owner again from 9 to 10 and
  // from 11, removes W at 12, lets W back at 14.
  const history = (word) => ({
    [C]: rec({
      approvals: { [A]: 10, [W]: 11 }, roles: { [A]: word },
      removals: { [W]: removal(28, 9) },
      readmissions: { [W]: { seq: 27, lifts: [liftOf(C, 24, 5, 6), liftOf(A, 12, 7)], resume: cut(8) } },
    }),
    [A]: rec({
      approvals: { [W]: 13 }, roles: { [A]: member(8) },
      removals: { [W]: removal(12, 7) },
      readmissions: { [W]: { seq: 14, lifts: [liftOf(C, 28, 9)], resume: cut(10) } },
    }),
    [W]: rec({ memberSeq: 10 }),
  })
  const stretches = [out(8, 9), out(10, 11)]
  const granted = owner(26, { over: 8, resume: cut(11), gaps: stretches })
  t.alike(sorted(fold(history(granted)).members), [A, C, W], 'all three, while A is an owner')

  const after = fold(history(demoted(29, 15, stretches)))
  t.alike(sorted(after.owners), [C])
  t.alike(sorted(after.removed), [], 'the creator’s removal stays lifted by A’s readmission')
  t.alike(sorted(after.members), [A, C, W])
})

const returnedOwner = (word, at = 10, own = member(8)) => space(
  { [A]: rec({ roles: { [A]: own }, removals: { [W]: removal(at, 5) } }), [W]: rec() },
  { roles: { [A]: word } },
)
const removedByReturnedOwner = (...history) => fold(returnedOwner(...history))

test('a removal by an owner who came back after stepping down outlives their demotion', (t) => {
  t.alike(sorted(removedByReturnedOwner(lift(21, 8, 9)).removed), [W], 'removed while its author holds the role')
  const after = removedByReturnedOwner(demoted(23, 12, [out(8, 9)]))
  t.alike(sorted(after.removed), [W], 'the demotion brings nobody back')
  t.alike(sorted(after.members), [A, C])
  t.alike(sorted(removedByReturnedOwner(demoted(23, 12, [out(8, 11)])).removed), [], 'written before the grant resumed: never counted')
  t.alike(sorted(removedByReturnedOwner(demoted(23, 10, [out(8, 9)])).removed), [], 'written past the demotion’s cut')
})

test('a junior owner’s demotion keeps what the owner did since that owner made them one again', (t) => {
  const r = fold(backAgain(
    { roles: { [A]: demoted(31, 12, [out(8, 9)]) } },
    { removals: { [D]: removal(6, 1), [E]: removal(10, 1) } },
  ))
  t.alike(sorted(r.owners), [B, C])
  t.alike(sorted(r.removed), [D, E], 'before the stepping down, and as an owner again')
  t.is(r.removals.get(D).standing.length, 1, 'read once, although A is heard twice')
  t.alike([...r.authors], [C, A, B], 'and A keeps the place they were first heard at')
})

// REGRESSION (FIX-795: making an owner again a second time dropped what they did the first time back)
test('a later grant keeps the stretch an earlier grant resumed', (t) => {
  const third = (gaps) => removedByReturnedOwner(owner(26, { over: 8, resume: cut(14), gaps }))
  t.alike(sorted(third([out(8, 9), out(12, 14)]).removed), [W], 'written at 10, an owner from 9 to 12 and again from 14')
  t.alike(sorted(third([out(8, 9), out(12, 14)]).owners), [A, C])
  t.alike(sorted(third([out(8, 11), out(12, 14)]).removed), [], 'written before the first grant resumed')
})

// REGRESSION (FIX-796: stepping down a second time counted what was written while a member the first time)
test('what they wrote while a member never counts, after stepping down again either', (t) => {
  const again = (at) => removedByReturnedOwner(lift(21, 8, 12), at, member(15))
  t.alike(sorted(again(10).owners), [C], 'the grant does not name the second stepping down')
  t.alike(sorted(again(10).removed), [], 'written between the first stepping down and the grant')
  t.alike(sorted(again(6).removed), [W], 'written before the first stepping down')
  t.alike(sorted(again(13).removed), [W], 'written as an owner again, before the second')
  t.alike(sorted(again(16).removed), [], 'written after the second')
  const carried = removedByReturnedOwner(demoted(23, 20, [out(8, 12)]), 16, member(15))
  t.alike(sorted(carried.removed), [], 'a demotion answers only the stepping down a stretch of it starts at')
})

test('a demotion that carries no stretch ends at the stepping down, and a malformed one is ignored', (t) => {
  const bare = fold(readmittedByReturnedOwner(demoted(23, 12)))
  t.alike(sorted(bare.owners), [C])
  t.alike(sorted(bare.removed), [W], 'nothing A wrote after stepping down counts')
  t.alike(sorted(removedByReturnedOwner(demoted(23, 12), 6).removed), [W], 'what A did before it stands')
  for (const gaps of ['8-9', [null], [{ cut: cut(8) }], [{ cut: 8, resume: 9 }], [{ resume: cut(9) }]]) {
    const r = fold(readmittedByReturnedOwner(member(23, { cut: cut(12), gaps })))
    t.alike(sorted(r.removed), [W])
    t.alike(sorted(r.owners), [C])
  }
  const forked = returnedOwner(demoted(23, 12, [{ cut: cut(8), resume: cut(9, 1) }]), 6)
  forked[A].fork = 0
  t.alike(sorted(fold(forked).removed), [], 'a stretch measured on another fork: nothing its member wrote counts')
})

test('a role given back after a demotion does not count what was written without it', (t) => {
  const regranted = (at) => removedByReturnedOwner(owner(26, { gaps: [out(9, 12)] }), at, owner(1))
  t.alike(sorted(regranted(10).owners), [A, C])
  t.alike(sorted(regranted(10).removed), [], 'written while demoted')
  t.alike(sorted(regranted(8).removed), [W], 'written before the demotion')
  t.alike(sorted(regranted(12).removed), [W], 'written as an owner again')
})

test('each word on a role carries what the fold says the one it replaces held', (t) => {
  const records = (word, own = {}) => space({ [A]: rec({ roles: own }) }, { roles: { [A]: word } })
  const said = (word, own) => fold(records(word, own)).outOfRole.get(A)
  t.is(said(owner(20)), undefined, 'a first grant has nothing to carry')
  t.alike(gapsToCarry(said(owner(20), { [A]: member(8) }), { down: 8, resume: cut(9) }), [out(8, 9)], 'a grant names the stepping down it answers')

  const back = said(lift(22, 8, 9), { [A]: member(8) })
  t.alike(gapsToCarry(back, { down: 8 }), [out(8, 9)], 'a demotion carries the stretch the grant said')
  const taken = said(demoted(23, 10, [out(8, 9)]), { [A]: member(8) })
  t.alike(gapsToCarry(taken, { down: 8, resume: cut(11) }), [out(8, 9), out(10, 11)], 'the next grant adds the stretch since the cut')
  t.alike(gapsToCarry(said(owner(26, { over: 8, resume: cut(11), gaps: [out(8, 9), out(10, 11)] }), { [A]: member(8) }), { down: 8 }), [out(8, 9), out(10, 11)])
  const twice = said(lift(22, 8, 9), { [A]: member(15) })
  t.alike(gapsToCarry(twice, { down: 15, resume: cut(16) }), [out(8, 9), out(15, 16)], 'a second stepping down is another stretch')
  t.alike(gapsToCarry(said(demoted(23, 10)), { resume: cut(11) }), [out(10, 11)], 'an owner who never stepped down, demoted and made one again')
})

test('a word on a role holds sixteen stretches, and keeps the one that answers the stepping down', (t) => {
  const many = Array.from({ length: MAX_ROLE_GAPS }, (_, i) => out(10 * i + 8, 10 * i + 9))
  const kept = gapsToCarry({ gaps: many, cut: cut(200) }, { down: 8, resume: cut(201) })
  t.is(kept.length, MAX_ROLE_GAPS)
  t.alike(kept[0], out(8, 9), 'without it the grant would say one stretch from the stepping down to now')
  t.alike(kept[1], out(28, 29), 'the oldest other stretch is the one dropped')
  t.alike(kept[MAX_ROLE_GAPS - 1], out(200, 201))
  const read = fold(space({ [A]: rec() }, { roles: { [A]: demoted(23, 500, [...many, out(300, 301)]) } }))
  t.is(read.outOfRole.get(A).gaps.length, MAX_ROLE_GAPS, 'and no more are read')
})

// REGRESSION (a stand-in's word ended with their membership): in a space without an owner, a removed
// member was back, and an owner, once the person who removed them had left.
test('what a stand-in decided stands after they leave', (t) => {
  const gone = { active: false, memberSeq: 99 }
  const r = fold(space({ [A]: rec({ ...gone, memberSeq: 20, removals: { [B]: { seq: 5, cut: cut(9) } } }), [B]: rec(), [D]: rec() }, gone))
  t.alike(sorted(r.members), [D])
  t.alike(sorted(r.owners), [D], 'the one who left is no owner')
  t.alike(sorted(r.removed), [B])
})

test('what a stand-in writes after leaving counts for nothing', (t) => {
  const gone = { active: false, memberSeq: 99 }
  const r = fold(space({ [A]: rec({ ...gone, memberSeq: 20, removals: { [B]: { seq: 25, cut: cut(9) } } }), [B]: rec(), [D]: rec() }, gone))
  t.alike(sorted(r.members), [B, D])
})

test('a stand-in who stayed lets back in whom one who left removed', (t) => {
  const gone = { active: false, memberSeq: 99 }
  const r = fold(space({
    [A]: rec({ ...gone, memberSeq: 20, removals: { [B]: { seq: 5, cut: cut(9) } } }),
    [B]: rec(),
    [D]: rec({ readmissions: { [B]: { seq: 7, lifts: [{ by: A, seq: 5, cut: cut(9) }], resume: cut(12) } } }),
  }, gone))
  t.alike(sorted(r.members), [B, D])
})

test('someone approved who never joined decides nothing in a space without an owner', (t) => {
  const gone = { active: false, memberSeq: 99 }
  const r = fold(space({ [A]: rec({ active: false, memberSeq: null, removals: { [B]: { seq: 5, cut: cut(9) } } }), [B]: rec() }, gone))
  t.alike(sorted(r.members), [B])
})

test('REGRESSION (an owner whose record was not read made everyone an owner): a space waits for them', (t) => {
  const left = { active: false, memberSeq: 99, roles: { [A]: owner(20) } }
  const others = { [B]: rec({ removals: { [D]: { seq: 5, cut: cut(9) } } }), [D]: rec() }
  const creator = rec({ ...left, approvals: { [A]: 10, [B]: 11, [D]: 12 } })
  const unread = fold({ [C]: creator, ...others })
  t.alike(sorted(unread.owners), [], 'nobody stands in')
  t.alike(sorted(unread.members), [B, D])
  t.alike(sorted(fold({ [C]: creator, [A]: rec(), ...others }).owners), [A])
  const gone = fold({ [C]: creator, [A]: rec({ active: false, memberSeq: 30 }), ...others })
  t.alike(sorted(gone.members), [B], 'read and gone, the members stand in')
  t.ok(gone.standIns)
  t.absent(unread.standIns)
})

// What the granting owner's app then writes: a demotion cut where the member's new record stands.
test('REGRESSION (FIX-OWNER-RETURN): a grant for an earlier joining is named, and the demotion it calls for cannot be got around', (t) => {
  const back = (extra = {}, word = owner(20, { joining: 'first' })) => fold(space(
    { [A]: rec({ joining: 'second', memberSeq: 20, fork: 0, removals: { [B]: { seq: 5, cut: cut(9) } }, ...extra }), [B]: rec(), [D]: rec() },
    { roles: { [A]: word } },
  ))
  t.alike([...back().lapsedGrants], [[A, cut(20)]], 'with the place their new record stands at')
  t.alike([...back({ joining: 'first' }).lapsedGrants], [], 'a grant for the joining they are in stands')
  t.alike([...back({ active: false }).lapsedGrants], [], 'one who is away is left alone')

  const demoted = member(30, { cut: cut(20) })
  t.alike([...back({}, demoted).lapsedGrants], [], 'answered once')
  t.alike(sorted(back({}, demoted).removed), [B], 'what they decided before they left still stands')
  const rewritten = { memberSeq: 40, removals: { [D]: { seq: 35, cut: cut(9) } } }
  t.alike(sorted(back(rewritten).removed), [D], 'without it, a record written later lets them decide again')
  t.alike(sorted(back(rewritten, demoted).removed), [])
  t.alike(sorted(back({ joining: 'first', removals: { [D]: { seq: 35, cut: cut(9) } } }, demoted).owners), [C], 'nor does naming the old joining bring the role back')
})
