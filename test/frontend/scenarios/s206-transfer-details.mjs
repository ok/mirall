import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { connectInSpace } from '../helpers.mjs'
import { makeReport, assert, waitFor } from '../assert.mjs'
import { flatten } from '../tree.mjs'
import { workDir } from '../paths.mjs'

// Transfer Details: a finished download's Activity Log row offers an info button, named for its
// file, that opens a dialog with how long it took, its average speed, its size and the verified
// mark; Done closes it.
export default async function s206({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })

  const ownDir = path.join(workDir('own-'), 'Dailies')
  mkdirSync(ownDir, { recursive: true })
  writeFileSync(path.join(ownDir, 'grade.bin'), Buffer.alloc(4 * 1024 * 1024, 7))

  try {
    await r.ok('A shares "Dailies"; B downloads a file out of it', async () => {
      await A.launch()
      await B.launch()
      await connectInSpace(A, B, { name: 'Aurora' })
      await A.focus()
      await A.addOwnedFolder(ownDir)
      await A.waitText('Dailies', 60000)
      await B.waitText('Dailies', 60000)
      await B.focus()
      await B.openFolder('Dailies')
      await B.waitText('grade.bin', 20000)
      await B.downloadRow()
      await waitFor(() => existsSync(path.join(B.downloadFolder, 'Dailies', 'grade.bin')), 60000, 'grade.bin downloaded')
      await B.waitText('On your device', 20000)
    })

    await r.ok('the download row offers Transfer Details by name', async () => {
      await B.openActivityLog()
      await B.waitText('grade.bin', 20000)
      await B.shot('s206-row', runDir)
      await B.click({ role: 'button', name: 'Transfer Details: grade.bin' })
      await B.waitText('Average speed', 10000)
    })

    await r.ok('the dialog shows the figures and the verified mark', async () => {
      const nodes = flatten(await B.snap()).map((n) => n.name || n.value || '')
      for (const label of ['Took', 'Average speed', 'Size', 'Started', 'Finished']) {
        // The labels are set in caps, and the accessibility tree reads them as shown.
        assert(nodes.some((n) => n.toLowerCase() === label.toLowerCase()), `${label} is shown`)
      }
      assert(nodes.some((n) => n.includes('Verified — content hash matches')), 'the verified mark is named')
      assert(nodes.some((n) => n.includes('Check a File')), 'Check a File is offered')
      await B.shot('s206-dialog', runDir)
    })

    await r.ok('Done closes the dialog', async () => {
      await B.click({ role: 'button', name: 'Done' })
      await waitFor(async () => !(await B.hasText('Average speed')), 10000, 'dialog closed')
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
