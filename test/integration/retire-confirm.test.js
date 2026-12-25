import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { freshPeer } from '../helpers/store.js'
import { setupOwnedShare, listRelPaths } from '../helpers/owned.js'
import { scaled } from '../helpers/bare-timing.js'
import { until } from '../helpers/bare-poll.js'
import { createRetireConfirm, fileExactlyPresent } from '../../src/shared/folders/disk-presence.js'
import { runPublishPass } from '../../src/shared/folders/owned-pass.js'
import { handleOwnedFsEvent, onFsEvent } from '../../src/shared/folders/owned-watcher.js'
import { stopOwnedFolder } from '../../src/shared/folders/owned-folders.js'
import { createFolderWatchers } from '../../src/worker/watchers/folder-watchers.js'
import { watchEnv } from '../../src/worker/watchers/watch-host.js'

const FILES = 60
const NFC = 'caf\u00e9.txt'
const NFD = 'cafe\u0301.txt'
const silent = { info() {}, warn() {}, error() {}, debug() {} }

const names = (dir) => fs.readdirSync(dir).sort()

function volumeFolds(dir, a, b) {
  const probe = path.join(dir, a)
  fs.writeFileSync(probe, 'x')
  const folds = fs.existsSync(path.join(dir, b))
  fs.unlinkSync(probe)
  return folds
}

// Skips where the two spellings are two files: there the old name fails the first stat.
function foldsCase(t, dir) {
  if (volumeFolds(dir, 'CaseProbe', 'caseprobe')) return true
  t.comment('case-sensitive volume: the old name is simply gone')
  return false
}

function replaceFs(t, name, fn) {
  const real = fs[name]
  fs[name] = (...args) => fn(real, ...args)
  t.teardown(() => { fs[name] = real }, { order: -1 })
}

function countListings(t) {
  const count = { n: 0 }
  replaceFs(t, 'readdirSync', (real, ...args) => { count.n += 1; return real(...args) })
  return count
}

async function sharedPhotos(t) {
  const files = Object.fromEntries(Array.from({ length: FILES }, (_, i) => [`photos/f${i}.JPG`, 'x' + i]))
  const ctx = await setupOwnedShare(t, { files })
  t.teardown(() => stopOwnedFolder(ctx.spaceId, ctx.share.id))
  await runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, [])
  const at = (...p) => path.join(ctx.mountPath, ...p)
  const renameExtensions = () => { for (let i = 0; i < FILES; i++) fs.renameSync(at('photos', `f${i}.JPG`), at('photos', `f${i}.jpg`)) }
  return { ...ctx, at, renameExtensions, pass: () => runPublishPass(ctx.spaceId, ctx.share.id, ctx.mountPath, []) }
}

test('REGRESSION (CASE-RENAME-LISTINGS: a case-only rename listed the folder once per file): a renamed folder is listed a few times', { timeout: scaled(60000) }, async (t) => {
  const s = await sharedPhotos(t)
  if (!foldsCase(t, s.mountPath)) return
  fs.renameSync(s.at('photos'), s.at('Photos'))
  const listings = countListings(t)
  const r = await s.pass()
  t.is(r.deleted, FILES, 'every old path is retired')
  t.ok(listings.n < FILES / 2, `${listings.n} listings for ${FILES} files`)
  const listed = await listRelPaths(s.share, s.spaceId)
  t.is(listed.length, FILES)
  t.ok(listed.every((p) => p.startsWith('Photos/')), 'only the name on disk is advertised')
})

test('REGRESSION (CASE-RENAME-LISTINGS): files renamed by letter case are not listed per file, from a pass or from watcher events', { timeout: scaled(60000) }, async (t) => {
  const s = await sharedPhotos(t)
  if (!foldsCase(t, s.mountPath)) return
  s.renameExtensions()
  const listings = countListings(t)
  const old = Array.from({ length: FILES }, (_, i) => `f${i}.JPG`)
  await Promise.all(old.slice(0, FILES / 2).map((n) => onFsEvent(s.spaceId, s.share.id, 'unlink', 'photos/' + n, s.at('photos', n))))
  const r = await s.pass()
  t.is(r.deleted, FILES / 2, 'the pass retires what the events did not')
  t.ok(listings.n < FILES / 2, `${listings.n} listings for ${FILES} files`)
  const listed = await listRelPaths(s.share, s.spaceId)
  t.is(listed.length, FILES)
  t.ok(listed.every((p) => p.endsWith('.jpg')), 'only the names on disk are advertised')
})

test('the real watcher: a folder renamed by letter case ends up under its new name only', { timeout: scaled(90000) }, async (t) => {
  const s = await sharedPhotos(t)
  if (!foldsCase(t, s.mountPath)) return
  const watchers = createFolderWatchers(watchEnv({ log: silent, off: false }))
  t.teardown(() => watchers.stopAll(), { order: -1 })
  watchers.start(s.share.id, s.mountPath, [], (e) => { handleOwnedFsEvent({ shareId: s.share.id, ...e }).catch(() => {}) }, () => {})
  await new Promise((resolve) => setTimeout(resolve, 2000))
  fs.renameSync(s.at('photos'), s.at('Photos'))
  const converged = await until(async () => {
    const listed = await listRelPaths(s.share, s.spaceId)
    return listed.length === FILES && listed.every((p) => p.startsWith('Photos/'))
  }, scaled(40000), { interval: 100 })
  t.ok(converged, 'the catalog follows the rename')
})

test('a folder renamed back while its files are being retired: no file asked about after that is retired', { timeout: scaled(60000) }, async (t) => {
  const s = await sharedPhotos(t)
  if (!foldsCase(t, s.mountPath)) return
  fs.renameSync(s.at('photos'), s.at('Photos'))
  const asked = new Set()
  const renameBackAtTenth = (real, p, ...rest) => {
    if (String(p).startsWith(s.at('photos') + path.sep)) {
      asked.add(p)
      if (asked.size === 10) fs.renameSync(s.at('Photos'), s.at('photos'))
    }
    return real(p, ...rest)
  }
  for (const name of ['statSync', 'realpathSync']) replaceFs(t, name, renameBackAtTenth)
  const r = await s.pass()
  t.alike(names(s.mountPath), ['photos'], 'the folder was renamed back during the pass')
  t.ok(r.deleted < 10, `${r.deleted} retired, all asked about before the rename back`)
  await s.pass()
  const listed = await listRelPaths(s.share, s.spaceId)
  t.is(listed.filter((p) => p.startsWith('photos/')).length, FILES, 'every file is shared under its name')
})

test('a file back under its old name is present, however fresh the listing that missed it', async (t) => {
  const { tmpDir } = await freshPeer(t)
  const dir = tmpDir('names')
  if (!foldsCase(t, dir)) return
  const { filePresent } = createRetireConfirm({ now: () => 0 })
  const upper = path.join(dir, 'a.JPG')
  const lower = path.join(dir, 'a.jpg')
  fs.writeFileSync(lower, '1')
  t.absent(filePresent(upper, dir), 'renamed away')
  fs.renameSync(lower, upper)
  t.ok(filePresent(upper, dir), 'renamed back')
  fs.renameSync(upper, lower)
  t.absent(filePresent(upper, dir), 'renamed away again')
  fs.unlinkSync(lower)
  fs.writeFileSync(upper, '2')
  t.ok(filePresent(upper, dir), 'created anew under the old name')
})

test('a volume that echoes the asked-for spelling never makes a listed file absent', async (t) => {
  const { tmpDir } = await freshPeer(t)
  const dir = tmpDir('echo')
  const file = path.join(dir, 'a.JPG')
  fs.writeFileSync(file, 'x')
  replaceFs(t, 'realpathSync', (real, p) => real(p).replace(/a\.JPG$/, 'A.jpg'))
  let clock = 0
  const { filePresent } = createRetireConfirm({ now: () => clock })
  t.ok(filePresent(file, dir), 'the listing has it')
  t.ok(filePresent(file, dir), 'and is asked again from the same listing')

  fs.renameSync(file, path.join(dir, 'b.JPG'))
  clock = 10000
  t.absent(filePresent(file, dir), 'gone')
  fs.renameSync(path.join(dir, 'b.JPG'), file)
  clock = 20000
  t.ok(filePresent(file, dir), 'an old listing is not used')
  clock = 5000
  t.ok(filePresent(file, dir), 'nor one from before the clock was set back')
})

test('a name the volume resolves to another Unicode form is judged by the listing', async (t) => {
  const { tmpDir } = await freshPeer(t)
  const dir = tmpDir('unicode')
  const file = path.join(dir, NFD)
  fs.writeFileSync(file, 'x')
  const listed = names(dir)[0]
  replaceFs(t, 'realpathSync', (real, p) => real(p).normalize(listed === NFC ? 'NFD' : 'NFC'))
  const { filePresent } = createRetireConfirm()
  t.ok(filePresent(path.join(dir, listed), dir), 'the listed form is present')
  const other = path.join(dir, listed === NFC ? NFD : NFC)
  t.is(filePresent(other, dir), false, 'the other form is not')
})

test('links and folders that may not be listed are judged as fileExactlyPresent judges them', async (t) => {
  const { tmpDir } = await freshPeer(t)
  const dir = tmpDir('kinds')
  const { filePresent } = createRetireConfirm()
  fs.mkdirSync(path.join(dir, 'real'))
  fs.writeFileSync(path.join(dir, 'real', 'a.txt'), 'x')
  fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'))
  fs.symlinkSync(path.join(dir, 'real', 'a.txt'), path.join(dir, 'A-link.txt'))
  for (const rel of [['real', 'a.txt'], ['link', 'a.txt'], ['A-link.txt'], ['real', 'gone.txt'], ['real']]) {
    const abs = path.join(dir, ...rel)
    t.is(filePresent(abs, dir), fileExactlyPresent(abs, dir), rel.join('/'))
  }
  if (!foldsCase(t, dir)) return
  fs.linkSync(path.join(dir, 'real', 'a.txt'), path.join(dir, 'real', 'b.txt'))
  t.ok(filePresent(path.join(dir, 'real', 'a.txt'), dir), 'a hard-linked file')
  t.absent(filePresent(path.join(dir, 'real', 'A.txt'), dir), 'a hard-linked file under another case')

  fs.chmodSync(path.join(dir, 'real'), 0o100)
  t.teardown(() => fs.chmodSync(path.join(dir, 'real'), 0o700), { order: -1 })
  let listable = true
  try { fs.readdirSync(path.join(dir, 'real')) } catch { listable = false }
  if (!listable) t.ok(createRetireConfirm().filePresent(path.join(dir, 'real', 'B.txt'), dir), 'a folder that cannot be listed proves nothing gone')
})
