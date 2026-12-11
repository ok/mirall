import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { setupOwnedShare, listRelPaths } from '../helpers/owned.js'
import { runPublishPass } from '../../src/shared/folders/owned-pass.js'
import { onFsEvent } from '../../src/shared/folders/owned-watcher.js'
// E4 / FIX-4 — a transiently UNREADABLE file (locked by another process, perms
// flap) must not be mistaken for a deletion. walkDisk swallows the read error,
// so the reconcile diff sees the file as "absent" and tombstones it on the
// drive — cascading the deletion to every mirror. RED until FIX-4.
test('REGRESSION (E4): an unreadable file is not deleted by reconcile', async (t) => {
  const { spaceId, share, mountPath } = await setupOwnedShare(t)
  fs.writeFileSync(path.join(mountPath, 'readable.txt'), 'ok')
  const locked = path.join(mountPath, 'locked.bin')
  fs.writeFileSync(locked, 'secret')
  await runPublishPass(spaceId, share.id, mountPath, [])
  t.alike(await listRelPaths(share, spaceId), ['locked.bin', 'readable.txt'])

  // Make the file unreadable so hashFile throws (EACCES) during walkDisk.
  fs.chmodSync(locked, 0o000)
  t.teardown(() => { try { fs.chmodSync(locked, 0o644) } catch {} })

  const r = await runPublishPass(spaceId, share.id, mountPath, [])
  t.is(r.deleted, 0, 'no deletions for an unreadable file')
  t.ok((await listRelPaths(share, spaceId)).includes('locked.bin'), 'unreadable file preserved on the drive')
})

// E5 / FIX-5 — editors save via rename-over / delete+recreate, which (with
// atomic:false) surfaces a raw unlink for a path that is immediately back on
// disk. Propagating that unlink as a drive del cascades a deletion to mirrors
// for a file that was never actually removed. RED until FIX-5.
test('REGRESSION (E5): unlink for a path still present on disk does not delete', async (t) => {
  const { spaceId, share, mountPath } = await setupOwnedShare(t)
  const abs = path.join(mountPath, 'doc.md')
  fs.writeFileSync(abs, 'v1')
  await runPublishPass(spaceId, share.id, mountPath, [])
  t.is((await listRelPaths(share, spaceId)).length, 1)

  // Atomic-save: the file is rewritten and is present on disk when the unlink
  // event is processed.
  fs.writeFileSync(abs, 'v2')
  await onFsEvent(spaceId, share.id, 'unlink', 'doc.md', abs)

  t.ok((await listRelPaths(share, spaceId)).includes('doc.md'), 'entry preserved (file still on disk)')
})

// The watcher reports a link as a file. Publishing it would read what it points at, which can lie
// outside the shared folder; the walk leaves a link out, so the watcher must too.
test('a link that appears in a shared folder is not published through the watcher', async (t) => {
  const { spaceId, share, mountPath } = await setupOwnedShare(t)
  fs.writeFileSync(path.join(mountPath, 'kept.txt'), 'k')
  await runPublishPass(spaceId, share.id, mountPath, [])
  const outside = path.join(mountPath, '..', 'outside-' + share.id + '.txt')
  fs.writeFileSync(outside, 'not in the share')
  t.teardown(() => { try { fs.unlinkSync(outside) } catch {} })
  const link = path.join(mountPath, 'alias.txt')
  try { fs.symlinkSync(outside, link, 'file') } catch (err) {
    t.comment('no link on this system: ' + err.code)
    return
  }

  await onFsEvent(spaceId, share.id, 'add', 'alias.txt', link)
  t.alike(await listRelPaths(share, spaceId), ['kept.txt'], 'the link was not published')
})
