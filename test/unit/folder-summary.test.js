import test from 'brittle'
import { createFolderSummary } from '../../src/shared/shares/folder-summary.js'
import { compareCatalogOrder, compareListingOrder } from '../../src/shared/contract/listing-order.js'
import { buildFileTree } from '../helpers/reference-file-tree.js'
import { filterTree } from '../helpers/reference-folder-filter.js'

const entry = (relPath, size = 1, contentHash = 'h') => ({ relPath, size, contentHash })

function summarize(entries, term = '') {
  const summary = createFolderSummary({ term })
  for (const e of entries) summary.add(e)
  return summary.result()
}

// The tree the window builds from a whole listing, as the reference: every folder with its numbers.
function referenceFolders(entries, term) {
  const rows = entries.map((e) => ({ relPath: e.relPath, size: e.size, status: e.contentHash ? 'available' : 'preparing' }))
  const { nodes } = filterTree(buildFileTree(rows), term)
  const out = new Map()
  const walk = (list) => {
    for (const node of list) {
      if (node.kind !== 'folder') continue
      out.set(node.path, {
        fileCount: node.fileCount,
        totalBytes: node.totalBytes,
        folderCount: node.folderCount,
        preparing: node.statusCounts.preparing,
        folders: node.children.filter((c) => c.kind === 'folder').map((c) => c.name),
      })
      walk(node.children)
    }
  }
  walk(nodes)
  return out
}

function summaryFolders(summary) {
  const out = new Map()
  for (const [path, r] of summary.dirs) {
    if (path === '') continue
    out.set(path, { fileCount: r.fileCount, totalBytes: r.totalBytes, folderCount: r.folderCount, preparing: r.preparing, folders: r.folders })
  }
  return out
}

// A small deterministic generator, so a failure names its seed.
function generated(seed, count) {
  let x = seed
  const next = (n) => { x = (x * 1103515245 + 12345) & 0x7fffffff; return x % n }
  const names = ['Alpha', 'beta', 'Gamma 2', 'delta.d', 'mix', 'Ninja Tune', 'ÉTÉ', 'été']
  const entries = new Map()
  for (let i = 0; i < count; i++) {
    const depth = next(4)
    const segs = Array.from({ length: depth }, () => names[next(names.length)])
    const relPath = [...segs, `${names[next(names.length)]}-${next(40)}.wav`].join('/')
    entries.set(relPath, entry(relPath, next(1000), next(5) === 0 ? null : 'h'))
  }
  return [...entries.values()]
}

test('folder summary: the same folders and numbers the window builds from the whole list', (t) => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const entries = generated(seed, 300)
    t.alike(summaryFolders(summarize(entries)), referenceFolders(entries, ''), `seed ${seed}`)
  }
})

test('folder summary: with a filter term, the same matches and numbers as the window\'s filter', (t) => {
  for (const seed of [1, 2, 3]) {
    const entries = generated(seed, 300)
    for (const term of ['ninja', 'ALPHA', 'été', '-7.', 'no such name', '  mix ']) {
      const summary = summarize(entries, term)
      t.alike(summaryFolders(summary), referenceFolders(entries, term), `seed ${seed}, "${term}"`)
      const matched = filterTree(buildFileTree(entries.map((e) => ({ relPath: e.relPath, size: e.size, status: 'available' }))), term).matched
      t.is(summary.dirs.get('').fileCount, matched, 'the root counts the matches')
    }
  }
})

test('folder summary: the root holds the share\'s totals and its top folders in listing order', (t) => {
  const summary = summarize([entry('b/x', 2), entry('B/y', 3), entry('a 1/z', 4), entry('a/q', 5), entry('top', 6, null)])
  const root = summary.dirs.get('')
  t.alike(root.folders, ['a', 'a 1', 'B', 'b'], 'by name without regard to case; not by where their files sit among the keys')
  t.is(root.fileCount, 5)
  t.is(root.totalBytes, 20)
  t.is(root.folderCount, 4)
  t.is(root.preparing, 1)
})

test('folder summary: keeps answers for a page read which files of a folder the filter shows', (t) => {
  const summary = summarize([entry('Ninja Tune/a.wav'), entry('other/ninja.wav'), entry('other/b.wav')], 'ninja')
  t.ok(summary.keeps('Ninja Tune', 'a.wav'), 'everything under a matching folder')
  t.ok(summary.keeps('Ninja Tune/deeper', 'a.wav'), 'at any depth')
  t.ok(summary.keeps('other', 'ninja.wav'), 'a matching name')
  t.absent(summary.keeps('other', 'b.wav'))
  t.ok(summarize([], '').keeps('other', 'b.wav'), 'no term keeps everything')
})

test('folder summary: a path that escapes or has an empty segment is not counted', (t) => {
  const summary = createFolderSummary()
  t.is(summary.add(entry('../x')), false)
  t.is(summary.add(entry('a//b')), false)
  t.is(summary.add(entry('a/b')), true)
  t.is(summary.result().dirs.get('').fileCount, 1)
})

test('folder summary: memory is one record per folder, whatever the number of files', (t) => {
  const summary = createFolderSummary()
  for (let i = 0; i < 20000; i++) summary.add(entry(`frames/shot/f${i}.exr`))
  t.is(summary.result().dirs.size, 3, 'the root and two folders')
})

test('folder summary: taking entries away and changing them leaves what a fresh pass over the result builds', (t) => {
  for (const seed of [1, 2, 3, 4]) {
    for (const term of ['', 'ninja', 'alpha']) {
      let x = seed * 7919
      const next = (n) => { x = (x * 1103515245 + 12345) & 0x7fffffff; return x % n }
      const held = (e) => e.size % 3 === 0
      const live = new Map(generated(seed, 200).map((e) => [e.relPath, e]))
      const following = createFolderSummary({ term })
      for (const e of live.values()) following.add(e, held(e))
      const fresh = generated(seed + 100, 200)
      for (let step = 0; step < 400; step++) {
        const paths = [...live.keys()]
        const pick = paths[next(paths.length)]
        const kind = next(3)
        if (kind === 0 && paths.length > 1) {
          following.remove(live.get(pick), held(live.get(pick)))
          live.delete(pick)
        } else if (kind === 1) {
          const changed = entry(pick, next(1000), next(4) === 0 ? null : 'h2')
          following.remove(live.get(pick), held(live.get(pick)))
          following.add(changed, held(changed))
          live.set(pick, changed)
        } else {
          const added = fresh[next(fresh.length)]
          if (live.has(added.relPath)) continue
          following.add(added, held(added))
          live.set(added.relPath, added)
        }
      }
      const rebuilt = createFolderSummary({ term })
      for (const e of live.values()) rebuilt.add(e, held(e))
      t.alike([...following.result().dirs].sort(), [...rebuilt.result().dirs].sort(), `seed ${seed}, "${term}"`)
    }
  }
})

test('folder summary: a folder whose last file goes is gone, with the folders it leaves empty', (t) => {
  const summary = createFolderSummary()
  const deep = entry('a/b/c/x', 4)
  summary.add(deep)
  summary.add(entry('a/y', 2))
  summary.remove(deep)
  const { dirs } = summary.result()
  t.alike([...dirs.keys()].sort(), ['', 'a'])
  t.alike([dirs.get('a').folders, dirs.get('a').folderCount, dirs.get('').folderCount, dirs.get('').totalBytes], [[], 0, 1, 2])
  t.is(summary.remove(entry('gone/z')), false, 'an entry of a folder the summary does not hold changes nothing')
})

test('compareCatalogOrder: code-point order, where a plain comparison is UTF-16 order', (t) => {
  t.ok(compareCatalogOrder('￮', '\u{1F600}') < 0)
  t.ok('￮' > '\u{1F600}', 'precondition: the plain comparison disagrees')
  t.ok(compareCatalogOrder('a', 'a b') < 0)
  t.is(compareCatalogOrder('x', 'x'), 0)
})

test('compareListingOrder: the window\'s order, made total', (t) => {
  const names = ['Track 10', 'track 2', 'Track 2', 'b', 'A', 'a', 'z10', 'z9', 'É', 'e']
  t.alike([...names].sort(compareListingOrder), ['A', 'a', 'b', 'e', 'É', 'Track 2', 'track 2', 'Track 10', 'z9', 'z10'],
    'digits as numbers, case and accent ignored, and names that order alike in catalog order')
  const reference = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  for (const a of names) for (const b of names) t.is(Math.sign(compareListingOrder(a, b)), Math.sign(reference(a, b) || compareCatalogOrder(a, b)))
  t.ok(names.every((a) => names.every((b) => a === b || compareListingOrder(a, b) !== 0)), 'no two different names order alike')
})
