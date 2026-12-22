import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { connectInSpace } from '../helpers.mjs'
import { makeReport, waitFor } from '../assert.mjs'
import { workDir } from '../paths.mjs'

// A subfolder open on B's folder screen is emptied by its owner and filled again: the files that
// come back are listed, without B leaving the screen or closing the subfolder.
export default async function s223({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })

  const ownDir = path.join(workDir('own-'), 'Gallery')
  const album = path.join(ownDir, 'album')
  mkdirSync(album, { recursive: true })
  writeFileSync(path.join(ownDir, 'readme.txt'), 'stays')
  writeFileSync(path.join(album, 'first.txt'), 'one')

  try {
    await r.ok('B sees the file in the open subfolder', async () => {
      await A.launch()
      await B.launch()
      await connectInSpace(A, B, { name: 'Aurora' })
      await A.addOwnedFolder(ownDir)
      await B.waitText('Gallery', 60000)
      await B.openFolder('Gallery')
      await B.waitText('first.txt', 30000)
    })

    await r.ok('A empties the subfolder and it leaves the list', async () => {
      rmSync(path.join(album, 'first.txt'))
      await waitFor(async () => !(await B.hasText('first.txt')), 60000, 'the file is gone')
    })

    await r.ok('a file put back into it is listed', async () => {
      writeFileSync(path.join(album, 'second.txt'), 'two')
      await B.waitText('second.txt', 60000)
      await B.shot('s223-refilled', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
