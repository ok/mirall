import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { setupSelfMirror } from '../helpers/owned.js'
import { advertise } from '../../src/shared/shares/own-catalog.js'
import { deleteMirrorFile, initialMaterializeScan } from '../../src/shared/folders/mirror-pass.js'
import { materializeOverlayFile } from '../../src/shared/folders/mirror-fetch.js'
import { getForeignMount } from '../../src/shared/folders/mount-store.js'
import { pathFromMount } from '../../src/shared/folders/path-guard.js'
import { CODES } from '../../src/shared/contract/errors.js'

// MIR-06: a malicious owner advertises a traversal relPath in its own catalog. Nothing on the
// owner's side normalizes a catalog key and the catalog serves it verbatim, so the consuming mirror
// must re-validate containment independently.

function relToSibling(mirrorPath, target) {
  return path.relative(mirrorPath, target).split(path.sep).join('/')
}

// REGRESSION (MIR-06): the strongest primitive — arbitrary file DELETION outside
// the mount. The deletion reconcile joined a peer relPath straight onto the mount
// and unlinked it with no blob read and no containment check. On the unfixed tree
// this deletes the victim; the guard must refuse it.
test('REGRESSION (MIR-06): a traversal del cannot unlink a file outside the mount', async (t) => {
  const ctx = await setupSelfMirror(t, { name: 'Docs', files: { 'real.txt': 'legit' } })
  const outside = ctx.tmpDir('outside')
  const victim = path.join(outside, 'victim.txt')
  fs.writeFileSync(victim, 'precious')
  const relPath = relToSibling(ctx.mirrorPath, victim)

  await t.exception(
    deleteMirrorFile(ctx.mount, relPath),
    /escapes the share folder|outside the share folder/,
    'a traversal delete throws',
  )
  t.ok(fs.existsSync(victim), 'victim outside the mount survives')
  t.is(fs.readFileSync(victim, 'utf8'), 'precious', 'victim bytes intact')
})

// REGRESSION (MIR-06): a traversal put must be refused before any mkdir/read/write. Driven through
// the fetch a mirror pass runs per entry, past the ingest filter the scan test below covers.
test('REGRESSION (MIR-06): a traversal put is refused', async (t) => {
  const ctx = await setupSelfMirror(t, { name: 'Docs', files: { 'real.txt': 'legit' } })
  const outside = ctx.tmpDir('outside')
  const escaped = path.join(outside, 'PWNED', 'x.txt')
  const relPath = relToSibling(ctx.mirrorPath, escaped)

  await t.exception(
    materializeOverlayFile(ctx.mount, ctx.share, { relPath, contentHash: 'deadbeef', size: 5 }),
    /escapes the share folder|outside the share folder/,
    'materializing a traversal relPath throws',
  )
  t.absent(fs.existsSync(path.join(outside, 'PWNED')), 'no directory created outside the mount')
})

// REGRESSION (MIR-06): the initial scan lists the raw poisoned key but must drop
// it at ingest — it is never recorded in syncedPaths, while the legitimate file
// still materializes (one bad key does not abort or DoS the mirror).
test('REGRESSION (MIR-06): the materialize scan drops a poisoned key, keeps syncing', async (t) => {
  const ctx = await setupSelfMirror(t, { name: 'Docs', files: { 'real.txt': 'legit' } })
  const outside = ctx.tmpDir('outside')
  const evil = path.join(outside, 'evil.txt')
  await advertise(ctx.spaceId, ctx.share.id, relToSibling(ctx.mirrorPath, evil), { size: 5, mtime: 0, contentHash: 'deadbeef' })

  await initialMaterializeScan(ctx.mount)

  t.ok(fs.existsSync(path.join(ctx.mirrorPath, 'real.txt')), 'legit sibling still materialized')
  t.absent(fs.existsSync(evil), 'poisoned key never written outside the mount')
  const mount = await getForeignMount(ctx.spaceId, ctx.share.id)
  t.absent((mount.syncedPaths || []).some((p) => p.includes('..')), 'no traversal path tracked as synced')
})

// REGRESSION (FIX-NUL-PATH): a key holding a NUL is dropped at ingest like any other poisoned key.
// It is never joined to a path, never tracked as synced, and the legitimate file still arrives.
test('REGRESSION (FIX-NUL-PATH): the materialize scan drops a key that holds a NUL, keeps syncing', async (t) => {
  const ctx = await setupSelfMirror(t, { name: 'Docs', files: { 'real.txt': 'legit' } })
  await advertise(ctx.spaceId, ctx.share.id, 'evil\u0000.txt', { size: 5, mtime: 0, contentHash: 'deadbeef' })

  await initialMaterializeScan(ctx.mount)

  t.ok(fs.existsSync(path.join(ctx.mirrorPath, 'real.txt')), 'legit sibling still materialized')
  t.absent(fs.existsSync(path.join(ctx.mirrorPath, 'evil')), 'nothing written under the name the NUL cuts the key to')
  const mount = await getForeignMount(ctx.spaceId, ctx.share.id)
  t.absent((mount.syncedPaths || []).some((p) => p.includes('\u0000')), 'no such path tracked as synced')
  await t.exception(deleteMirrorFile(ctx.mount, 'evil\u0000.txt'), /escapes the share folder/, 'and a delete of it is refused')
})

test('a legitimate nested key still materializes after the guard', async (t) => {
  const ctx = await setupSelfMirror(t, { name: 'Docs', files: { 'sub/deep/ok.txt': 'fine' } })
  await initialMaterializeScan(ctx.mount)
  t.ok(fs.existsSync(path.join(ctx.mirrorPath, 'sub', 'deep', 'ok.txt')), 'nested legit file materialized')
})

// The mirror kept a byte-for-byte copy of this guard until it was merged away. Pin that the two
// call sites now raise one contract, so a future fork of the message or the code is visible here.
test('the mirror and the content backend reject an escaping key identically', async (t) => {
  const ctx = await setupSelfMirror(t, { name: 'Docs', files: { 'real.txt': 'legit' } })
  const bad = '../escape.txt'

  // Captured by hand: brittle's t.exception asserts, it does not hand back the error, and the
  // point here is to compare the two errors field by field.
  let fromMirror = null
  try { await deleteMirrorFile(ctx.mount, bad) } catch (err) { fromMirror = err }
  let fromBackend = null
  try { pathFromMount(ctx.mirrorPath, bad) } catch (err) { fromBackend = err }

  t.ok(fromMirror, 'the mirror refused it')
  t.ok(fromBackend, 'and so did the backend')
  t.is(fromMirror.code, CODES.EPATH)
  t.is(fromMirror.code, fromBackend.code, 'one guard, one code')
  t.is(fromMirror.message, fromBackend.message, 'and one message — the merge did not fork the contract')
})
