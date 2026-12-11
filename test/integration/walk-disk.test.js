import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { walkDisk } from '../../src/shared/folders/walk-disk.js'
import { DEFAULT_IGNORE, shouldIgnore } from '../../src/shared/folders/path-keys.js'
import { tmpDir } from '../helpers/bare-tmp.js'
import { createLoopBudget, yieldToLoop } from '../../src/shared/core/loop-budget.js'

const tmp = () => tmpDir('mirall-walk')

test('stat-only walk returns size+mtime and never a hash', async (t) => {
  const root = tmp()
  fs.writeFileSync(path.join(root, 'a.txt'), 'aaaa')
  fs.mkdirSync(path.join(root, 'sub'))
  fs.writeFileSync(path.join(root, 'sub', 'b.txt'), 'bb')

  const { onDisk } = await walkDisk(root, [])
  t.is(onDisk.size, 2)
  const a = onDisk.get('a.txt')
  t.is(a.size, 4)
  t.ok(typeof a.mtime === 'number')
  t.absent(a.hash, 'the walk reads no file contents')
  t.ok(onDisk.has('sub/b.txt'), 'recurses, posix-joined keys')
})

test('ignore globs are honored', async (t) => {
  const root = tmp()
  fs.writeFileSync(path.join(root, 'keep.txt'), 'k')
  fs.writeFileSync(path.join(root, '.DS_Store'), 'junk')
  const { onDisk } = await walkDisk(root, ['.DS_Store'])
  t.ok(onDisk.has('keep.txt'))
  t.absent(onDisk.has('.DS_Store'))
})

test('onProgress is monotonic and ends at the file count', async (t) => {
  const root = tmp()
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(root, `f${i}.txt`), 'x'.repeat(i + 1))
  const seen = []
  const { onDisk } = await walkDisk(root, [], { onProgress: (p) => seen.push(p) })
  t.ok(seen.length >= 1)
  t.is(seen[seen.length - 1].scanned, onDisk.size)
  for (let i = 1; i < seen.length; i++) t.ok(seen[i].scanned >= seen[i - 1].scanned, 'scanned monotonic')
})

test('an aborted signal throws PREVIEW_CANCELLED', async (t) => {
  const root = tmp()
  for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(root, `f${i}.txt`), 'x')
  try {
    await walkDisk(root, [], { signal: { aborted: true } })
    t.fail('should have thrown')
  } catch (err) {
    t.is(err.code, 'PREVIEW_CANCELLED')
  }
})

// REGRESSION (FIX-WALK-ENUMERATE-BEAT: the enumeration was one `readdir(root, {recursive:true})`
// that returned nothing until the whole tree had been read. It reported no progress for its entire
// duration and the abort signal could not reach it, so the owner pass stamped nothing from
// started() until it finished — and a healthy slow enumeration on a network mount read as wedged.
// The supervisor's recovery then made it worse: abandoning the pass freed the key without stopping
// the walk, so the next reconcile enumerated the same mount a SECOND time, concurrently.)
test('REGRESSION (FIX-WALK-ENUMERATE-BEAT): the enumeration reports progress per directory', async (t) => {
  const root = tmp()
  for (const dir of ['one', 'two', 'two/deep']) fs.mkdirSync(path.join(root, ...dir.split('/')), { recursive: true })
  fs.writeFileSync(path.join(root, 'one', 'a.txt'), 'a')
  fs.writeFileSync(path.join(root, 'two', 'deep', 'b.txt'), 'b')

  const seen = []
  const { onDisk } = await walkDisk(root, [], { onProgress: (p) => seen.push(p) })
  const enumerating = seen.filter((p) => p.phase === 'enumerating')
  t.ok(enumerating.length >= 4, `one beat per directory, root included (found ${enumerating.length})`)
  t.is(onDisk.size, 2, 'and it still finds every file')
  t.ok(seen.every((p, i) => i === 0 || p.scanned >= seen[i - 1].scanned), 'scanned stays monotonic')
})

test('an abort taking effect between directories ends the enumeration', async (t) => {
  const root = tmp()
  for (let i = 0; i < 4; i++) {
    fs.mkdirSync(path.join(root, 'd' + i))
    fs.writeFileSync(path.join(root, 'd' + i, 'f.txt'), 'x')
  }
  const signal = { aborted: false }
  try {
    // Aborted from the progress hook, which is exactly where a pause or a supervisor recovery
    // reaches a pass that is still enumerating — a phase that used to be uninterruptible.
    await walkDisk(root, [], { signal, onProgress: () => { signal.aborted = true } })
    t.fail('should have thrown')
  } catch (err) {
    t.is(err.code, 'PREVIEW_CANCELLED')
  }
})

// The enumeration must never turn an unreadable directory into "these files are gone": the
// reconcile diff reads absence as a delete and writes a tombstone per file. Measured against the
// recursive readdir this replaced — it rejects with EACCES rather than skipping the subtree.
test('an unreadable directory fails the walk rather than reporting its files absent', async (t) => {
  const root = tmp()
  fs.writeFileSync(path.join(root, 'visible.txt'), 'v')
  const locked = path.join(root, 'locked')
  fs.mkdirSync(locked)
  fs.writeFileSync(path.join(locked, 'hidden.txt'), 'h')
  fs.chmodSync(locked, 0o000)
  t.teardown(() => { try { fs.chmodSync(locked, 0o755) } catch {} })

  let readable = true
  try { await fs.promises.readdir(locked, { withFileTypes: true }) } catch { readable = false }
  if (readable) {
    t.pass('running with rights that ignore the mode bits — nothing to assert')
    return
  }
  try {
    await walkDisk(root, [])
    t.fail('a subtree we cannot read must not resolve as a complete walk')
  } catch (err) {
    t.is(err.code, 'EACCES', 'it propagates, so the caller records a scan fault instead of deleting')
  }
})

function writeTree(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split('/'))
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, body)
  }
}

// A skipped descent is proven by a directory the walk COULD NOT have read: were it still descending,
// the readdir would reject and take the whole walk with it, as it does for an unreadable directory
// that is not ignored.
test('an ignored directory tree is never read', async (t) => {
  const root = tmp()
  writeTree(root, { 'keep.txt': 'k', 'node_modules/pkg/index.js': 'x' })
  const nm = path.join(root, 'node_modules')
  fs.chmodSync(nm, 0o000)
  t.teardown(() => { try { fs.chmodSync(nm, 0o755) } catch {} })

  let readable = true
  try { await fs.promises.readdir(nm, { withFileTypes: true }) } catch { readable = false }
  if (readable) {
    t.pass('running with rights that ignore the mode bits — nothing to assert')
    return
  }
  const { onDisk } = await walkDisk(root, ['node_modules/'])
  t.is(onDisk.size, 1)
  t.ok(onDisk.has('keep.txt'))
})

test('no readdir is issued at or beneath a pruned directory', async (t) => {
  const root = tmp()
  writeTree(root, {
    'src/a.js': 'a',
    'node_modules/pkg/deep/index.js': 'x',
    'node_modules/other/index.js': 'y',
    'src/node_modules/nested/index.js': 'z',
    '.git/objects/ab/cd': 'g',
  })
  const orig = fs.promises.readdir
  const seen = []
  fs.promises.readdir = (dir, opts) => { seen.push(dir); return orig(dir, opts) }
  t.teardown(() => { fs.promises.readdir = orig })

  const { onDisk } = await walkDisk(root, ['node_modules/', '.git/'])

  t.is(onDisk.size, 1, 'only the publishable file')
  t.ok(onDisk.has('src/a.js'))
  t.alike(seen.sort(), [root, path.join(root, 'src')].sort(), 'the root and the one live directory')
})

// Skipping a descent is a performance change: the published key set must stay exactly what the
// per-file matcher keeps from an un-ignored walk of the same tree.
test('pruning changes no key the ignore matcher would have kept', async (t) => {
  const root = tmp()
  writeTree(root, {
    'a.txt': '1',
    'src/index.js': '2',
    'src/build/out.js': '3',
    'rebuild/out.js': '4',
    'node_modules/pkg/index.js': '5',
    'src/node_modules/nested/x.js': '6',
    '.git/HEAD': '7',
    'docs/.git/HEAD': '8',
    'dist/app.js': '9',
    'logs/debug.log': '10',
    'cache~/held.txt': '11',
    'sub/notes.txt~': '12',
    'sub/.DS_Store': '13',
  })
  const patternSets = [
    [],
    DEFAULT_IGNORE,
    ['build/'],
    ['build/**'],
    ['**/node_modules'],
    ['**/build/**'],
    ['dist'],
    ['*~'],
    ['logs'],
    ['/dist'],
    ['src/*/out.js'],
    ['*', '!a.txt'],
    DEFAULT_IGNORE.concat(['node_modules/', '.git/', 'build/', 'dist', '*~']),
  ]
  const { onDisk: everything } = await walkDisk(root, [])
  const allKeys = [...everything.keys()].sort()

  for (const pats of patternSets) {
    const expected = allKeys.filter((k) => !shouldIgnore(k, pats))
    const { onDisk } = await walkDisk(root, pats)
    t.alike([...onDisk.keys()].sort(), expected, JSON.stringify(pats))
  }
})

// A name answers for a directory as readily as for a file, so withholding the name withholds the
// tree under it. This is the reading chokidar takes when it declines to descend, and the walk has
// to reach the same set or the two sides of a share disagree.
test('a name that is not directory-shaped still covers the tree beneath it', async (t) => {
  const root = tmp()
  writeTree(root, { 'dist/app.js': 'a', 'cache~/held.txt': 'b', 'keep.txt': 'k' })
  const { onDisk } = await walkDisk(root, ['dist', '*~'])
  t.absent(onDisk.has('dist/app.js'), 'a bare name covers the tree')
  t.absent(onDisk.has('cache~/held.txt'), 'a suffix glob covers the tree')
  t.ok(onDisk.has('keep.txt'))
})

// A directory-only glob is the one shape that separates the two: it withholds the tree and leaves
// a FILE wearing the same name publishable.
test('a directory-only glob spares a file of the same name', async (t) => {
  const root = tmp()
  writeTree(root, { 'dist/app.js': 'a', 'dist.txt': 'b', 'sub/dist': 'c', 'keep.txt': 'k' })
  const { onDisk } = await walkDisk(root, ['dist/'])
  t.absent(onDisk.has('dist/app.js'), 'the directory tree is withheld')
  t.ok(onDisk.has('sub/dist'), 'a file of that name publishes')
  t.ok(onDisk.has('dist.txt'))
  t.ok(onDisk.has('keep.txt'))
})

test('an abort still ends an enumeration that is mostly pruned', async (t) => {
  const root = tmp()
  writeTree(root, { 'node_modules/a/x.js': '1', 'one/f.txt': 'a', 'two/f.txt': 'b' })
  const signal = { aborted: false }
  try {
    await walkDisk(root, DEFAULT_IGNORE, { signal, onProgress: () => { signal.aborted = true } })
    t.fail('should have thrown')
  } catch (err) {
    t.is(err.code, 'PREVIEW_CANCELLED')
  }
})

// ── ceding the event loop ────────────────────────────────────────────────────────────────────

// A budget of 0 is spent at every checkpoint, so a walk under it cedes before every entry: the
// folder spans as many yield points as it has files, whatever the machine's speed.
function cedingBudget() {
  const budget = createLoopBudget({ budgetMs: 0 })
  const counted = { cedes: 0, spent: budget.spent, cede: async () => { counted.cedes += 1; await budget.cede() } }
  return counted
}

function manyFilesTree(root, { dirs = 6, perDir = 15 } = {}) {
  const files = {}
  for (let d = 0; d < dirs; d++) for (let f = 0; f < perDir; f++) files[`d${d}/f${f}.bin`] = 'x'.repeat(d * 10 + f + 1)
  files['top.txt'] = 'top'
  files['d0/.DS_Store'] = 'ignored'
  writeTree(root, files)
  return dirs * perDir + 1
}

const snapshot = ({ onDisk, unreadable }) => ({ onDisk: [...onDisk.entries()], unreadable: [...unreadable] })

test('a walk that cedes at every file returns exactly what an uninterrupted one returns', async (t) => {
  const root = tmp()
  const count = manyFilesTree(root)
  // Never spent, so this walk gives up the thread nowhere but at its directory reads.
  const never = { spent: () => false, cede: async () => { t.fail('an unspent budget is never ceded') } }
  const plainProgress = []
  const plain = await walkDisk(root, DEFAULT_IGNORE, { budget: never, onProgress: (p) => plainProgress.push(p) })

  const budget = cedingBudget()
  const cededProgress = []
  const ceded = await walkDisk(root, DEFAULT_IGNORE, { budget, onProgress: (p) => cededProgress.push(p) })

  t.is(plain.onDisk.size, count, 'precondition: the tree is walked in full')
  t.ok(budget.cedes >= count, `the ceding walk spans a yield point per file (${budget.cedes} cedes over ${count} files)`)
  t.alike(snapshot(ceded), snapshot(plain), 'same files, same sizes and mtimes, in the same order')
  t.alike(cededProgress, plainProgress, 'and the same progress, frame for frame')
})

test('a ceding walk still sets an unreadable file aside rather than reporting it absent', async (t) => {
  const root = tmp()
  writeTree(root, { 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' })
  const origStat = fs.statSync
  fs.statSync = (p) => { if (String(p).endsWith('b.txt')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); return origStat(p) }
  t.teardown(() => { fs.statSync = origStat })

  const { onDisk, unreadable } = await walkDisk(root, [], { budget: cedingBudget() })
  t.alike([...onDisk.keys()].sort(), ['a.txt', 'c.txt'])
  t.alike([...unreadable], ['b.txt'], 'it is listed as unreadable, so the diff cannot read it as deleted')
})

test('an abort that lands while the walk is ceded stops it before the next file', async (t) => {
  const root = tmp()
  manyFilesTree(root)
  const signal = { aborted: false }
  const budget = cedingBudget()
  const seen = []
  let scannedAtAbort = null
  const cede = budget.cede
  // The abort arrives from outside, in the turn the walk gave away — where a pause or a cancel
  // reaches a pass in production. Queued before the cede, so it runs within it.
  budget.cede = async () => {
    if (scannedAtAbort === null && seen.filter((p) => p.phase === 'scanning').length === 5) {
      setImmediate(() => { signal.aborted = true; scannedAtAbort = seen.filter((p) => p.phase === 'scanning').length })
    }
    await cede()
  }
  try {
    await walkDisk(root, DEFAULT_IGNORE, { signal, budget, onProgress: (p) => seen.push(p) })
    t.fail('should have thrown')
  } catch (err) {
    t.is(err.code, 'PREVIEW_CANCELLED')
  }
  t.is(scannedAtAbort, 5, 'precondition: the abort landed mid-scan, during a cede')
  t.is(seen.filter((p) => p.phase === 'scanning').length, 5, 'no file was read after the abort')
})

test('the event loop gets turns during a walk', async (t) => {
  const root = tmp()
  const count = manyFilesTree(root)
  let turns = 0
  let walking = true
  // A chain of macrotasks beside the walk: each link runs only when the walk has let go of the thread.
  const spin = async () => { while (walking) { await yieldToLoop(); turns += 1 } }
  const spinning = spin()
  const turnsAtScan = []
  await walkDisk(root, DEFAULT_IGNORE, { budget: cedingBudget(), onProgress: (p) => { if (p.phase === 'scanning') turnsAtScan.push(turns) } })
  walking = false
  await spinning
  t.is(turnsAtScan.length, count)
  const during = turnsAtScan[turnsAtScan.length - 1] - turnsAtScan[0]
  t.ok(during >= count / 4, `other work ran between the first file and the last (${during} turns over ${count} files)`)
})

test('one directory holding the whole tree is enumerated with the loop ceded inside it', async (t) => {
  const root = tmp()
  const files = {}
  for (let f = 0; f < 60; f++) files[`f${String(f).padStart(2, '0')}.bin`] = 'x'
  writeTree(root, files)
  const budget = cedingBudget()
  let cedesWhileEnumerating = 0
  const { onDisk } = await walkDisk(root, [], { budget, onProgress: (p) => { if (p.phase === 'enumerating' && p.scanned === 0) cedesWhileEnumerating = budget.cedes } })
  t.is(onDisk.size, 60)
  t.ok(cedesWhileEnumerating >= 60, `the flat directory's entries are a yield point each (${cedesWhileEnumerating})`)
})

// A link is counted for itself and never followed: what it points at can lie outside the folder.
// Windows needs a privilege to make a link, so the link cases run where one can be made.
function linkOrSkip(t, target, at, type) {
  try { fs.symlinkSync(target, at, type); return true } catch (err) { t.comment('no link on this system: ' + err.code); return false }
}

test('a link to a file and a link to a folder are left out, counted and not followed', async (t) => {
  const outside = tmp()
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside the share')
  fs.mkdirSync(path.join(outside, 'tree'))
  fs.writeFileSync(path.join(outside, 'tree', 'deep.txt'), 'x')
  const root = tmp()
  fs.writeFileSync(path.join(root, 'kept.txt'), 'k')
  if (!linkOrSkip(t, path.join(outside, 'secret.txt'), path.join(root, 'to-file'), 'file')) return
  if (!linkOrSkip(t, path.join(outside, 'tree'), path.join(root, 'to-folder'), 'dir')) return

  const { onDisk, leftOut } = await walkDisk(root, [])
  t.alike([...onDisk.keys()], ['kept.txt'], 'only the regular file is on the share\'s side')
  t.alike(leftOut, { links: 2, special: 0, unreadable: 0, names: 0 }, 'each link counts once, whatever lies behind it')
})

test('a link the ignore rules withhold is not counted as left out', async (t) => {
  const root = tmp()
  fs.writeFileSync(path.join(root, 'kept.txt'), 'k')
  if (!linkOrSkip(t, path.join(root, 'kept.txt'), path.join(root, 'skip.lnk'), 'file')) return
  const { leftOut } = await walkDisk(root, ['*.lnk'])
  t.is(leftOut.links, 0)
})

test('a name no share can carry is left out and counted, not walked as a file', { skip: path.sep === '\\' }, async (t) => {
  const root = tmp()
  fs.writeFileSync(path.join(root, 'fine.txt'), 'f')
  fs.writeFileSync(path.join(root, 'back\\slash.txt'), 'b')
  const { onDisk, leftOut } = await walkDisk(root, [])
  t.alike([...onDisk.keys()], ['fine.txt'])
  t.alike(leftOut, { links: 0, special: 0, unreadable: 0, names: 1 })
})

test('a folder shared whole leaves nothing out', async (t) => {
  const root = tmp()
  fs.writeFileSync(path.join(root, 'a.txt'), 'a')
  const { leftOut } = await walkDisk(root, DEFAULT_IGNORE)
  t.alike(leftOut, { links: 0, special: 0, unreadable: 0, names: 0 })
})
