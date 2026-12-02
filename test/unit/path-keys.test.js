import test from 'brittle'
import path from 'node:path'
import {
  relToDriveKey, driveKeyToSegments,
  stripLongPathPrefix, isAbsoluteDriveKey, relKeyEscapes,
  pathsOverlap, pathContains, overlapAllowed, mountOverlapViolation,
  DEFAULT_IGNORE, shouldIgnore, shouldPruneDir,
  shouldHonorDeletions,
  splitFileName, nextFreeName, conflictCopyName,
  systemRootViolation, personalRootViolation, userSystemRootViolation, appleCloudRootViolation, isWindowsReservedName, cloudSyncRootViolation,
} from '../../src/shared/folders/path-keys.js'

// These pure helpers are the platform-divergent backbone of every file/folder
// operation (share, subfolder, move, copy, delete). They were previously trapped
// in modules that import `bare-*` (so only reachable under brittle-bare); extracted
// to `path-keys.js` they can be unit-tested directly, including Windows behaviour
// on a POSIX machine by passing an explicit `\` separator.

// ── SEV-1 #1: relPath ⇄ drive-key separator mapping ────────────────────────────
test('relToDriveKey converts the OS separator to POSIX drive-key form', (t) => {
  t.is(relToDriveKey('sub/a.txt', '/'), 'sub/a.txt', 'POSIX rel is unchanged')
  t.is(relToDriveKey('sub\\deep\\a.txt', '\\'), 'sub/deep/a.txt', 'Windows rel → POSIX key')
  t.is(relToDriveKey('a.txt', '/'), 'a.txt', 'top-level file, no separator')
  t.is(relToDriveKey('a.txt', '\\'), 'a.txt', 'top-level file on Windows')
})

test('driveKeyToSegments splits a key for path.join(root, ...segments)', (t) => {
  t.alike(driveKeyToSegments('sub/deep/a.txt'), ['sub', 'deep', 'a.txt'])
  t.alike(driveKeyToSegments('a.txt'), ['a.txt'])
})

test('rel ⇄ key round-trips on both POSIX and Windows separators', (t) => {
  for (const sep of ['/', '\\']) {
    for (const key of ['a.txt', 'sub/a.txt', 'one/two/three/file.bin']) {
      const segs = driveKeyToSegments(key)
      const rel = segs.join(sep)              // what path.join(...segs) yields per-OS
      t.is(relToDriveKey(rel, sep), key, `round-trip ${JSON.stringify(key)} via ${JSON.stringify(sep)}`)
    }
  }
})

// ── Windows long-path prefix (FIX-126) ─────────────────────────────────────────
test('stripLongPathPrefix removes the Windows device / UNC prefix, leaves the rest', (t) => {
  t.is(stripLongPathPrefix('\\\\?\\E:\\Musik\\x.mp3'), 'E:\\Musik\\x.mp3', 'drive device prefix stripped')
  t.is(stripLongPathPrefix('\\\\?\\UNC\\server\\share\\x'), '\\\\server\\share\\x', 'UNC prefix → real \\\\server\\share')
  t.is(stripLongPathPrefix('E:\\Musik\\x.mp3'), 'E:\\Musik\\x.mp3', 'unprefixed Windows path unchanged')
  t.is(stripLongPathPrefix('/home/u/x.mp3'), '/home/u/x.mp3', 'POSIX path unchanged')
  t.is(stripLongPathPrefix('sub/a.txt'), 'sub/a.txt', 'relative path unchanged')
})

test('isAbsoluteDriveKey rejects absolute / rooted keys, accepts share-relative ones', (t) => {
  for (const bad of ['', '/x', '\\x', 'E:/Musik/x', 'e:/x', '//?/E:/Musik/x', '\\\\?\\E:\\x']) {
    t.ok(isAbsoluteDriveKey(bad), `rejects ${JSON.stringify(bad)}`)
  }
  for (const ok of ['a.txt', 'sub/a.txt', 'one/two/file.bin', '[CLV002]/05.mp3']) {
    t.absent(isAbsoluteDriveKey(ok), `accepts ${JSON.stringify(ok)}`)
  }
})

// REGRESSION (FIX-126): a Windows owned-folder shared `E:\Musik\Clivage Music`.
// Under Bare, recursive readdir returned a `\\?\E:\…`-prefixed file path while the
// stored mount root had no prefix. `path.relative(root, abs)` between the `E:\`
// drive and the `\\?\E:\` device namespace returns the absolute target verbatim,
// so the drive key became the leaked `//?/E:/Musik/…` absolute path seen in the
// folder view (and reveal then failed). Reproduced here with Node's win32 path
// engine so it runs on any OS.
test('REGRESSION (FIX-126): `\\\\?\\` prefix mismatch no longer corrupts the drive key', (t) => {
  const root = 'E:\\Musik\\Clivage Music'                                 // stored mount, no prefix
  const abs = '\\\\?\\E:\\Musik\\Clivage Music\\[CLV002]\\05_Use It.mp3'   // bare-fs parentPath, prefixed

  // The bug, documented: relative across mismatched roots yields the absolute path.
  const buggy = relToDriveKey(path.win32.relative(root, abs), '\\')
  t.is(buggy, '//?/E:/Musik/Clivage Music/[CLV002]/05_Use It.mp3', 'unfixed path.relative leaks the absolute key')
  t.ok(isAbsoluteDriveKey(buggy), 'the leaked key is detectably absolute')

  // The fix: normalize both sides into one namespace first → clean relative key.
  const fixed = relToDriveKey(
    path.win32.relative(stripLongPathPrefix(root), stripLongPathPrefix(abs)),
    '\\',
  )
  t.is(fixed, '[CLV002]/05_Use It.mp3', 'stripping the prefix restores the in-share relative key')
  t.absent(isAbsoluteDriveKey(fixed), 'the fixed key passes the absolute-key guard')
})

// ── SEV-1 #3: mount overlap ────────────────────────────────────────────────────
test('pathsOverlap detects equal / ancestor / descendant, not a shared-prefix sibling', (t) => {
  t.ok(pathsOverlap('/a/b', '/a/b', '/'), 'equal')
  t.ok(pathsOverlap('/a', '/a/b', '/'), 'a is ancestor of b')
  t.ok(pathsOverlap('/a/b/c', '/a/b', '/'), 'descendant of b')
  t.absent(pathsOverlap('/a/b', '/a/bc', '/'), 'sibling sharing a name prefix does NOT overlap')
  t.absent(pathsOverlap('/a/b', '/x/y', '/'), 'unrelated')
})

test('pathContains matches self and descendants, not a name-prefix sibling', (t) => {
  t.ok(pathContains('/a/b', '/a/b', '/'), 'a path contains itself')
  t.ok(pathContains('/a/b', '/a/b/c.txt', '/'), 'direct child')
  t.ok(pathContains('/a/b', '/a/b/c/d.txt', '/'), 'nested descendant')
  t.absent(pathContains('/a/b', '/a/bc.txt', '/'), 'sibling sharing a name prefix is NOT contained')
  t.absent(pathContains('/a/b/c', '/a/b', '/'), 'parent is not inside its child')
  t.absent(pathContains('/a/b', '/x/y', '/'), 'unrelated')
})

test('pathContains tolerates trailing separators on the parent', (t) => {
  t.ok(pathContains('/a/b/', '/a/b/c.txt', '/'), 'one trailing separator')
  t.ok(pathContains('/a/b//', '/a/b', '/'), 'several trailing separators still match self')
  t.ok(pathContains('/', '/a.txt', '/'), 'root is never stripped away')
})

test('pathContains folds case only when asked', (t) => {
  t.absent(pathContains('/Users/o/Downloads', '/users/o/downloads/f.txt', '/'), 'case-sensitive by default')
  t.ok(pathContains('/Users/o/Downloads', '/users/o/downloads/f.txt', '/', true), 'folded on request')
  t.ok(pathContains('C:\\Users\\o\\Downloads', 'C:\\users\\o\\downloads\\f.txt', '\\', true), 'folded on Windows')
  t.absent(pathContains('C:\\Users\\o\\Down', 'C:\\Users\\o\\Downloads\\f.txt', '\\', true), 'name-prefix sibling stays out when folded')
})

test('pathContains treats empty inputs as no match', (t) => {
  t.absent(pathContains('', '/a', '/'))
  t.absent(pathContains('/a', '', '/'))
  t.absent(pathContains(null, '/a', '/'))
  t.absent(pathContains('/a', undefined, '/'))
})

// Download-folder validation needs the folded form on darwin/win32; the mount-overlap
// callers keep the exact one. One helper serves both rather than a second near-copy.
test('pathsOverlap passes its fold flag through in both directions', (t) => {
  t.absent(pathsOverlap('/a/B', '/a/b/c', '/'), 'exact by default')
  t.ok(pathsOverlap('/a/B', '/a/b/c', '/', true), 'folded: ancestor')
  t.ok(pathsOverlap('/a/b/c', '/A/B', '/', true), 'folded: descendant')
  t.absent(pathsOverlap('/a/b', '/a/bc', '/', true), 'folding never defeats the separator boundary')
})

test('pathsOverlap honours the Windows separator', (t) => {
  t.ok(pathsOverlap('C:\\Users\\me', 'C:\\Users\\me\\Docs', '\\'), 'ancestor on Windows')
  t.absent(pathsOverlap('C:\\Users\\me', 'C:\\Users\\meeting', '\\'), 'name-prefix sibling on Windows')
})

// ── mount overlap POLICY (overlapAllowed) ──────────────────────────────────────
test('overlapAllowed permits an exactly-equal path only between two owned folders', (t) => {
  t.ok(overlapAllowed('/a/b', 'owned-folder', '/a/b', 'owned-folder'),
    'equal path, owned↔owned → allowed (same folder, two spaces)')
  t.absent(overlapAllowed('/a/b', 'owned-folder', '/a/b', 'foreign-folder'),
    'equal path but a mirror is involved → blocked (mirror writes to disk)')
  t.absent(overlapAllowed('/a/b', 'foreign-folder', '/a/b', 'owned-folder'),
    'equal path, new mirror over an owned source → blocked (feedback loop)')
  t.absent(overlapAllowed('/a/b', 'foreign-folder', '/a/b', 'foreign-folder'),
    'two mirrors on one path → blocked (double-write)')
})

test('overlapAllowed never permits nesting, even owned↔owned', (t) => {
  t.absent(overlapAllowed('/a/b', 'owned-folder', '/a', 'owned-folder'),
    'child vs parent is not equal → not allowed')
  t.absent(overlapAllowed('/a', 'owned-folder', '/a/b', 'owned-folder'),
    'parent vs child is not equal → not allowed')
})

// ── SEV-2 #4: collision-free download/copy naming ──────────────────────────────
test('splitFileName mirrors path.extname for leaf names', (t) => {
  t.alike(splitFileName('report.txt'), { base: 'report', ext: '.txt' })
  t.alike(splitFileName('archive.tar.gz'), { base: 'archive.tar', ext: '.gz' }, 'extension is the last dot only')
  t.alike(splitFileName('LICENSE'), { base: 'LICENSE', ext: '' }, 'no dot → no extension')
  t.alike(splitFileName('.bashrc'), { base: '.bashrc', ext: '' }, 'leading-dot dotfile → no extension')
  t.alike(splitFileName('file.'), { base: 'file', ext: '.' }, 'trailing dot')
})

test('nextFreeName returns the name unchanged when nothing is taken', (t) => {
  t.is(nextFreeName('report.txt', () => false), 'report.txt')
})

test('nextFreeName walks " (n)" before the extension until a free name is found', (t) => {
  const taken = new Set(['report.txt', 'report (1).txt', 'report (2).txt'])
  t.is(nextFreeName('report.txt', (n) => taken.has(n)), 'report (3).txt')
})

test('nextFreeName suffixes extension-less names correctly', (t) => {
  const taken = new Set(['LICENSE'])
  t.is(nextFreeName('LICENSE', (n) => taken.has(n)), 'LICENSE (1)')
})

test('nextFreeName treats an in-flight partial as taken (injected probe)', (t) => {
  // Mirrors resolveDest: a name is taken if either the file OR its partial exists.
  const onDisk = new Set(['big.iso.mirall.part'])
  const isTaken = (n) => onDisk.has(n) || onDisk.has(n + '.mirall.part')
  t.is(nextFreeName('big.iso', isTaken), 'big (1).iso', 'avoids colliding with an in-progress download')
})

// ── SEV-2 #5: mirror deletion safety ───────────────────────────────────────────
test('shouldHonorDeletions: only when owner online AND listing non-empty AND read to completion', (t) => {
  t.ok(shouldHonorDeletions({ ownerOnline: true, driveCount: 3, listingComplete: true }), 'online + non-empty + complete → honor')
  t.absent(shouldHonorDeletions({ ownerOnline: true, driveCount: 0, listingComplete: true }), 'empty listing → suspect, do not delete')
  t.absent(shouldHonorDeletions({ ownerOnline: false, driveCount: 3, listingComplete: true }), 'owner offline → stale, do not delete')
  t.absent(shouldHonorDeletions({ ownerOnline: false, driveCount: 0, listingComplete: true }), 'offline + empty → do not delete')
})

// FIX-359: a partial (timed-out) drain returns a non-empty listing that is NOT authoritative.
// The full regression story lives in test/integration/foreign-del-guard.test.js.
test('FIX-359: a truncated-but-non-empty listing must NOT authorize deletions', (t) => {
  t.absent(shouldHonorDeletions({ ownerOnline: true, driveCount: 4200, listingComplete: false }), 'partial drain → do NOT delete')
})

// ── SEV-2 #6: ignore-glob matcher ──────────────────────────────────────────────
test('shouldIgnore: exact basename anywhere in the tree', (t) => {
  t.ok(shouldIgnore('.DS_Store', DEFAULT_IGNORE))
  t.ok(shouldIgnore('sub/deep/.DS_Store', DEFAULT_IGNORE), 'matches by basename in a subfolder')
  t.ok(shouldIgnore('Thumbs.db', DEFAULT_IGNORE))
})

test('shouldIgnore: suffix globs match the end, not a prefix', (t) => {
  t.ok(shouldIgnore('big.iso.mirall.part', DEFAULT_IGNORE))
  t.ok(shouldIgnore('a/b/download.mirall.part', DEFAULT_IGNORE), 'in a subfolder')
  t.ok(shouldIgnore('notes.txt~', ['*~']))
  t.absent(shouldIgnore('part.txt', DEFAULT_IGNORE), 'prefix, not suffix → not ignored')
  // Only OUR token is excluded. A bare `*.part` glob would silently drop a third-party
  // in-progress download — or any legitimately named file — out of an owned folder.
  t.absent(shouldIgnore('big.iso.part', DEFAULT_IGNORE), "another app's .part is publishable")
  t.absent(shouldIgnore('big.iso.partial', DEFAULT_IGNORE), "another app's .partial is publishable")
})

// The default list is three pieces of litter, and every one of them is a name the user did not
// create. A folder's own contents — including a repository and its dependencies — publish.
test('DEFAULT_IGNORE withholds OS litter and our own partials, nothing else', (t) => {
  t.alike(DEFAULT_IGNORE, ['.DS_Store', 'Thumbs.db', '*.mirall.part'])
  t.absent(shouldIgnore('.git/config', DEFAULT_IGNORE), 'a repository publishes')
  t.absent(shouldIgnore('sub/.git/HEAD', DEFAULT_IGNORE), 'a nested repository publishes')
  t.absent(shouldIgnore('node_modules/pkg/index.js', DEFAULT_IGNORE), 'dependencies publish')
  t.absent(shouldIgnore('notes.txt~', DEFAULT_IGNORE), 'an editor backup publishes')
})

test('shouldIgnore: a directory glob covers the directory and everything under it', (t) => {
  const patterns = ['.git/', 'node_modules/']
  t.ok(shouldIgnore('.git/config', patterns))
  t.ok(shouldIgnore('node_modules/pkg/deep/index.js', patterns), 'deeply nested')
  t.ok(shouldIgnore('src/vendor/node_modules/pkg/index.js', patterns), 'a nested directory of that name')
  t.absent(shouldIgnore('src/.gitignore', patterns), '.gitignore is not .git')
  t.absent(shouldIgnore('my-node_modules-notes.md', patterns))
})

// ── one ignore matcher for the watcher and the reconcile ───────────────────────
// The owned-folder watcher (Electron main) and the periodic reconcile (the Bare worker's disk
// walk) must answer the same question the same way, or a file one of them withholds the other
// publishes. chokidar asks about a directory and skips its whole subtree on a yes; the walk asks
// per file. Both readings have to agree.
test('REGRESSION (FIX-221: watcher and reconcile disagree on ignore-glob semantics)', (t) => {
  t.ok(shouldIgnore('build/main.js', ['build/']), 'root-level content of the ignored dir')
  t.ok(shouldIgnore('src/build/x.js', ['build/']), 'content of a NESTED ignored dir')
  t.ok(shouldPruneDir('src/build', ['build/']), 'the nested dir itself')
  t.ok(shouldPruneDir('build', ['build/']), 'the dir itself at the root')

  // A bare name names a directory as readily as a file, so it withholds the subtree too — which
  // is the reading chokidar takes when it declines to descend.
  t.ok(shouldIgnore('dist', ['dist']), 'at the root')
  t.ok(shouldIgnore('a/b/dist', ['dist']), 'anywhere in the tree')
  t.ok(shouldIgnore('dist/app.js', ['dist']), 'and its contents')
  t.ok(shouldPruneDir('dist', ['dist']), 'so the descent is skipped')

  // A directory-only glob still declines a FILE of that name.
  t.absent(shouldIgnore('build', ['build/']), 'a file named like the directory publishes')

  t.absent(shouldIgnore('src/.gitignore', ['.git/']))
  t.absent(shouldIgnore('rebuild/x.js', ['build/']), 'a name-suffix sibling directory')
})

// The gitignore spelling of "anywhere in the tree". It reaches the matcher from a share's
// configuration, so a pattern that matches nothing withholds nothing — silently.
test('REGRESSION (FIX-245: a `**/` pattern matches nothing)', (t) => {
  t.ok(shouldIgnore('node_modules', ['**/node_modules']), 'the dir at the root')
  t.ok(shouldIgnore('a/node_modules', ['**/node_modules']), 'the dir nested')
  t.ok(shouldIgnore('node_modules/pkg/index.js', ['**/node_modules']), 'content at the root')
  t.ok(shouldIgnore('a/b/node_modules/pkg/index.js', ['**/node_modules']), 'content nested')

  t.ok(shouldIgnore('debug.log', ['**/*.log']), 'a suffix glob at the root')
  t.ok(shouldIgnore('a/b/debug.log', ['**/*.log']), 'a suffix glob nested')

  t.ok(shouldIgnore('debug.log', ['*.log']), 'a bare suffix glob at the root')
  t.ok(shouldIgnore('a/b/debug.log', ['*.log']), 'a bare suffix glob nested')

  // Look-alikes stay publishable: the prefix widens where a name may sit, not what it matches.
  t.absent(shouldIgnore('my-node_modules-notes.md', ['**/node_modules']))
  t.absent(shouldIgnore('a/node_modules-old/x.js', ['**/node_modules']))
  t.absent(shouldIgnore('a/log/x.txt', ['**/*.log']))

  // A `**/` prefix on a pattern that already carries its own semantics keeps them.
  t.ok(shouldIgnore('src/build/x.js', ['**/build/**']))
  t.absent(shouldIgnore('rebuild/x.js', ['**/build/**']))
})

// Every one of these is an ordinary spelling from a .gitignore, and every one of them answered
// for no path at all. A confidentiality control that cannot read its own vocabulary fails open.
test('shouldIgnore: the gitignore vocabulary answers, it does not go quiet', (t) => {
  t.ok(shouldIgnore('tmp/a.txt', ['tmp/']), 'a trailing slash names a directory')
  t.ok(shouldIgnore('src/tmp/a.txt', ['tmp/']), 'anywhere in the tree')
  t.absent(shouldIgnore('tmp.txt', ['tmp/']), 'and not a file that merely starts with it')

  t.ok(shouldIgnore('src/a/tmp', ['src/*/tmp']), 'an interior star spans one segment')
  t.absent(shouldIgnore('src/a/b/tmp', ['src/*/tmp']), 'and only one')

  t.ok(shouldIgnore('file1.txt', ['file?.txt']), 'a single-character wildcard')
  t.absent(shouldIgnore('file12.txt', ['file?.txt']))

  t.ok(shouldIgnore('x.o', ['*.[oa]']), 'a character class')
  t.ok(shouldIgnore('x.a', ['*.[oa]']))
  t.absent(shouldIgnore('x.c', ['*.[oa]']))

  t.ok(shouldIgnore('root.txt', ['/root.txt']), 'a leading slash anchors to the mount root')
  t.absent(shouldIgnore('sub/root.txt', ['/root.txt']))

  t.ok(shouldIgnore('secret.pdf', ['*', '!keep.txt']), 'a negation re-includes')
  t.absent(shouldIgnore('keep.txt', ['*', '!keep.txt']))
})

// The list is persisted with the mount, so a value that cannot be a pattern would raise on every
// scan and every watcher start, for the life of the share.
test('shouldIgnore: a pattern that is not a string withholds nothing and raises nothing', (t) => {
  t.ok(shouldIgnore('a.txt', [123, null, undefined, {}, '*.txt']), 'the usable pattern still answers')
  t.absent(shouldIgnore('a.md', [123, null, undefined, {}, '*.txt']))
  t.absent(shouldIgnore('a.txt', [123, null]), 'a list with no usable pattern withholds nothing')
})

// `ignores` rejects a path outside its domain rather than answering false, and this predicate runs
// inside chokidar's ignore callback, where a throw takes the watcher down with it.
test('shouldIgnore: a path the matcher cannot judge is published, not thrown on', (t) => {
  t.absent(shouldIgnore('', DEFAULT_IGNORE), 'empty')
  t.absent(shouldIgnore('/abs/.DS_Store', DEFAULT_IGNORE), 'absolute')
  t.absent(shouldIgnore('../.DS_Store', DEFAULT_IGNORE), 'escaping the mount')
  t.absent(shouldPruneDir('../x', DEFAULT_IGNORE), 'and the same for the prune probe')
  t.absent(shouldPruneDir(null, DEFAULT_IGNORE), 'including one that is not a path at all')
})

test('shouldPruneDir: a glob that names a directory prunes the descent', (t) => {
  const patterns = ['.git/', 'node_modules/']
  t.ok(shouldPruneDir('node_modules', patterns), 'at the root')
  t.ok(shouldPruneDir('src/vendor/node_modules', patterns), 'nested')
  t.ok(shouldPruneDir('.git', patterns))
  t.ok(shouldPruneDir('sub/.git', patterns), 'a nested repository')
  t.ok(shouldPruneDir('build', ['build/']))
  t.ok(shouldPruneDir('a/b', ['a/b/']), 'a multi-segment path')
  t.ok(shouldPruneDir('node_modules', ['**/node_modules']))
  t.ok(shouldPruneDir('a/node_modules', ['**/node_modules']))
  t.ok(shouldPruneDir('a/logs.log', ['**/*.log']), 'a segment glob matches a directory name')
  t.ok(shouldPruneDir('src/build', ['**/build/']))
  t.ok(shouldPruneDir('dist', ['dist']), 'a bare name names a directory too')

  t.ok(shouldPruneDir('builder', ['build*/']), 'a prefix glob reaches every name it spans')
  t.absent(shouldPruneDir('cache', ['build*/']), 'and no name it does not')
  t.absent(shouldPruneDir('rebuild', ['build/']), 'a name-suffix sibling')
  t.absent(shouldPruneDir('my-node_modules-notes', patterns))
  t.absent(shouldPruneDir('node_modules', []))
  t.absent(shouldPruneDir('node_modules', undefined))
})

// A directory-only glob is the one shape that separates the two probes: it answers for the
// directory the walk declines to enter, and declines a file wearing the same name.
test('shouldPruneDir: a directory-only glob prunes the directory and spares the file', (t) => {
  t.ok(shouldPruneDir('src/build', ['build/']), 'the directory prunes')
  t.ok(shouldIgnore('src/build/x.js', ['build/']), 'so its contents are withheld')
  t.absent(shouldIgnore('src/build', ['build/']), 'a file of that name is published')
})

// One alphabet, every pattern shape the vocabulary carries, every path up to three segments.
// Generated rather than listed so a shape nobody thought of is still covered: the two probes have
// to stay reconcilable across the whole grammar, not just the spellings someone wrote a case for.
// A new shape means a new spelling in SHAPES or PAIR_SHAPES.
const PRUNE_SEGMENTS = ['a', 'b', 'node_modules', '.git', 'build', 'dist', 'x~', 'a.log', 'gen', 'src']
const PRUNE_SHAPES = [
  (s) => s, (s) => s + '/', (s) => s + '/**', (s) => '**/' + s, (s) => '**/' + s + '/**',
  (s) => '*' + s, (s) => s + '*', (s) => '/' + s,
]
const PRUNE_PAIR_SHAPES = [
  (a, b) => `${a}/${b}`, (a, b) => `${a}/${b}/**`,
  (a, b) => `**/${a}/${b}`, (a, b) => `**/${a}/${b}/**`,
]

function pruneCorpus() {
  const dirs = []
  const tails = []
  for (const s1 of PRUNE_SEGMENTS) {
    dirs.push(s1)
    tails.push(s1)
    for (const s2 of PRUNE_SEGMENTS) {
      dirs.push(`${s1}/${s2}`)
      tails.push(`${s1}/${s2}`)
      for (const s3 of PRUNE_SEGMENTS) dirs.push(`${s1}/${s2}/${s3}`)
    }
  }
  const patterns = ['/**', '**/', '**/**', '**']
  for (const s of PRUNE_SEGMENTS) {
    for (const shape of PRUNE_SHAPES) patterns.push(shape(s))
    for (const t of PRUNE_SEGMENTS) for (const shape of PRUNE_PAIR_SHAPES) patterns.push(shape(s, t))
  }
  return { dirs, tails, patterns }
}

// The whole correctness argument for pruning a descent: a directory the walk skips must have had
// every path beneath it withheld anyway. Measured over the corpus rather than read off the two
// functions side by side.
test('shouldPruneDir: a pruned directory ignores its whole subtree', (t) => {
  const { dirs, tails, patterns } = pruneCorpus()
  const unsound = []
  let pruned = 0
  for (const pat of patterns) {
    for (const dir of dirs) {
      if (!shouldPruneDir(dir, [pat])) continue
      pruned += 1
      for (const tail of tails) {
        if (!shouldIgnore(`${dir}/${tail}`, [pat])) unsound.push(`${pat} prunes ${dir} but publishes ${dir}/${tail}`)
      }
    }
  }
  // Without this the two assertions above pass vacuously for a predicate that never prunes.
  t.ok(pruned > 1000, `the corpus reaches the prune path (${pruned} pruning pairs)`)
  t.is(unsound.length, 0, unsound.slice(0, 5).join('; '))
})

// The prune probe presents a path AS a directory, so it legitimately answers for a shape the
// per-file probe declines — a directory-only glob. What must never happen is the reverse: a
// descent continuing into a directory whose own entry is already withheld, which would hand the
// walk files it then has to discard one at a time.
test('shouldPruneDir: nothing the per-file probe withholds is descended into', (t) => {
  const { dirs, patterns } = pruneCorpus()
  const leaks = []
  for (const pat of patterns) {
    for (const dir of dirs) {
      if (shouldIgnore(dir, [pat]) && !shouldPruneDir(dir, [pat])) leaks.push(`${pat} / ${dir}`)
    }
  }
  t.is(leaks.length, 0, leaks.slice(0, 5).join('; '))
})

test('shouldPruneDir: any member of the set may prune', (t) => {
  t.ok(shouldPruneDir('node_modules', ['dist', 'node_modules/']))
  t.ok(shouldPruneDir('node_modules', DEFAULT_IGNORE.concat(['node_modules/'])))
  t.absent(shouldPruneDir('vendor', ['dist', '*~']))
})

test('shouldIgnore: ordinary files pass; empty/missing patterns ignore nothing', (t) => {
  t.absent(shouldIgnore('docs/readme.md', DEFAULT_IGNORE))
  t.absent(shouldIgnore('.DS_Store', []))
  t.absent(shouldIgnore('.DS_Store', undefined))
})

// ── SEV-3 #7: mount path name rules ────────────────────────────────────────────
test('systemRootViolation returns the offending root per platform', (t) => {
  t.is(systemRootViolation('/usr/local/share', 'darwin', '/'), '/usr', 'macOS system root')
  t.is(systemRootViolation('/etc/hosts', 'linux', '/'), '/etc', 'linux system root')
  t.is(systemRootViolation('C:\\Windows\\System32', 'win32', '\\'), 'C:\\Windows', 'windows system root')
  t.is(systemRootViolation('/Users/me/Docs', 'darwin', '/'), null, 'a home path is allowed')
  t.is(systemRootViolation('/usrfoo/x', 'darwin', '/'), null, 'name-prefix sibling of /usr is allowed')
  t.is(systemRootViolation('/Applications/Foo.app', 'darwin', '/'), '/Applications', 'macOS application root')
})

test('systemRootViolation folds case only when asked (case-insensitive filesystems)', (t) => {
  t.is(systemRootViolation('/applications/x', 'darwin', '/', true), '/Applications', 'darwin: lower-case matches')
  t.is(systemRootViolation('/applications/x', 'darwin', '/', false), null, 'case-sensitive: no match')
  t.is(systemRootViolation('c:\\windows\\system32', 'win32', '\\', true), 'C:\\Windows', 'win32: drive and name fold')
  t.is(systemRootViolation('C:\\Documents and Settings\\me\\AppData', 'win32', '\\'), 'C:\\Documents and Settings', 'win32: legacy profile junction')
})

// ── MIR-51: per-user roots the OS, a shell or a login manager runs from ─────────
const noEnv = () => undefined

function envOf(map) {
  return (name) => map[name]
}

const USER_SYSTEM_CASES = [
  {
    platform: 'darwin', home: '/Users/me', sep: '/', env: {},
    rejected: [
      ['/Users/me/Library', '/Users/me/Library'],
      ['/Users/me/Library/LaunchAgents', '/Users/me/Library'],
      ['/Users/me/Applications/X.app', '/Users/me/Applications'],
      ['/Users/me/.ssh', '/Users/me/.ssh'],
      ['/Users/me/.config/autostart', '/Users/me/.config'],
      ['/Users/me/.zshrc.d', '/Users/me/.zshrc.d'],
    ],
  },
  {
    platform: 'win32', home: 'C:\\Users\\me', sep: '\\',
    env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', ProgramData: 'D:\\ProgramData' },
    rejected: [
      ['C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup', 'C:\\Users\\me\\AppData'],
      ['C:\\Users\\me\\AppData\\Local\\x', 'C:\\Users\\me\\AppData'],
      ['C:\\Users\\me\\Start Menu', 'C:\\Users\\me\\Start Menu'],
      ['C:\\Users\\me\\Application Data\\Microsoft\\Windows\\Start Menu', 'C:\\Users\\me\\Application Data'],
      ['C:\\Users\\me\\Local Settings\\x', 'C:\\Users\\me\\Local Settings'],
      ['C:\\Users\\me\\Documents\\WindowsPowerShell', 'C:\\Users\\me\\Documents\\WindowsPowerShell'],
      ['C:\\Users\\me\\Documents\\PowerShell\\Modules', 'C:\\Users\\me\\Documents\\PowerShell'],
      ['D:\\ProgramData\\Microsoft\\Windows\\Start Menu', 'D:\\ProgramData'],
      ['C:\\Users\\me\\.ssh', 'C:\\Users\\me\\.ssh'],
    ],
  },
  {
    platform: 'linux', home: '/home/me', sep: '/', env: { XDG_CONFIG_HOME: '/data/cfg' },
    rejected: [
      ['/home/me/.config/autostart', '/home/me/.config'],
      ['/home/me/.local/share', '/home/me/.local'],
      ['/home/me/.ssh', '/home/me/.ssh'],
      ['/data/cfg/autostart', '/data/cfg'],
    ],
  },
]

test('REGRESSION (MIR-51): user system roots and their children are rejected, per platform', (t) => {
  for (const { platform, home, sep, env, rejected } of USER_SYSTEM_CASES) {
    for (const [target, root] of rejected) {
      t.is(userSystemRootViolation(target, { platform, home, sep, getEnv: envOf(env) }), root, `${platform}: ${target}`)
    }
  }
})

test('userSystemRootViolation leaves ordinary folders under home alone', (t) => {
  const opts = { platform: 'darwin', home: '/Users/me', sep: '/', getEnv: noEnv }
  for (const allowed of ['/Users/me/Projects', '/Users/me/Libraryx', '/Users/me/projects.v2', '/Users/me/Projects/.git', '/srv/.hidden', '/Users/me']) {
    t.is(userSystemRootViolation(allowed, opts), null, allowed)
  }
  t.is(userSystemRootViolation('C:\\Users\\me\\Documents\\Projects', { platform: 'win32', home: 'C:\\Users\\me', sep: '\\', getEnv: noEnv }), null, 'win32 Documents subfolder')
  t.is(userSystemRootViolation('C:\\Users\\me\\Projects', { platform: 'win32', home: 'C:\\Users\\me', sep: '\\', getEnv: noEnv }), null, 'win32 sibling')
  t.is(userSystemRootViolation('/home/me/Projects', { platform: 'linux', home: '/home/me', sep: '/', getEnv: noEnv }), null, 'linux sibling')
})

test('userSystemRootViolation folds case only when asked (case-insensitive filesystems)', (t) => {
  const darwin = { platform: 'darwin', home: '/Users/me', sep: '/', getEnv: noEnv }
  t.is(userSystemRootViolation('/users/me/library/launchagents', { ...darwin, fold: true }), '/Users/me/Library', 'darwin: folded')
  t.is(userSystemRootViolation('/users/me/library/launchagents', darwin), null, 'case-sensitive: no match')
  const win = { platform: 'win32', home: 'C:\\Users\\me', sep: '\\', getEnv: envOf({ APPDATA: 'E:\\Roaming' }), fold: true }
  t.is(userSystemRootViolation('e:\\roaming\\x', win), 'E:\\Roaming', 'win32: a relocated APPDATA folds too')
})

test('userSystemRootViolation: an unset, empty or relative env var adds no root; no home disables the home rules', (t) => {
  const linux = (env) => ({ platform: 'linux', home: '/home/me', sep: '/', getEnv: envOf(env) })
  t.is(userSystemRootViolation('/data/x', linux({})), null, 'unset')
  t.is(userSystemRootViolation('/data/x', linux({ XDG_DATA_HOME: '' })), null, 'empty')
  t.is(userSystemRootViolation('/home/me/cfg/x', linux({ XDG_CONFIG_HOME: 'cfg' })), null, 'relative')
  const homeless = { platform: 'linux', home: '', sep: '/', getEnv: envOf({ XDG_DATA_HOME: '/data/share' }) }
  t.is(userSystemRootViolation('/data/share/x', homeless), '/data/share', 'env roots still apply without a home')
  t.is(userSystemRootViolation('/.ssh', homeless), null, 'no home → no dot-directory rule')
})

// ── MIR-10: personal-root mount guard (exact-equality, never a prefix) ──────────
test('personalRootViolation rejects only the bare personal roots, never a subfolder', (t) => {
  const home = '/Users/me'
  t.is(personalRootViolation(home, home, '/'), home, '$HOME itself is rejected')
  t.is(personalRootViolation(home + '/Desktop', home, '/'), home + '/Desktop', 'Desktop root rejected')
  t.is(personalRootViolation(home + '/Documents', home, '/'), home + '/Documents', 'Documents root rejected')
  t.is(personalRootViolation(home + '/Downloads', home, '/'), home + '/Downloads', 'Downloads root rejected')
  t.is(personalRootViolation(home + '/Documents/ProjectX', home, '/'), null, 'a subfolder is allowed')
  t.is(personalRootViolation(home + '/Pictures', home, '/'), null, 'an unlisted personal folder is allowed')
  t.is(personalRootViolation('/some/other/place', home, '/'), null, 'an unrelated path is allowed')
  t.is(personalRootViolation(home, '', '/'), null, 'no home → no violation')
})

test('personalRootViolation folds case only when asked (case-insensitive filesystems)', (t) => {
  const home = '/Users/me'
  t.is(personalRootViolation('/Users/me/documents', home, '/', false), null, 'case-sensitive: lower-case typo slips through')
  t.is(personalRootViolation('/Users/me/documents', home, '/', true), home + '/Documents', 'case-insensitive: lower-case typo matches the real root')
})

test('isWindowsReservedName matches device names ignoring extension and case', (t) => {
  t.ok(isWindowsReservedName('CON'))
  t.ok(isWindowsReservedName('con.txt'), 'reserved even with an extension')
  t.ok(isWindowsReservedName('LPT1'))
  t.absent(isWindowsReservedName('CONSOLE'), 'longer name is not reserved')
  t.absent(isWindowsReservedName('Documents'))
})

// ── SEV-3 #8: cloud-sync detection (gates a hard mount rejection) ───────────────
const posix = { platform: 'darwin', home: '/Users/me', sep: '/', getEnv: noEnv, fold: true }
const win = { platform: 'win32', home: 'C:\\Users\\me', sep: '\\', getEnv: noEnv, fold: true }

test('REGRESSION (FIX-612): a provider name inside an ordinary word is not a cloud-sync root', (t) => {
  const megan = { ...posix, home: '/Users/megan' }
  t.is(cloudSyncRootViolation('/Users/megan/projects', megan), null, 'an account named megan')
  t.is(cloudSyncRootViolation('/Users/omega/docs', { ...posix, home: '/Users/omega' }), null, 'an account named omega')
  t.is(cloudSyncRootViolation('/Users/me/sandbox/x', posix), null, 'sandbox')
  t.is(cloudSyncRootViolation('C:\\Users\\me\\Documents\\Inbox Scans', win), null, 'inbox')
  t.is(cloudSyncRootViolation('/Users/me/Xbox Clips', posix), null, 'xbox')
})

test('cloudSyncRootViolation matches each provider root as a whole path segment', (t) => {
  const cases = [
    ['/Users/me/Dropbox/shared', '/Users/me/Dropbox'],
    ['/Volumes/Ext/Dropbox (Personal)/x', '/Volumes/Ext/Dropbox (Personal)'],
    ['/Users/me/Dropbox (Acme Inc)/x', '/Users/me/Dropbox (Acme Inc)'],
    ['/Users/me/Google Drive/x', '/Users/me/Google Drive'],
    ['/Users/me/Box Sync/x', '/Users/me/Box Sync'],
    ['/Users/me/Documents/MEGAsync/x', '/Users/me/Documents/MEGAsync'],
    ['/home/me/Nextcloud/x', '/home/me/Nextcloud'],
    ['/home/me/Nextcloud2/x', '/home/me/Nextcloud2'],
    ['/Users/me/pCloud Drive/x', '/Users/me/pCloud Drive'],
    ['/Users/me/Proton Drive/x', '/Users/me/Proton Drive'],
    ['/Users/me/iCloud Drive (Archive)/x', '/Users/me/iCloud Drive (Archive)'],
  ]
  for (const [p, root] of cases) t.is(cloudSyncRootViolation(p, posix), root, p)
  t.is(cloudSyncRootViolation('C:\\Users\\me\\OneDrive\\docs', win), 'C:\\Users\\me\\OneDrive')
  t.is(cloudSyncRootViolation('C:\\Users\\me\\OneDrive - Contoso\\docs', win), 'C:\\Users\\me\\OneDrive - Contoso')
  t.is(cloudSyncRootViolation('C:\\Users\\me\\iCloudDrive\\x', win), 'C:\\Users\\me\\iCloudDrive')
  t.is(cloudSyncRootViolation('G:\\My Drive\\x', win), 'G:\\My Drive', 'Google Drive for desktop')
  t.is(cloudSyncRootViolation('C:\\Users\\me\\My Drive\\x', win), null, '`My Drive` elsewhere is an ordinary folder')
  t.is(cloudSyncRootViolation('/Users/me/projects/mirall', posix), null, 'an ordinary folder')
})

test('cloudSyncRootViolation counts Box and MEGA only directly under home', (t) => {
  t.is(cloudSyncRootViolation('/Users/me/Box/x', posix), '/Users/me/Box', 'Box Drive')
  t.is(cloudSyncRootViolation('C:\\Users\\me\\Box\\x', win), 'C:\\Users\\me\\Box', 'Box Drive on Windows')
  t.is(cloudSyncRootViolation('/Users/me/mega/x', posix), '/Users/me/mega', 'MEGA, folded')
  t.is(cloudSyncRootViolation('/Users/me/projects/box/x', posix), null, 'a project named box')
  t.is(cloudSyncRootViolation('/Volumes/MEGA/x', posix), null, 'a volume named MEGA')
  t.is(cloudSyncRootViolation('/Users/me/Box/x', { ...posix, home: '' }), null, 'no home → no home-only match')
})

test('cloudSyncRootViolation treats the OneDrive variables as roots on Windows', (t) => {
  const env = { OneDriveCommercial: 'D:\\Sync\\Work Files', OneDrive: 'relative\\path' }
  const withEnv = { ...win, getEnv: (name) => env[name] }
  t.is(cloudSyncRootViolation('D:\\Sync\\Work Files\\x', withEnv), 'D:\\Sync\\Work Files', 'a renamed, relocated root')
  t.is(cloudSyncRootViolation('d:\\sync\\work files\\x', withEnv), 'D:\\Sync\\Work Files', 'folds')
  t.is(cloudSyncRootViolation('D:\\Sync\\Other\\x', withEnv), null, 'a sibling is not inside it')
  t.is(cloudSyncRootViolation('D:\\Sync\\Work Files\\x', { ...withEnv, platform: 'linux', sep: '\\' }), null, 'Windows only')
})

test('appleCloudRootViolation anchors iCloud and File Provider roots under ~/Library', (t) => {
  const home = '/Users/me'
  t.is(appleCloudRootViolation('/Users/me/Library/Mobile Documents/com~apple~CloudDocs/x', home, '/'), '/Users/me/Library/Mobile Documents', 'iCloud Drive')
  t.is(appleCloudRootViolation('/Users/me/Library/Mobile Documents/iCloud~md~obsidian', home, '/'), '/Users/me/Library/Mobile Documents', 'an app container')
  t.is(appleCloudRootViolation('/Users/me/Library/CloudStorage/Dropbox/x', home, '/'), '/Users/me/Library/CloudStorage', 'a File Provider client')
  t.is(appleCloudRootViolation('/Users/me/Library/CloudStorage/GoogleDrive-me@example.com/x', home, '/'), '/Users/me/Library/CloudStorage', 'named by account')
  t.is(appleCloudRootViolation('/users/me/library/mobile documents/x', home, '/', true), '/Users/me/Library/Mobile Documents', 'folds when asked')
  t.is(appleCloudRootViolation('/Users/me/Work/Mobile Documents Scanner', home, '/'), null, 'the phrase elsewhere is not iCloud')
  t.is(appleCloudRootViolation('/Users/me/Work/CloudStorage/x', home, '/'), null, 'CloudStorage elsewhere is not the root')
  t.is(appleCloudRootViolation('/Users/me/Library/Mobile Documents', '', '/'), null, 'no home → no violation')
})

// ── MIR-06: materialize containment guard ──────────────────────────────────────
test('relKeyEscapes rejects traversal / absolute / empty keys, accepts clean rel keys', (t) => {
  for (const bad of [
    '', '.', '..',
    '../x', 'a/../../x', 'a/./b',
    '/abs/x', '\\unc\\x', 'E:/x', 'e:/x',
    'a//b',                       // empty segment from a double slash
    '..\\..\\x',                  // Windows backslash traversal smuggled in one segment
    'sub/..\\..\\x',
  ]) t.ok(relKeyEscapes(bad), `rejects ${JSON.stringify(bad)}`)

  for (const ok of ['a.txt', 'sub/a.txt', 'one/two/three.bin', 'My Folder/a b.txt', '[CLV002]/05.mp3']) {
    t.absent(relKeyEscapes(ok), `accepts ${JSON.stringify(ok)}`)
  }
})

// REGRESSION (FIX-NUL-PATH): a peer key holding a NUL passed the guard. The file system takes a path
// as a C string, so such a key names another file than the one it spells, or no file at all.
test('REGRESSION (FIX-NUL-PATH): relKeyEscapes rejects a key that holds a NUL', (t) => {
  for (const bad of ['evil\u0000.txt', 'a\u0000/b.txt', 'sub/\u0000', '\u0000']) {
    t.ok(relKeyEscapes(bad), `rejects ${JSON.stringify(bad)}`)
  }
})

// REGRESSION (MIR-06): the exact PoC keys that escaped the mount must be rejected,
// and a legitimate sibling in the same share must still be accepted. Fails on the
// unfixed tree (no relKeyEscapes), passes only with the containment guard.
test('REGRESSION (MIR-06): containment guard rejects the PoC traversal keys', (t) => {
  t.ok(relKeyEscapes('../../../../../../tmp/PWNED'), 'the PoC deletion key is rejected')
  t.ok(relKeyEscapes('../../../tmp/x'), 'multi-level climb rejected')
  t.ok(relKeyEscapes('../tmp/evil'), 'single-level climb rejected')
  t.absent(relKeyEscapes('real.txt'), 'a legitimate sibling key in the same share is accepted')
})

// REGRESSION (MIR-23): the same guard contains the OWNER serve path (the overlay
// backend + worker/main.js pathFromMount). A peer-supplied serve relPath that
// climbs out of the mount must be rejected before any read/hash.
test('REGRESSION (MIR-23): content-backend serve path rejects the read PoC keys', (t) => {
  t.ok(relKeyEscapes('../../../../etc/passwd'), 'the serve PoC read key is rejected')
  t.ok(relKeyEscapes('..\\..\\Windows\\System32\\drivers\\etc\\hosts'), 'Windows-separator traversal rejected')
  t.absent(relKeyEscapes('reports/q3.pdf'), 'a legitimate advertised file is accepted')
})

// ── D3: mirror deletion MAGNITUDE gate ─────────────────────────────────────────
// The three gates above ask "is this listing trustworthy?". None of them asks "is it
// PLAUSIBLE?" — a share going 1000 -> 3 files passed every one of them and unlinked 997 local
// files with no cap and no trash. A catalog that legitimately shrank by 99% is indistinguishable
// at this layer from one read against a half-replicated core, and only one of those two readings
// is recoverable.
const CAPS = { minDeletions: 8, maxDeletionRatio: 0.5 }
const gate = (over) => shouldHonorDeletions({ ownerOnline: true, driveCount: 3, listingComplete: true, ...CAPS, ...over })

test('REGRESSION (FIX-D3-1): a mass deletion is refused even when every trust gate passes', (t) => {
  t.absent(gate({ syncedCount: 1000, deletionCount: 997 }), '997 of 1000 -> implausible, withhold')
  t.absent(gate({ syncedCount: 1000, deletionCount: 600 }), '600 of 1000 -> over half, withhold')
})

test('D3: ordinary deletions are unaffected by the magnitude gate', (t) => {
  t.ok(gate({ syncedCount: 100, deletionCount: 3 }), '3 of 100 -> under the floor')
  t.ok(gate({ syncedCount: 1000, deletionCount: 400 }), '400 of 1000 -> under half')
  t.ok(gate({ syncedCount: 8, deletionCount: 8 }), 'a tiny mirror emptying is under the floor')
  t.ok(gate({ syncedCount: 0, deletionCount: 0 }), 'nothing to delete')
})

test('D3: the trust gates still dominate the magnitude gate', (t) => {
  t.absent(gate({ ownerOnline: false, syncedCount: 100, deletionCount: 1 }), 'offline outranks a plausible count')
  t.absent(gate({ listingComplete: false, syncedCount: 100, deletionCount: 1 }), 'partial drain outranks it too')
  t.absent(gate({ driveCount: 0, syncedCount: 100, deletionCount: 1 }), 'empty listing outranks it too')
})

test('D3: the gate defaults are safe when a caller supplies no counts', (t) => {
  t.ok(shouldHonorDeletions({ ownerOnline: true, driveCount: 3, listingComplete: true }),
    'an un-migrated caller keeps the old behaviour rather than silently withholding everything')
})

// D2: the name a mirrored file's local edit is moved aside to before the owner's version is
// written back over the canonical path.
test('conflictCopyName preserves the extension and steps aside on collision', (t) => {
  const free = () => false
  t.is(conflictCopyName('note.txt', free), 'note (conflicted copy).txt')
  t.is(conflictCopyName('archive.tar.gz', free), 'archive.tar (conflicted copy).gz', 'splits like path.extname')
  t.is(conflictCopyName('LICENSE', free), 'LICENSE (conflicted copy)', 'no extension, no stray dot')
  t.is(conflictCopyName('.bashrc', free), '.bashrc (conflicted copy)', 'a dotfile is a name, not an extension')

  const taken = new Set(['note (conflicted copy).txt'])
  t.is(conflictCopyName('note.txt', (n) => taken.has(n)), 'note (conflicted copy) (1).txt',
    'a second conflict does not clobber the first')
})

// ── mount overlap across existing mounts (mountOverlapViolation) ───────────────
const mounts = [
  { mountPath: '/Users/x/Share', role: 'owned-folder', shareId: 's1' },
  { mountPath: '/Users/x/Mirror', role: 'foreign-folder', shareId: 's2' },
]

test('REGRESSION (MIR-64): a case variant of a mount overlaps it on a case-folding filesystem', (t) => {
  const fold = { sep: '/', fold: true }
  t.is(mountOverlapViolation('/users/x/share/sub', 'foreign-folder', mounts, fold), '/Users/x/Share', 'folded descendant')
  t.is(mountOverlapViolation('/USERS/X', 'foreign-folder', mounts, fold), '/Users/x/Share', 'folded ancestor')
  t.is(mountOverlapViolation('/users/x/mirror', 'foreign-folder', mounts, fold), '/Users/x/Mirror', 'folded equal mirror')
  t.is(mountOverlapViolation('/users/x/share', 'owned-folder', mounts, fold), null, 'the same owned folder in another case is still allowed')
})

test('mountOverlapViolation keeps the exact answer when the filesystem does not fold', (t) => {
  const exact = { sep: '/', fold: false }
  t.is(mountOverlapViolation('/users/x/share/sub', 'foreign-folder', mounts, exact), null, 'a different case is a different folder')
  t.is(mountOverlapViolation('/Users/x/Share/sub', 'foreign-folder', mounts, exact), '/Users/x/Share', 'nesting is still refused')
  t.is(mountOverlapViolation('/Users/x/Share', 'owned-folder', mounts, exact), null, 'an equal owned↔owned path is allowed')
  t.is(mountOverlapViolation('/Users/x/Mirror/sub', 'foreign-folder', mounts, { ...exact, shareId: 's2' }), null, 'the mount being validated is skipped')
  t.is(mountOverlapViolation('/elsewhere', 'foreign-folder', mounts, exact), null, 'unrelated')
})
