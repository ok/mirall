import test from 'brittle'
import { buildSegments, itemAt, pagesInRange, indexOfRow, segmentAt } from '../../src/renderer/model/folder-rows.js'

const folder = (path) => ({ name: path.split('/').pop(), path, fileCount: 0, totalBytes: 0, folderCount: 0, preparing: 0, onDevice: 0, downloading: 0 })
// '' holds Docs, media and 3 files; Docs holds old and 250 files; old is not read yet; media holds 2 files.
const TREE = {
  '': { folders: [folder('Docs'), folder('media')], count: 3 },
  Docs: { folders: [folder('Docs/old')], count: 250 },
  media: { folders: [], count: 2 },
}
const contentsOf = (dir) => TREE[dir] ?? null
const open = (...paths) => (path) => paths.includes(path)

test('closed folders are one row each, and the files of the top follow them', (t) => {
  const { segments, length } = buildSegments(contentsOf, open())
  t.is(length, 5)
  t.alike(segments.map((s) => [s.kind, s.start, s.size]), [['folder', 0, 1], ['folder', 1, 1], ['files', 2, 3]])
  t.alike(itemAt(segments, 4), { kind: 'file', dir: '', at: 2, depth: 0, pos: 5, setSize: 5 }, 'position counts the folder rows before it')
  t.is(itemAt(segments, 5), null)
})

test('an open folder puts its rows under its own, one level in; an unread one is a single pending row', (t) => {
  const { segments, length } = buildSegments(contentsOf, open('Docs', 'Docs/old'))
  t.is(length, 1 + 1 + 1 + 250 + 1 + 3)
  t.alike(itemAt(segments, 1).segment.row.path, 'Docs/old')
  t.alike(itemAt(segments, 2), { kind: 'pending', dir: 'Docs/old', depth: 2 })
  t.alike(itemAt(segments, 3), { kind: 'file', dir: 'Docs', at: 0, depth: 1, pos: 2, setSize: 251 })
  t.alike(itemAt(segments, 252), { kind: 'file', dir: 'Docs', at: 249, depth: 1, pos: 251, setSize: 251 })
  t.is(itemAt(segments, 253).segment.row.path, 'media')
  t.is(segmentAt(segments, 300), null)
})

test('nothing read yet is one pending row for the top', (t) => {
  const { segments, length } = buildSegments(() => null, open())
  t.is(length, 1)
  t.alike(itemAt(segments, 0), { kind: 'pending', dir: '', depth: 0 })
})

test('the reads a slice of rows rests on: its pages, and the first page of each folder in view', (t) => {
  const { segments } = buildSegments(contentsOf, open('Docs'))
  const keys = (first, last) => pagesInRange(segments, first, last, 100).map((p) => p.dir + '@' + p.offset).sort()
  t.alike(keys(0, 0), ['@0'], 'a folder row rests on the folder it sits in')
  t.alike(keys(1, 1), ['Docs@0'])
  t.alike(keys(110, 215), ['Docs@0', 'Docs@100', 'Docs@200'], 'rows 108 to 213 of Docs')
  t.alike(keys(250, 254), ['@0', 'Docs@0', 'Docs@200'])
  const unread = buildSegments(contentsOf, open('Docs', 'Docs/old')).segments
  t.alike(pagesInRange(unread, 2, 2, 100), [{ dir: 'Docs/old', offset: 0 }], 'a pending row asks for its folder')
})

test('a row is found again by what it is', (t) => {
  const { segments } = buildSegments(contentsOf, open('Docs'))
  t.is(indexOfRow(segments, { folder: 'media' }), 252)
  t.is(indexOfRow(segments, { dir: 'Docs', at: 10 }), 12)
  t.is(indexOfRow(segments, { dir: 'Docs', at: 250 }), -1, 'past the folder\'s end')
  t.is(indexOfRow(segments, { dir: 'media', at: 0 }), -1, 'a closed folder shows none of its files')
  t.is(indexOfRow(segments, { folder: 'Docs/old/x' }), -1)
})
