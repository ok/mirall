import test from 'brittle'
import fs from 'bare-fs'
import path from 'bare-path'
import { setupOwnedShare } from '../helpers/owned.js'
import { registerTransfers } from '../../src/worker/ipc/transfers.js'
import { createForeignMount } from '../../src/shared/folders/mount-store.js'
import { getLocalPublicKeyHex } from '../../src/shared/spaces/profile.js'
import { tombstoneShare } from '../../src/shared/shares/shares.js'
import { getPendingFor, recordPending } from '../../src/shared/transfer/pending-transfers.js'
import { partialPathFor } from '../../src/shared/transfer/partial-suffix.js'

const quiet = { debug() {}, info() {}, warn() {}, error() {} }

// The local profile stands in for the owner's: its bee holds the share record either way.
async function withRows(t) {
  const ctx = await setupOwnedShare(t, { name: 'Vault', files: { 'a.txt': 'x' } })
  registerTransfers(ctx.fake.ipc, { log: quiet })
  const owner = getLocalPublicKeyHex()
  const dl = ctx.tmpDir('dl')
  const finalPath = path.join(dl, 'half.bin')
  fs.writeFileSync(partialPathFor(finalPath), 'half')
  const row = (relPath, over = {}) => ({ inPlace: false, overlayShare: true, shareId: ctx.share.id, relPath, ownerKey: owner, total: 9, contentHash: 'h'.repeat(64), bytesTransferred: 4, finalPath: path.join(dl, relPath), ...over })
  await recordPending(ctx.spaceId, '/Vault/half.bin', row('half.bin'))
  await recordPending(ctx.spaceId, '/Vault/failed.bin', row('failed.bin', { errorCode: 'TRANSFER_STALLED' }))
  const listed = async () => (await ctx.fake.call('transfers:list', {})).flatMap((g) => g.downloads.map((d) => d.file.relPath)).sort()
  return { ...ctx, owner, finalPath, listed, backend: ctx.root.overlayBackend }
}

test('REGRESSION (FIX-REMOVED-SHARE: a download outlived its folder): a folder its owner removed leaves no download', async (t) => {
  const ctx = await withRows(t)
  await ctx.backend.endRemovedShares(ctx.owner)
  t.alike(await ctx.listed(), ['failed.bin', 'half.bin'], 'while the folder is shared nothing ends')

  await tombstoneShare(ctx.spaceId, ctx.share.id)
  await ctx.backend.endRemovedShares(ctx.owner)
  t.alike(await ctx.listed(), [], 'the running and the failed download are gone')
  t.absent(fs.existsSync(partialPathFor(ctx.finalPath)), 'and so is what had arrived, as after a cancel')
})

test('a mirrored folder is left to its mirror', async (t) => {
  const ctx = await withRows(t)
  await createForeignMount({ spaceId: ctx.spaceId, shareId: ctx.share.id, ownerKey: ctx.owner, mountPath: ctx.tmpDir('mirror'), enabled: false })
  await tombstoneShare(ctx.spaceId, ctx.share.id)
  await ctx.backend.endRemovedShares(ctx.owner)
  t.ok(await getPendingFor(ctx.spaceId, '/Vault/half.bin'))
})
