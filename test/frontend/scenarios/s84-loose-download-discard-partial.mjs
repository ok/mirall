import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { capDownloads, connectInSpace, SLOW_FILE_BYTES } from '../helpers.mjs'
import { makeReport, assert } from '../assert.mjs'
import { workDir } from '../paths.mjs'

// Discard Partial on a paused loose download (cancelling a running one is s83): the row goes back to
// Available with its Download control, and no file is left at the destination.
export default async function s84({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })
  capDownloads(B)

  const dir = workDir('loose-discard-')
  const big = path.join(dir, 'draft.bin')
  mkdirSync(dir, { recursive: true })
  writeFileSync(big, Buffer.alloc(SLOW_FILE_BYTES, 21))
  const landed = path.join(B.downloadFolder, 'draft.bin')

  try {
    await r.ok('A shares a big loose file; B sees it Available', async () => {
      await A.launch()
      await B.launch()
      await connectInSpace(A, B, { name: 'Aurora' })
      await A.addFile(big)
      await A.waitText('draft', 60000)
      await B.waitText('draft', 90000)
      await B.waitText('Available', 90000)
    })

    await r.ok('B downloads, pauses, then discards the partial → reverts to Available', async () => {
      await B.downloadRow({ last: true })
      assert(await B.shows({ role: 'button', name: 'Pause Download' }, 15000), 'Pause Download is on the running row')
      await B.click({ role: 'button', name: 'Pause Download' })
      assert(await B.shows({ role: 'button', name: 'Discard Partial' }, 15000), 'Discard Partial is on the paused row')
      assert(await B.shows('Paused'), 'row shows Paused before discard')
      await B.shot('s84-B-paused', runDir)

      await B.click({ role: 'button', name: 'Discard Partial' })
      assert(await B.shows({ role: 'combobox', name: 'Download to…' }, 15000), 'the Download control is back')
      assert(await B.shows('Available'), 'and the row reads Available')
      assert(!existsSync(landed), 'no file landed at the destination after discard')
      await B.shot('s84-B-discarded', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
