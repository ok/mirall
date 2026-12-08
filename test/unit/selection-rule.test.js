import test from 'brittle'
import {
  EMPTY_RULE, ruleCovers, ruleIsEmpty, markFolder, markFile, markRun, restrictRule, folderBoxState, needleKeeps, needleOf,
} from '../../src/shared/contract/selection-rule.js'

const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0)
const FILES = ['top.txt', 'Docs/a.pdf', 'Docs/b.pdf', 'Docs/old/c.pdf', 'media/clip 2.mov', 'media/clip 10.mov', 'media/Ninja Tune/x.wav']
const covered = (rule) => FILES.filter((f) => ruleCovers(rule, f, byName))

test('nothing is covered at rest', (t) => {
  t.alike(covered(EMPTY_RULE), [])
  t.ok(ruleIsEmpty(EMPTY_RULE))
})

test('a ticked folder covers everything below it, and the top covers the share', (t) => {
  t.alike(covered(markFolder(EMPTY_RULE, 'Docs', true, '')), ['Docs/a.pdf', 'Docs/b.pdf', 'Docs/old/c.pdf'])
  t.alike(covered(markFolder(EMPTY_RULE, '', true, '')), FILES)
  t.absent(ruleIsEmpty(markFolder(EMPTY_RULE, 'Docs', true, '')))
})

test('the most specific mark speaks: a file over a folder, a folder over the one above it', (t) => {
  let rule = markFolder(EMPTY_RULE, '', true, '')
  rule = markFolder(rule, 'Docs', false, '')
  rule = markFolder(rule, 'Docs/old', true, '')
  rule = markFile(rule, 'top.txt', false, '')
  rule = markFile(rule, 'Docs/a.pdf', true, '')
  t.alike(covered(rule), ['Docs/a.pdf', 'Docs/old/c.pdf', 'media/clip 2.mov', 'media/clip 10.mov', 'media/Ninja Tune/x.wav'])
})

test('marking a folder drops every mark below it, and an untick with nothing on above leaves no mark', (t) => {
  let rule = markFile(markFolder(EMPTY_RULE, 'Docs/old', true, ''), 'Docs/a.pdf', true, '')
  rule = markRun(rule, { dir: 'Docs', from: null, to: null }, '', byName)
  rule = markFolder(rule, 'Docs', false, '')
  t.alike(rule, { dirs: {}, files: {}, runs: [] }, 'nothing left to say')
  t.ok(ruleIsEmpty(rule))
  const under = markFolder(markFolder(EMPTY_RULE, '', true, ''), 'Docs', false, '')
  t.alike(Object.keys(under.dirs).sort(), ['', 'Docs'], 'an untick under a ticked folder is kept')
})

test('a folder ticked while filtering covers the matches, not the folder', (t) => {
  const rule = markFolder(EMPTY_RULE, '', true, needleOf(' NINJA '))
  t.alike(covered(rule), ['media/Ninja Tune/x.wav'], 'everything under a matching folder')
  t.alike(covered(markFolder(EMPTY_RULE, 'Docs', true, 'b.')), ['Docs/b.pdf'], 'and a matching name')
  t.ok(needleKeeps('', 'anything'))
  t.absent(needleKeeps('zzz', 'Docs/a.pdf'))
})

test('a run covers the files directly in one folder between two names, in listing order', (t) => {
  const rule = markRun(EMPTY_RULE, { dir: 'media', from: 'clip 2.mov', to: 'clip 10.mov' }, '', byName)
  t.alike(covered(rule), ['media/clip 2.mov', 'media/clip 10.mov'], '2 comes before 10; nothing below a subfolder')
  t.alike(covered(markRun(EMPTY_RULE, { dir: 'Docs', from: 'b.pdf', to: null }, '', byName)), ['Docs/b.pdf'], 'an open end runs to the folder\'s last file')
  t.alike(covered(markRun(EMPTY_RULE, { dir: '', from: null, to: null }, '', byName)), ['top.txt'])
})

test('a run replaces single marks inside it, and a later untick of one file inside it holds', (t) => {
  let rule = markFile(EMPTY_RULE, 'Docs/a.pdf', false, '')
  rule = markRun(rule, { dir: 'Docs', from: null, to: null }, '', byName)
  t.alike(covered(rule), ['Docs/a.pdf', 'Docs/b.pdf'])
  rule = markFile(rule, 'Docs/b.pdf', false, '')
  t.alike(covered(rule), ['Docs/a.pdf'])
})

test('deselect hidden keeps only what the filter in force shows', (t) => {
  let rule = markFolder(EMPTY_RULE, '', true, '')
  rule = markFile(markFolder(rule, 'Docs', false, ''), 'Docs/a.pdf', true, '')
  rule = restrictRule(rule, 'clip')
  t.alike(covered(rule), ['media/clip 2.mov', 'media/clip 10.mov'], 'a ticked file the filter hides is dropped; an untick stays')
  t.is(restrictRule(rule, ''), rule, 'no filter hides nothing')
})

test('a folder box: on, off, or mixed, from the marks alone', (t) => {
  const all = markFolder(EMPTY_RULE, '', true, '')
  t.is(folderBoxState(all, '', ''), 'on')
  t.is(folderBoxState(all, 'Docs/old', ''), 'on', 'covered by the folder above')
  t.is(folderBoxState(EMPTY_RULE, 'Docs', ''), 'off')
  t.is(folderBoxState(markFile(all, 'Docs/a.pdf', false, ''), 'Docs', ''), 'mixed')
  t.is(folderBoxState(markFile(all, 'Docs/a.pdf', false, ''), 'media', ''), 'on', 'an untick elsewhere does not reach it')
  t.is(folderBoxState(markFile(EMPTY_RULE, 'Docs/a.pdf', true, ''), 'Docs', ''), 'mixed')
  t.is(folderBoxState(markFile(EMPTY_RULE, 'Docs/a.pdf', true, ''), '', ''), 'mixed')
  t.is(folderBoxState(markRun(EMPTY_RULE, { dir: 'Docs', from: null, to: null }, '', byName), 'Docs', ''), 'mixed', 'a run is the files directly inside, not the folder')
  t.is(folderBoxState(markFolder(EMPTY_RULE, 'Docs', true, 'pdf'), 'Docs', 'pdf'), 'on', 'ticked under the filter in force')
  t.is(folderBoxState(markFolder(EMPTY_RULE, 'Docs', true, 'pdf'), 'Docs', ''), 'mixed', 'the filter is gone: the folder now shows more than was ticked')
  t.is(folderBoxState(markFolder(EMPTY_RULE, 'Docs', true, ''), 'Docs', 'pdf'), 'on', 'ticked whole, so every match shown is covered')
})
