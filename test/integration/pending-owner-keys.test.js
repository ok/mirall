import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { freshPeer } from '../helpers/store.js'
import { noWatchers } from '../helpers/fake-watcher.js'
import { recordPending, recordPendingError } from '../../src/shared/transfer/pending-transfers.js'
import { OverlayBackend } from '../../src/shared/transfer/overlay/overlay-runtime.js'
import { createOverlayDownloadEngine } from '../../src/shared/transfer/overlay/overlay-download.js'
import { downloadChannel } from '../../src/shared/transfer/overlay/share-downloads.js'
import { LOOSE_SHARE_ID, transferIdFor } from '../../src/shared/transfer/transfer-id.js'
import { folderWritable, folderAcceptsWrite } from '../../src/shared/transfer/folder-write-probe.js'
import { CODES } from '../../src/shared/contract/errors.js'

const SPACE = 'space1'
const SHARE = 'share1'

// `refusedByPreflight` is how the engine records a verdict the preflight produced; false is the one
// a failed write produced, which no destination reading clears. A `loose` row has the loose shape, so
// one engine judges both kinds.
async function seed(ownerKey, finalPath, code, { space = SPACE, relPath = ownerKey, total = 0, refusedByPreflight = true, loose = false } = {}) {
  const marker = loose ? { inPlace: true, shareId: LOOSE_SHARE_ID } : { overlayShare: true, shareId: SHARE }
  await recordPending(space, relPath, { ownerKey, finalPath, ...marker, relPath, bytesTransferred: 0, total })
  if (code) await recordPendingError(space, relPath, code, { refusedByPreflight })
}

// The engine's folder probes with one folder answering as a read-only one does. The rules under
// test are about which rows such a verdict holds back, and a folder's mode cannot produce that
// verdict on every system; every other folder is asked for real.
const refusingWrites = (readOnly) => ({
  dirWritable: (dir) => dir !== readOnly && folderWritable(dir),
  dirAcceptsWrite: (dir) => dir !== readOnly && folderAcceptsWrite(dir),
})

// The backend's own scans, with this engine judging the rows and the reconcile it would drive noted.
function backendOf(engine) {
  const backend = new OverlayBackend('overlay-test', { ipc: { emit() {} }, broadcastSharePrepare() {}, watchers: noWatchers })
  const driven = []
  backend.engine = engine
  backend.resumeForOwner = (ownerKey, spaceId) => { driven.push(ownerKey + '@' + spaceId) }
  return { backend, driven }
}
const awaited = async (engine) => [...await backendOf(engine).backend.awaitedOwnerKeys()].sort()
async function unblocked(engine) {
  const { backend, driven } = backendOf(engine)
  await backend.redriveUnblocked()
  return driven.sort()
}

// REGRESSION (FIX-447: stalled-owner rescue counts terminal rows). A row only the user can unblock
// kept its offline owner in the rescue set, so the convergence tick refreshed that owner forever.
// A permission row whose folder takes writes again is the exception, and a checksum row still waits
// on the owner, whose republish is what clears it.
test('the stalled-owner rescue skips rows only the user can unblock', async (t) => {
  const { downloads } = await freshPeer(t)
  const readOnly = path.join(downloads, 'read-only')
  const writable = path.join(downloads, 'writable')
  fs.mkdirSync(readOnly, { recursive: true })
  fs.mkdirSync(writable, { recursive: true })

  await seed('disk-full', path.join(writable, 'a.bin'), CODES.TRANSFER_DISK_FULL, { total: Number.MAX_SAFE_INTEGER })
  await seed('disk-freed', path.join(writable, 'a2.bin'), CODES.TRANSFER_DISK_FULL, { relPath: 'disk-freed' })
  await seed('disk-full-mid-write', path.join(writable, 'a3.bin'), CODES.TRANSFER_DISK_FULL, { refusedByPreflight: false })
  await seed('dest-unavailable', path.join(downloads, 'gone', 'b.bin'), CODES.TRANSFER_DEST_UNAVAILABLE)
  await seed('perm-read-only', path.join(readOnly, 'c.bin'), CODES.TRANSFER_PERMISSION)
  await seed('perm-missing-folder', path.join(downloads, 'gone', 'd.bin'), CODES.TRANSFER_PERMISSION)
  await seed('perm-writable', path.join(writable, 'e.bin'), CODES.TRANSFER_PERMISSION)
  await seed('checksum', path.join(writable, 'f.bin'), CODES.TRANSFER_CHECKSUM)
  await seed('download-failed', path.join(writable, 'g.bin'), CODES.DOWNLOAD_FAILED)
  await seed('no-code', path.join(writable, 'h.bin'), null)
  await seed('paused', path.join(writable, 'i.bin'), null)
  await seed('loose-perm-writable', path.join(writable, 'l.bin'), CODES.TRANSFER_PERMISSION, { loose: true })
  await seed('loose-perm-read-only', path.join(readOnly, 'l2.bin'), CODES.TRANSFER_PERMISSION, { loose: true })

  const engine = createOverlayDownloadEngine(downloadChannel, refusingWrites(readOnly))
  engine.pause(transferIdFor(SPACE, SHARE, 'paused'))

  t.alike(await awaited(engine), ['checksum', 'disk-freed', 'download-failed', 'loose-perm-writable', 'no-code', 'perm-writable'],
    'the volume with room clears the row the preflight refused, and not the one the write refused')
  t.alike([...await backendOf(engine).backend.redriveUnblocked()].sort(), await awaited(engine), 'the tick\'s one scan names the same owners')
})

// The tick re-drives only the rows whose user-blocked fault has cleared, once per (owner, space):
// a second cleared row in the same space is the same reconcile, one in another space is not. A
// user-blocked row clears on the check that refused it, not only a permission row on a write probe.
test('the tick re-drives the rows whose fault cleared, keyed by owner and space', async (t) => {
  const { downloads } = await freshPeer(t)
  const readOnly = path.join(downloads, 'read-only')
  const writable = path.join(downloads, 'writable')
  fs.mkdirSync(readOnly, { recursive: true })
  fs.mkdirSync(writable, { recursive: true })

  await seed('disk-full', path.join(writable, 'a.bin'), CODES.TRANSFER_DISK_FULL, { total: Number.MAX_SAFE_INTEGER })
  await seed('disk-freed', path.join(writable, 'a2.bin'), CODES.TRANSFER_DISK_FULL, { relPath: 'disk-freed' })
  await seed('disk-full-mid-write', path.join(writable, 'a3.bin'), CODES.TRANSFER_DISK_FULL, { refusedByPreflight: false })
  await seed('perm-read-only', path.join(readOnly, 'c.bin'), CODES.TRANSFER_PERMISSION)
  await seed('perm-writable', path.join(writable, 'e.bin'), CODES.TRANSFER_PERMISSION)
  await seed('perm-writable', path.join(writable, 'e2.bin'), CODES.TRANSFER_PERMISSION, { relPath: 'perm-writable-2' })
  await seed('perm-writable', path.join(writable, 'e3.bin'), CODES.TRANSFER_PERMISSION, { space: 'space2' })
  await seed('perm-paused', path.join(writable, 'p.bin'), CODES.TRANSFER_PERMISSION)
  await seed('download-failed', path.join(writable, 'g.bin'), CODES.DOWNLOAD_FAILED)
  await seed('no-code', path.join(writable, 'h.bin'), null)
  await seed('loose-perm', path.join(writable, 'l.bin'), CODES.TRANSFER_PERMISSION, { loose: true })
  await seed('loose-perm-paused', path.join(writable, 'l2.bin'), CODES.TRANSFER_PERMISSION, { loose: true })

  const engine = createOverlayDownloadEngine({ ...downloadChannel, isOwnerOnline: () => true }, refusingWrites(readOnly))
  engine.pause(transferIdFor(SPACE, SHARE, 'perm-paused'))
  engine.pause(transferIdFor(SPACE, LOOSE_SHARE_ID, 'loose-perm-paused'))

  t.alike(await unblocked(engine), ['disk-freed@space1', 'loose-perm@space1', 'perm-writable@space1', 'perm-writable@space2'],
    'a disk-full verdict the write produced is the user\'s to clear, however much room the volume reports')
  t.alike(await unblocked(engine), [], 'a cleared row is handed out once, not on every tick')
})

test('the rescue reuses a folder verdict for a minute; the reconnect always probes afresh', async (t) => {
  const { downloads } = await freshPeer(t)
  await seed('perm', path.join(downloads, 'x', 'a.bin'), CODES.TRANSFER_PERMISSION)
  let clock = 0
  let writable = false
  const probed = []
  const engine = createOverlayDownloadEngine({ ...downloadChannel, isOwnerOnline: () => true }, {
    now: () => clock,
    dirAcceptsWrite: (dir) => { probed.push(dir); return writable },
  })

  t.alike(await awaited(engine), [])
  writable = true
  clock += 59_000
  t.alike(await awaited(engine), [], 'the kept verdict answers inside the minute')
  t.alike(await unblocked(engine), [], 'and the tick\'s re-drive reads the same kept verdict')
  t.is(probed.length, 1)
  clock += 1000
  t.alike(await awaited(engine), ['perm'], 'an expired verdict is probed again')
  t.is(probed.length, 2)
  t.alike(await unblocked(engine), ['perm@space1'], 'and the re-drive sees the fresh one')
})
