import test from 'brittle'
import { directFiles, readFolderNames } from '../../src/shared/shares/catalog-page.js'
import { fileKey } from '../../src/shared/shares/catalog-keys.js'

const SHARE = 's1'

// A catalog as a sorted array: keys compare as UTF-8 bytes, like the bee.
function catalogOf(shares) {
  const enc = new TextEncoder()
  const cmp = (a, b) => Buffer.compare(enc.encode(a), enc.encode(b))
  const keys = Object.entries(shares).flatMap(([shareId, paths]) => paths.map((p) => fileKey(shareId, p))).sort(cmp)
  const opens = []
  const openRange = async function* ({ gte, lt }) {
    opens.push({ gte, lt })
    for (const key of keys) {
      if (cmp(key, gte) < 0) continue
      if (cmp(key, lt) >= 0) return
      yield { key, value: { size: 1 } }
    }
  }
  return { openRange, opens }
}

const namesOf = async (openRange, at) => {
  const out = []
  for await (const { name } of directFiles(openRange, { shareId: SHARE, ...at })) out.push(name)
  return out
}

test('directFiles: only the files directly in the folder, in catalog order', async (t) => {
  const { openRange } = catalogOf({ [SHARE]: ['b.txt', 'a.txt', 'sub/x.txt', 'sub/deep/y.txt', 'Z.txt', 'sub2/q.txt'], other: ['a.txt'] })
  t.alike(await namesOf(openRange, { dir: '' }), ['Z.txt', 'a.txt', 'b.txt'], 'capitals first, nothing from below or from another share')
  t.alike(await namesOf(openRange, { dir: 'sub' }), ['x.txt'])
  t.alike(await namesOf(openRange, { dir: 'sub/deep' }), ['y.txt'])
  t.alike(await namesOf(openRange, { dir: 'none' }), [])
})

test('directFiles: a subfolder costs one seek, however many files are below it', async (t) => {
  const below = Array.from({ length: 500 }, (_, i) => `big/f${i}`)
  const { openRange, opens } = catalogOf({ [SHARE]: ['a', ...below, 'c'] })
  t.alike(await namesOf(openRange, { dir: '' }), ['a', 'c'])
  t.is(opens.length, 2, 'one read to the subfolder, one from past it')
})

test('directFiles: names that sort around the separator are neither lost nor read twice', async (t) => {
  // '.' and ' ' sort before '/', '0' right after it.
  const paths = ['a b/x', 'a.d/x', 'a/x', 'a0', 'a', 'a.txt', 'a/y/z', 'a0/x', 'ä/x', 'ä', '\u{1F600}', '￮']
  const { openRange } = catalogOf({ [SHARE]: paths })
  t.alike(await namesOf(openRange, { dir: '' }), ['a', 'a.txt', 'a0', 'ä', '￮', '\u{1F600}'], 'code-point order, each file once')
  t.alike(await namesOf(openRange, { dir: 'a' }), ['x'])
})

test('directFiles: a folder name that is a prefix of the share id boundary stays inside its share', async (t) => {
  const { openRange } = catalogOf({ [SHARE]: ['z/x'], s10: ['a'], s2: ['a'] })
  t.alike(await namesOf(openRange, { dir: '' }), [])
  t.alike(await namesOf(openRange, { dir: 'z' }), ['x'])
})

test('readFolderNames: the live files the filter shows, and no path that escapes', async (t) => {
  const { openRange } = catalogOf({ [SHARE]: ['Docs/one.pdf', 'Docs/two.pdf', 'Docs/gone.pdf', 'Docs/sub/x', 'top'] })
  const marked = async function* (range) {
    for await (const node of openRange(range)) yield node.key.endsWith('gone.pdf') ? { ...node, value: { size: 1, deletedAt: 5 } } : node
  }
  t.alike(await readFolderNames(marked, { shareId: SHARE, dir: 'Docs', keeps: () => true }), ['one.pdf', 'two.pdf'], 'a removed file is left out')
  t.alike(await readFolderNames(marked, { shareId: SHARE, dir: 'Docs', keeps: (dir, name) => dir === 'Docs' && name !== 'one.pdf' }), ['two.pdf'])
  t.alike(await readFolderNames(marked, { shareId: SHARE, dir: '', keeps: () => true }), ['top'])
  const { openRange: odd } = catalogOf({ [SHARE]: ['..', 'ok'] })
  t.alike(await readFolderNames(odd, { shareId: SHARE, dir: '', keeps: () => true }), ['ok'])
})
