import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { setupSelfMirror } from '../helpers/owned.js'
import { overlayBackend } from '../../src/shared/transfer/overlay/index.js'
import { overlayHashFile } from '../../src/shared/transfer/overlay/overlay-hash.js'
import { getOverlay } from '../../src/shared/transfer/overlay/overlay-instance.js'
import { foreignFetchPaths, materializeOverlayFile } from '../../src/shared/folders/mirror-fetch.js'
import { initialMaterializeScan } from '../../src/shared/folders/mirror-pass.js'
import { createForeignMount } from '../../src/shared/folders/mount-store.js'

// A mirror pass fetches several files at once, and the name each lands under is chosen before the
// ones ahead of it are on disk. These hold the walk to what fetching one file at a time gives: no
// file overwritten, every entry on disk once, the same names. The catalogs are staged, because one
// disk cannot hold the owner's files whose names differ by case or accent encoding alone.

// A generator with a fixed seed, so a failing round can be run again.
function random(seed) {
  let s = seed
  return (n) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n) }
}

async function staged(t, catalog, { delay = () => 1 } = {}) {
  const ctx = await setupSelfMirror(t, { files: { 'seed.txt': 'seed' } })
  const scratch = ctx.tmpDir('hash')
  const content = new Map()
  const entries = []
  for (const [i, [relPath, text]] of catalog.entries()) {
    const file = path.join(scratch, 'f' + i)
    fs.writeFileSync(file, text)
    const contentHash = await overlayHashFile(file)
    content.set(contentHash, text)
    entries.push({ relPath, contentHash, size: text.length })
  }
  const listed = overlayBackend.listPeerWithMeta
  overlayBackend.listPeerWithMeta = async () => ({ entries, complete: true, total: entries.length, totalBytes: 0 })
  const overlay = getOverlay()
  const fetchFile = overlay.fetchFile
  const seen = { live: 0, peak: 0, overwrote: [], destinations: [] }
  overlay.fetchFile = async (hash, { destPath }) => {
    seen.live++
    seen.peak = Math.max(seen.peak, seen.live)
    seen.destinations.push(destPath)
    await new Promise((r) => setTimeout(r, delay()))
    seen.live--
    if (fs.existsSync(destPath)) seen.overwrote.push(path.basename(destPath))
    fs.writeFileSync(destPath, content.get(hash))
    return { destPath }
  }
  t.teardown(() => { overlayBackend.listPeerWithMeta = listed; overlay.fetchFile = fetchFile }, { order: -1 })
  return { ...ctx, entries, seen }
}

function tree(dir, prefix = '') {
  const out = {}
  for (const name of fs.readdirSync(dir).sort()) {
    const abs = path.join(dir, name)
    if (fs.statSync(abs).isDirectory()) Object.assign(out, tree(abs, prefix + name + '/'))
    else out[prefix + name] = fs.readFileSync(abs, 'utf8')
  }
  return out
}

function putUserFiles(dir, files) {
  for (const [rel, text] of files) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), text)
  }
}

// The same catalog walked one file at a time into a mirror of its own.
async function serialWalk(ctx, userFiles) {
  const mount = { ...ctx.mount, shareId: 'serial', mountPath: ctx.tmpDir('serial') }
  await createForeignMount(mount)
  putUserFiles(mount.mountPath, userFiles)
  for (const entry of ctx.entries) await materializeOverlayFile(mount, { ...ctx.share, id: 'serial' }, entry)
  return tree(mount.mountPath)
}

const TWINS = [
  ['warm.txt', 'warm'], ['warm2.txt', 'warm2'], ['warm3.txt', 'warm3'],
  ['Report.txt', 'capital'], ['report.txt', 'lower'], ['REPORT.txt', 'shout'],
  ['caf\u00e9.txt', 'composed'], ['cafe\u0301.txt', 'decomposed'],
]

test('names that are one file on disk never land on each other while fetched at once', async (t) => {
  const ctx = await staged(t, TWINS, { delay: () => 15 })
  await initialMaterializeScan(ctx.mount)
  t.alike(ctx.seen.overwrote, [], 'nothing landed on a file already there')
  t.is(new Set(ctx.seen.destinations).size, TWINS.length, 'every entry had a destination of its own')
  t.alike(Object.values(tree(ctx.mirrorPath)).sort(), TWINS.map(([, text]) => text).sort(), 'every content is there once')
})

const NAMES = [
  'a.txt', 'A.txt', 'a (1).txt', 'a (2).txt', 'A (1).txt', 'caf\u00e9.txt', 'cafe\u0301.txt', 'CAF\u00c9.txt',
  'cafe\u0301 (1).txt', 'stra\u00dfe.txt', 'STRASSE.txt', 'Dir/x.txt', 'dir/x.txt', 'dir/y.txt', 'Dir/X.txt', 'plain.bin',
]

function scenario(seed) {
  const pick = random(seed)
  const catalog = new Map()
  for (let i = 0; i < 30; i++) {
    const name = pick(3) === 0 ? `n${pick(12)}.txt` : NAMES[pick(NAMES.length)]
    catalog.set(name, `owner ${name.length} ${i} ${name}`)
  }
  const user = []
  for (let i = 0; i < 4; i++) user.push([NAMES[pick(11)], `user ${i}`])
  return { catalog: [...catalog], user, delay: () => pick(12) }
}

for (let seed = 1; seed <= 12; seed++) {
  test(`whatever order the fetches end in, the mirror is the one a serial walk makes (seed ${seed})`, async (t) => {
    const { catalog, user, delay } = scenario(seed)
    const ctx = await staged(t, catalog, { delay })
    putUserFiles(ctx.mirrorPath, user)
    const before = Object.values(tree(ctx.mirrorPath))
    await initialMaterializeScan(ctx.mount)
    const got = tree(ctx.mirrorPath)
    t.ok(ctx.seen.peak > 1, `files were fetched at once (${ctx.seen.peak})`)
    t.alike(ctx.seen.overwrote, [], 'nothing landed on a file already there')
    t.alike(Object.values(got).sort(), [...before, ...catalog.map(([, text]) => text)].sort(), 'every user file is kept and every entry is there once')
    t.alike(got, await serialWalk(ctx, user), 'under the names a serial walk gives')
    t.alike(foreignFetchPaths(ctx.spaceId, ctx.share.id), [], 'and no row still reads as downloading')
  })
}
