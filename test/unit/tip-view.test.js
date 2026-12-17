import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { tipView, TIP_ACTIONS } from '../../src/renderer/model/tip-view.js'
import { TIP, TIP_ORDER } from '../../src/shared/contract/tips.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const en = JSON.parse(fs.readFileSync(path.resolve(here, '../../src/renderer/locales/en/common.json'), 'utf8'))
const text = (key) => key.split('.').reduce((node, part) => node?.[part], en)
const SPACE = { spaceId: 's1', spaceName: 'Reel Edit', folder: 'Rushes', shareId: 'f1' }

test('every tip has its words and an action', (t) => {
  for (const id of TIP_ORDER) {
    const view = tipView({ tip: id, context: SPACE }, true)
    t.ok(view, id)
    for (const key of [view.titleKey, view.bodyKey]) t.is(typeof text(key), 'string', `${id}: ${key}`)
    t.ok(Object.values(TIP_ACTIONS).includes(view.action), `${id}: ${view.action}`)
    if (view.action === TIP_ACTIONS.NONE) t.is(view.actionKey, null, `${id}: no button`)
    else t.is(typeof text(view.actionKey), 'string', `${id}: ${view.actionKey}`)
  }
})

test('no card while tips are off or the preference is still loading', (t) => {
  const status = { tip: TIP.PALETTE, context: {} }
  t.ok(tipView(status, true))
  t.is(tipView(status, false), null, 'switched off')
  t.is(tipView(status, undefined), null, 'not loaded yet')
  t.is(tipView({ tip: null, context: {} }, true), null, 'none due')
  t.is(tipView(undefined, true), null, 'no answer yet')
})

test('a tip about a space names it, and is nothing without it', (t) => {
  const view = tipView({ tip: TIP.MIRROR, context: SPACE }, true)
  t.is(view.spaceId, 's1')
  t.alike(view.params, { space: 'Reel Edit', folder: 'Rushes' })
  t.is(view.shareId, 'f1')
  t.is(tipView({ tip: TIP.MIRROR, context: {} }, true), null)
  t.is(tipView({ tip: TIP.FAVORITES, context: {} }, true), null)
  t.ok(tipView({ tip: TIP.LIMITS, context: {} }, true), 'a tip with no space needs none')
  t.is(tipView({ tip: TIP.FILTER, context: { spaceId: 's1' } }, true), null, 'a tip about a folder needs the folder')
  t.ok(tipView({ tip: TIP.UNSHARE_KEEPS, context: {} }, true), 'a tip with nothing to open')
})

test('a tip this window does not know is no tip', (t) => {
  t.is(tipView({ tip: 'from-a-newer-worker', context: {} }, true), null)
})
