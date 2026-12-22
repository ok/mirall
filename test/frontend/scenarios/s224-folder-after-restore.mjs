import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { makeReport, assert, waitFor } from '../assert.mjs'
import { workDir } from '../paths.mjs'

// A shared folder on a restored computer, before its files are copied back. The mark a restore puts
// into the data folder is written by hand, so the scenario needs no second computer: what the screen
// says about missing files, that one copied back clears, and that the rest can be withdrawn.
export default async function s224({ runDir }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', slot: 0, total: 1 })
  const ownDir = path.join(workDir('own-'), 'Plates')
  mkdirSync(ownDir, { recursive: true })
  const names = ['back.txt', 'gone.txt', 'late.txt']
  const write = (name) => writeFileSync(path.join(ownDir, name), name.repeat(8))
  names.forEach(write)
  const withdraw = { role: 'button', name: 'Stop sharing missing files' }

  try {
    await r.ok('A shares a folder, and its files are gone after a restore', async () => {
      await A.launch()
      await A.createSpaceOnly('Aurora')
      await A.addOwnedFolder(ownDir)
      await A.openFolder('Plates')
      await A.waitText('late.txt', 30000)
      await A.quit()
      for (const name of names) unlinkSync(path.join(ownDir, name))
      writeFileSync(path.join(A.store, 'app-storage', 'restore-mark'), 'f'.repeat(32))
      await A.relaunch()
    })
    await r.ok('the folder says three files are not back, and still lists them', async () => {
      await A.waitText('Aurora', 45000)
      await A.click({ name: 'Open Aurora' })
      await A.waitText('Plates', 20000)
      await A.openFolder('Plates')
      await A.waitText('3 files are not back in this folder', 60000)
      for (const name of names) assert(await A.hasText(name), name + ' is still listed')
      assert(await A.hasText('Not in the folder yet'), 'a row says why it cannot be downloaded')
      assert(await A.hasText('Files missing'), 'the folder card says files are missing')
      assert(!(await A.hasText('Up to date')), 'and not that it is up to date')
      await A.shot('s224-missing', runDir)
    })
    await r.ok('a file copied back is no longer counted', async () => {
      write('back.txt')
      await A.waitText('2 files are not back in this folder', 60000)
      await A.shot('s224-one-back', runDir)
    })
    await r.ok('the button asks first, and Cancel changes nothing', async () => {
      await A.click(withdraw)
      await A.waitText('Stop sharing missing files?', 8000)
      await A.shot('s224-confirm', runDir)
      await A.click({ role: 'button', name: 'Cancel' })
      assert(await A.hasText('gone.txt'), 'the missing files are still listed')
    })
    await r.ok('confirmed, the missing files leave and the notice goes', async () => {
      await A.click(withdraw)
      await A.waitText('Stop sharing missing files?', 8000)
      await A.click({ role: 'button', name: 'Stop sharing' })
      await waitFor(async () => !(await A.hasText('gone.txt')) && !(await A.hasText('are not back')), 60000, 'the missing files withdrawn')
      assert(await A.hasText('back.txt'), 'the file that is there stays shared')
      await A.waitText('Up to date', 8000)
      await A.shot('s224-withdrawn', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A] }
}
