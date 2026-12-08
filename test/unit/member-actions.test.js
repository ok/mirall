import test from 'brittle'
import { memberMenuItems } from '../../src/renderer/model/member-actions.js'

const t = (key, vars) => (vars ? `${key}:${vars.name}` : key)
const nameOf = (key) => `name-${key}`
const row = (over = {}) => ({ publicKey: 'b', role: 'member', enforcesRemoval: true, roleChange: null, removal: null, ...over })
const items = (r, isSelf = false, onAction = () => {}) => memberMenuItems({ row: r, isSelf, nameOf, t, onAction })

test('a member is offered the owner role and removal, removal last and marked dangerous', (t2) => {
  const menu = items(row())
  t2.alike(menu.map((i) => i.id), ['make-owner', 'remove'])
  t2.is(menu[1].variant, 'danger')
  t2.absent(menu[0].disabled)
  t2.absent(menu[1].disabled)
})

test('an owner is offered the member role', (t2) => {
  t2.alike(items(row({ role: 'owner' })).map((i) => i.id), ['make-member', 'remove'])
})

test('an owner senior to the viewer keeps both items, switched off, each with its reason', (t2) => {
  const senior = { block: 'senior', by: 'b' }
  const menu = items(row({ role: 'owner', roleChange: senior, removal: senior }))
  t2.ok(menu[0].disabled)
  t2.is(menu[0].description, 'member.hintSeniorRole:name-b')
  t2.ok(menu[1].disabled)
  t2.is(menu[1].description, 'member.hintSeniorRemove:name-b')
})

test('the viewer\'s own row holds stepping down only, and never removal', (t2) => {
  t2.alike(items(row({ publicKey: 'a', role: 'owner' }), true).map((i) => i.id), ['step-down'])
  t2.alike(items(row({ publicKey: 'a', role: 'member' }), true), [], 'a member has nothing to step down from')
})

test('the only owner cannot step down, and is told a space needs an owner', (t2) => {
  const [stepDown] = items(row({ publicKey: 'a', role: 'owner', roleChange: { block: 'last-owner' } }), true)
  t2.ok(stepDown.disabled)
  t2.is(stepDown.description, 'member.hintLastOwner')
})

test('each item reports its own action', (t2) => {
  const seen = []
  for (const item of items(row(), false, (a) => seen.push(a))) item.onAction()
  for (const item of items(row({ role: 'owner' }), true, (a) => seen.push(a))) item.onAction()
  t2.alike(seen, ['make-owner', 'remove', 'step-down'])
})
