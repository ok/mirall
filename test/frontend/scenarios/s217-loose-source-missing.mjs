import { mkdirSync, writeFileSync, renameSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { makeReport, assert, waitFor } from '../assert.mjs'
import { allText, flatten } from '../tree.mjs'
import { workDir } from '../paths.mjs'

// A file shared on its own whose folder goes away (an unmounted network share, an unplugged disk)
// stays in the space, marked missing on disk the way a missing folder is, and Locate file… points it
// at the file where it is now. The folder renamed away stands in for the share going.
export default async function s217({ runDir }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', slot: 0, total: 1 })

  const parent = workDir('loose-')
  const volume = path.join(parent, 'Volume')
  mkdirSync(volume, { recursive: true })
  writeFileSync(path.join(volume, 'grade.mov'), 'frames')
  const elsewhere = path.join(workDir('found-'), 'grade-final.mov')
  writeFileSync(elsewhere, 'frames, found')

  const buttonNamed = async (re) => flatten(await A.snap()).find((n) => n.role === 'button' && re.test(n.label || ''))

  try {
    await r.ok('A shares a file from a folder', async () => {
      await A.launch()
      await A.createSpaceOnly('Aurora')
      await A.addFile(path.join(volume, 'grade.mov'))
      // Shared, not only listed: a file that goes while it is being added is dropped, not missing.
      await waitFor(() => A.has({ name: 'grade.mov: Shared by you' }), 60000, 'the file is shared')
    })

    await r.ok('its folder goes away: the file stays, marked missing on disk, with why and what to do', async () => {
      renameSync(volume, volume + '-away')
      await A.waitText('File is missing on disk', 90000)
      const text = allText(await A.snap())
      assert(/grade\.mov/.test(text), 'the file is still listed')
      assert(/members can't download it until it's back/i.test(text), 'the hint says what members get')
      assert(await buttonNamed(/^Locate file…$/), 'Locate file… is offered by name')
      assert(await buttonNamed(/^Unshare from Space$/), 'and Unshare beside it')
      await A.shot('s217-missing', runDir)
    })

    await r.ok('Locate file… points it at the file where it is now', async () => {
      await A.nativeChoosePath(elsewhere, { trigger: () => A.click({ role: 'button', name: 'Locate file…' }) })
      await A.waitText('Reconnected', 30000)
      await waitFor(async () => !/File is missing on disk/.test(allText(await A.snap())), 30000, 'the missing badge clears')
      assert(await A.shows('grade.mov'), 'under its name in the space')
      await A.shot('s217-located', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A] }
}
