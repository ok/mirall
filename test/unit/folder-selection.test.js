import test from 'brittle'
import { RULE_AT_REST, nextRuleSelection, markRange, selectAllShown, keepShown } from '../../src/renderer/model/folder-selection.js'
import { TOP_BOX, dirId } from '../../src/renderer/model/batch-selection.js'
import { buildSegments, indexOfRow } from '../../src/renderer/model/folder-rows.js'
import { EMPTY_RULE, ruleCovers, folderBoxState } from '../../src/shared/contract/selection-rule.js'
import { compareListingOrder as compare } from '../../src/shared/contract/listing-order.js'

const folder = (path) => ({ name: path.split('/').pop(), path, fileCount: 0, totalBytes: 0, folderCount: 0, preparing: 0, onDevice: 0, downloading: 0 })
const NAMES = { '': ['a.txt', 'b.txt', 'c.txt'], Docs: ['d1.pdf', 'd2.pdf', 'd3.pdf', 'd4.pdf'], media: ['m1.mov', 'm2.mov'] }
const TREE = { '': { folders: [folder('Docs'), folder('media')], count: 3 }, Docs: { folders: [], count: 4 }, media: { folders: [], count: 2 } }
const ALL = Object.entries(NAMES).flatMap(([dir, names]) => names.map((n) => (dir ? dir + '/' + n : n)))

function ctxFor(openPaths, { needle = '', selectable = () => true } = {}) {
  const { segments } = buildSegments((dir) => TREE[dir] ?? null, (path) => openPaths.includes(path))
  const locate = (id) => {
    if (id.startsWith(dirId(''))) {
      const index = indexOfRow(segments, { folder: id.slice(dirId('').length) })
      return index < 0 ? null : { id, index, name: null }
    }
    const dir = id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : ''
    const name = id.slice(id.lastIndexOf('/') + 1)
    const index = indexOfRow(segments, { dir, at: NAMES[dir].indexOf(name) })
    return index < 0 ? null : { id, index, name }
  }
  return { needle, compare, segments, locate, selectable }
}
const covered = (state) => ALL.filter((f) => ruleCovers(state.rule, f, compare))

test('at rest a plain click is the row\'s own, a modified click opens the column and ticks the row', (t) => {
  const ctx = ctxFor([])
  t.is(nextRuleSelection(RULE_AT_REST, 'a.txt', 'toggle', ctx), null)
  t.is(nextRuleSelection(RULE_AT_REST, 'a.txt', 'range', ctx), null)
  const opened = nextRuleSelection(RULE_AT_REST, 'a.txt', 'toggle-mod', ctx)
  t.alike([opened.mode, covered(opened), opened.anchor.id], [true, ['a.txt'], 'a.txt'])
  t.alike(covered(nextRuleSelection(opened, 'a.txt', 'toggle', ctx)), [], 'a second click clears it')
})

test('the top control opens the column, then ticks and clears everything shown', (t) => {
  const ctx = ctxFor([])
  const open = nextRuleSelection(RULE_AT_REST, TOP_BOX, 'toggle', ctx)
  t.alike([open.mode, covered(open)], [true, []])
  const all = nextRuleSelection(open, TOP_BOX, 'toggle', ctx)
  t.alike(covered(all), ALL)
  t.alike(nextRuleSelection(all, TOP_BOX, 'toggle', ctx).rule, EMPTY_RULE)
  t.alike(covered(selectAllShown(RULE_AT_REST, 'pdf')), ALL.filter((f) => f.endsWith('.pdf')), 'under a filter: what it shows')
})

test('a folder row ticks everything below it without its rows being shown', (t) => {
  const ctx = ctxFor([])
  const on = nextRuleSelection({ ...RULE_AT_REST, mode: true }, dirId('Docs'), 'toggle', ctx)
  t.alike(covered(on), ALL.filter((f) => f.startsWith('Docs/')))
  t.is(folderBoxState(on.rule, 'Docs', ''), 'on')
  t.alike(covered(nextRuleSelection(on, dirId('Docs'), 'toggle', ctx)), [])
})

test('a row with nothing a batch could act on is not a selection target', (t) => {
  const ctx = ctxFor([], { selectable: (id) => id !== 'b.txt' })
  t.is(nextRuleSelection({ ...RULE_AT_REST, mode: true }, 'b.txt', 'toggle', ctx), null)
})

test('a Shift click turns on every row between the anchor and the target', (t) => {
  const ctx = ctxFor(['Docs'])
  // Rows: Docs, d1..d4, media, a, b, c
  const anchored = nextRuleSelection({ ...RULE_AT_REST, mode: true }, 'Docs/d2.pdf', 'toggle', ctx)
  const ranged = nextRuleSelection(anchored, 'b.txt', 'range', ctx)
  t.alike(covered(ranged), ['a.txt', 'b.txt', 'Docs/d2.pdf', 'Docs/d3.pdf', 'Docs/d4.pdf', 'media/m1.mov', 'media/m2.mov'], 'a closed folder in between is taken whole')
  t.is(ranged.anchor.id, 'Docs/d2.pdf', 'the anchor stays')
  const back = nextRuleSelection(anchored, dirId('Docs'), 'range', ctx)
  t.alike(covered(back), ALL.filter((f) => f.startsWith('Docs/')), 'upward, across the folder\'s own row')
})

test('a range inside one folder is a run between the two clicked names', (t) => {
  const ctx = ctxFor(['Docs'])
  const a = ctx.locate('Docs/d2.pdf')
  const b = ctx.locate('Docs/d3.pdf')
  const rule = markRange(EMPTY_RULE, b, a, ctx)
  t.alike(rule.runs, [{ dir: 'Docs', from: 'd2.pdf', to: 'd3.pdf', on: true, needles: [] }])
  t.alike(markRange(EMPTY_RULE, ctx.locate('Docs/d1.pdf'), ctx.locate('Docs/d4.pdf'), ctx).runs[0], { dir: 'Docs', from: null, to: null, on: true, needles: [] }, 'the whole stretch is open at both ends')
})

test('a Shift click with no anchor in view toggles the target alone', (t) => {
  const ctx = ctxFor([])
  const state = { mode: true, rule: EMPTY_RULE, anchor: null }
  t.alike(covered(nextRuleSelection(state, 'c.txt', 'range', ctx)), ['c.txt'])
})

test('deselect hidden keeps what the filter shows', (t) => {
  const all = selectAllShown(RULE_AT_REST, '')
  t.alike(covered(keepShown(all, 'mov')), ['media/m1.mov', 'media/m2.mov'])
})

test('REGRESSION (clearing the top box under a filter cleared the whole selection): what it hides stays', (t) => {
  let state = selectAllShown(RULE_AT_REST, 'mov')
  state = nextRuleSelection(state, TOP_BOX, 'toggle', ctxFor([], { needle: 'pdf' }))
  t.is(covered(state).length, 6, 'both filters\' files')
  state = nextRuleSelection(state, TOP_BOX, 'toggle', ctxFor([], { needle: 'pdf' }))
  t.alike(covered(state), ['media/m1.mov', 'media/m2.mov'])
})

test('REGRESSION (FIX-FOLDER-RANGE: a range from a file no longer shown ticked rows from where it used to be): the target is ticked alone', (t) => {
  const ctx = ctxFor(['Docs'])
  const anchor = { id: 'Docs/removed.pdf', index: 1, name: 'removed.pdf' }
  const next = nextRuleSelection({ mode: true, rule: EMPTY_RULE, anchor }, 'b.txt', 'range', ctx)
  t.alike(covered(next), ['b.txt'])
  t.is(next.anchor.id, 'b.txt', 'and the next range starts there')
})
