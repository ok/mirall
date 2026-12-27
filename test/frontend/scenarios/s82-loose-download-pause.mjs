import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { capDownloads, connectInSpace, SLOW_FILE_BYTES } from '../helpers.mjs'
import { makeReport, assert, waitFor } from '../assert.mjs'
import { workDir } from '../paths.mjs'

// The loose file's row offers the same controls as the folder view's (s48), on its own surface: Pause and
// Cancel while it runs, Resume and Discard Partial while it is paused, and the resumed file lands. The
// bytes across a pause are test/flow/loose-pause-resume.
export default async function s82({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })
  capDownloads(B)

  const dir = workDir('loose-pause-')
  const big = path.join(dir, 'payload.bin')
  mkdirSync(dir, { recursive: true })
  writeFileSync(big, Buffer.alloc(SLOW_FILE_BYTES, 5))
  const landed = path.join(B.downloadFolder, 'payload.bin')

  try {
    await r.ok('A shares a big loose file; B sees it Available', async () => {
      await A.launch()
      await B.launch()
      await connectInSpace(A, B, { name: 'Aurora' })
      await A.addFile(big)
      await A.waitText('payload', 60000)
      await B.waitText('payload', 90000)
      await B.waitText('Available', 90000)
    })

    await r.ok('B downloads, pauses and resumes from the row', async () => {
      await B.downloadRow({ last: true })
      assert(await B.shows({ role: 'button', name: 'Pause Download' }, 15000), 'Pause Download is on the running row')
      assert(await B.shows({ role: 'button', name: 'Cancel' }), 'Cancel is on the running row')
      await B.click({ role: 'button', name: 'Pause Download' })
      assert(await B.shows({ role: 'button', name: 'Resume' }, 15000), 'Resume is on the paused row')
      assert(await B.shows('Paused'), 'the row reads Paused')
      assert(await B.shows({ role: 'button', name: 'Discard Partial' }), 'Discard Partial is on the paused row')
      assert(!existsSync(landed), 'nothing has landed while paused')
      await B.shot('s82-B-paused', runDir)
      await B.click({ role: 'button', name: 'Resume' })
    })

    await r.ok('the file lands "On your device"', async () => {
      await waitFor(() => existsSync(landed), 120000, 'payload.bin landed on B')
      await B.waitText('On your device', 30000)
      await B.shot('s82-B-downloaded', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
