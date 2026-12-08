import test from 'brittle'
import { orderMembers, inHeldMemberOrder } from '../../src/renderer/model/member-order.js'

const m = (publicKey, displayName = publicKey) => ({ publicKey, displayName })
const keys = (list) => list.map((x) => x.publicKey)

test('online owners, then everyone else online, then offline owners, then everyone else offline', (t) => {
  const members = [m('zoe'), m('adam'), m('olga'), m('ben'), m('ida'), m('cleo')]
  const ordered = orderMembers(members, { online: ['zoe', 'ben', 'olga'], owners: ['olga', 'ida'] })
  t.alike(keys(ordered), ['olga', 'ben', 'zoe', 'ida', 'adam', 'cleo'])
})

test('inside a group the order is by name, whatever the case, and the viewer has no place of their own', (t) => {
  const members = [m('k1', 'me'), m('k2', 'Bea'), m('k3', 'alex'), m('k4', 'Émile')]
  t.alike(keys(orderMembers(members)), ['k3', 'k2', 'k4', 'k1'])
})

test('a member with no name comes after the named ones, and one name twice keeps a fixed order', (t) => {
  const members = [m('k9', ''), m('k2', 'Sam'), m('k1', 'Sam'), m('k5', null)]
  t.alike(keys(orderMembers(members)), ['k1', 'k2', 'k5', 'k9'])
  t.alike(keys(orderMembers([...members].reverse())), ['k1', 'k2', 'k5', 'k9'], 'whatever order they arrived in')
})

test('with presence and roles not read yet the list is simply by name', (t) => {
  t.alike(keys(orderMembers([m('b'), m('a')], { online: null, owners: null })), ['a', 'b'])
})

test('the input list is not reordered in place', (t) => {
  const members = [m('b'), m('a')]
  orderMembers(members)
  t.alike(keys(members), ['b', 'a'])
})

test('a held order keeps its faces in place, and a newcomer goes after them', (t) => {
  const members = [m('a'), m('b'), m('c')]
  t.alike(keys(inHeldMemberOrder(members, ['c', 'a'])), ['c', 'a', 'b'])
  t.alike(keys(inHeldMemberOrder(members, null)), ['a', 'b', 'c'])
})
