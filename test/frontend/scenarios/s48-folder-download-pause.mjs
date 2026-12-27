import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { capDownloads, connectInSpace, SLOW_FILE_BYTES } from '../helpers.mjs'
import { makeReport, assert, waitFor } from '../assert.mjs'
import { workDir } from '../paths.mjs'

// A single file downloaded from the folder view: its row offers Pause and Cancel while it runs, Resume and
// Discard Partial while it is paused, and the resumed file lands. The bytes across a pause are the flow
// tests'.
export default async function s48({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })
  capDownloads(B)

  const ownDir = path.join(workDir('own-'), 'Bulky')
  mkdirSync(ownDir, { recursive: true })
  writeFileSync(path.join(ownDir, 'big.bin'), Buffer.alloc(SLOW_FILE_BYTES, 7))

  const landed = path.join(B.downloadFolder, 'Bulky', 'big.bin')

  try {
    await r.ok('A shares "Bulky" eager; B opens the folder and sees big.bin', async () => {
      await A.launch()
      await B.launch()
      await connectInSpace(A, B, { name: 'Aurora' })
      await A.addOwnedFolder(ownDir)
      await B.waitText('Bulky', 60000)
      await B.openFolder('Bulky')
      await B.waitText('big.bin', 20000)
      assert(await B.shows('Available'), 'big.bin shown as Available before download')
    })

    await r.ok('B downloads, pauses and resumes from the row', async () => {
      await B.downloadRow()
      assert(await B.shows({ role: 'button', name: 'Pause Download' }, 15000), 'Pause Download is on the running row')
      assert(await B.shows({ role: 'button', name: 'Cancel' }), 'Cancel is on the running row')
      await B.click({ role: 'button', name: 'Pause Download' })
      assert(await B.shows({ role: 'button', name: 'Resume' }, 15000), 'Resume is on the paused row')
      assert(await B.shows('Paused'), 'the row reads Paused')
      assert(await B.shows({ role: 'button', name: 'Discard Partial' }), 'Discard Partial is on the paused row')
      assert(!existsSync(landed), 'nothing has landed while paused')
      await B.shot('s48-B-paused', runDir)
      await B.click({ role: 'button', name: 'Resume' })
    })

    await r.ok('the file lands at "On your device"', async () => {
      await waitFor(() => existsSync(landed), 90000, 'big.bin landed')
      await B.waitText('On your device', 30000)
      await B.shot('s48-B-downloaded', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
