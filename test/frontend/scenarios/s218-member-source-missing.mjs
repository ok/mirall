import { mkdirSync, writeFileSync, renameSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { connectInSpace } from '../helpers.mjs'
import { makeReport, assert } from '../assert.mjs'
import { allText, flatten } from '../tree.mjs'
import { workDir } from '../paths.mjs'

// What a member sees while the owner is online and cannot read a source: a loose file reads Not
// available with a hint and a disabled Download that names the reason, and a folder's card reads Not
// available with the owner's cue, alike. The owner's folders renamed away stand in for the sources
// going.
export default async function s218({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })

  const looseDir = path.join(workDir('loose-'), 'Volume')
  mkdirSync(looseDir, { recursive: true })
  writeFileSync(path.join(looseDir, 'poster.png'), 'pixels')
  const folderDir = path.join(workDir('nas-'), 'Projects')
  mkdirSync(folderDir, { recursive: true })
  writeFileSync(path.join(folderDir, 'cut.mov'), 'frames')

  const DOWNLOAD = "Owner's copy can't be reached — download unavailable"

  try {
    await r.ok('A shares a file and a folder; B sees both available', async () => {
      await A.launch()
      await B.launch()
      await connectInSpace(A, B, { name: 'Aurora' })
      await A.addFile(path.join(looseDir, 'poster.png'))
      await A.addOwnedFolder(folderDir)
      await B.waitText('poster.png', 60000)
      await B.waitText('Projects', 60000)
    })

    await r.ok('both sources go away: B reads the file and the folder not available, and why', async () => {
      renameSync(looseDir, looseDir + '-away')
      renameSync(folderDir, folderDir + '-away')
      await B.waitText("The owner's copy can't be reached right now", 90000)
      await B.waitText("The owner's folder can't be reached", 120000)
      const text = allText(await B.snap())
      assert(/Not available/.test(text), 'the badge reads Not available')
      const download = flatten(await B.snap()).find((n) => n.role === 'button' && (n.label || '') === DOWNLOAD)
      assert(download, 'the Download is named with the reason')
      assert(await B.isDisabled({ role: 'button', name: DOWNLOAD }), 'and is disabled')
      assert(!/Owner offline/.test(text), 'never said to be offline: the owner is here')
      await B.shot('s218-member-missing', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
