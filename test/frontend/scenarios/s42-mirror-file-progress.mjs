import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { capDownloads, connectInSpace, SLOW_FILE_BYTES } from '../helpers.mjs'
import { makeReport, assert, waitFor, dirSize } from '../assert.mjs'
import { workDir } from '../paths.mjs'

// Mirroring a folder shows the same per-file download bar as a single download, and no pause or cancel
// control: a mirror download belongs to the folder, not to the row. The progress events themselves are
// test/flow/foreign-mirror-progress.
export default async function s42({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })
  capDownloads(B)

  const ownDir = path.join(workDir('own-'), 'Media')
  mkdirSync(ownDir)
  writeFileSync(path.join(ownDir, 'big.bin'), Buffer.alloc(SLOW_FILE_BYTES, 7))
  const mirrorDir = workDir('mirror-')

  try {
    await r.ok('launch + connect', async () => {
      await A.launch()
      await B.launch()
      await connectInSpace(A, B, { name: 'Aurora' })
    })
    await r.ok('A shares "Media", B sees it', async () => {
      await A.addOwnedFolder(ownDir)
      await B.waitText('Media', 60000)
    })

    await r.ok('B mirrors it; the row shows a download bar and no pause / cancel control', async () => {
      await B.mirrorShare(mirrorDir)
      await B.openFolder('Media')
      await waitFor(() => B.has({ name: 'Download progress' }), 15000, 'download progress bar')
      assert(!(await B.has({ name: 'Pause Download' })), 'no Pause Download control while mirroring')
      assert(!(await B.has({ role: 'button', name: 'Cancel' })), 'no Cancel control while mirroring')
      await B.shot('s42-B-progress-bar', runDir)
    })

    await r.ok('the mirrored file lands on disk and the row resolves to downloaded', async () => {
      await waitFor(() => dirSize(mirrorDir) >= SLOW_FILE_BYTES, 90000, 'mirrored bytes on disk')
      await B.waitText('big.bin', 30000)
      // Reveal control (name = file.revealInFolder) appears once the file is local.
      await waitFor(async () => B.has({ name: 'Reveal in Folder' }), 30000, 'reveal control on synced row')
    })

    await r.ok('the mirrored row has no pause / cancel control either', async () => {
      // file.pause = "Pause Download", file.cancel = "Cancel" — neither belongs
      // on a folder-mirror row.
      assert(!(await B.has({ name: 'Pause Download' })), 'no Pause Download control on mirror rows')
      assert(!(await B.has({ role: 'button', name: 'Cancel' })), 'no Cancel control on mirror rows')
      await B.shot('s42-B-no-pause-cancel', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
