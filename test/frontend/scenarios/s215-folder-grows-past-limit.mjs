import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { makeReport, assert } from '../assert.mjs'
import { workDir } from '../paths.mjs'

// A shared folder that grows past the file limit keeps working: what it shares stays shared, the
// new files wait, and the folder screen says how many. The limit is shrunk through
// MIRALL_MAX_FILES_PER_SHARE so a handful of files reaches it. When files leave the folder the
// waiting ones are shared and the notice goes.
export default async function s215({ runDir }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  process.env.MIRALL_MAX_FILES_PER_SHARE = '5'
  const A = new Instance({ name: 'Alice', slot: 0, total: 1 })

  const ownDir = path.join(workDir('own-'), 'Plates')
  mkdirSync(ownDir, { recursive: true })
  const file = (i) => path.join(ownDir, 'f' + String(i).padStart(2, '0') + '.txt')
  for (let i = 0; i < 5; i++) writeFileSync(file(i), 'x'.repeat(64))

  try {
    await r.ok('A shares a folder at exactly the limit and opens it', async () => {
      await A.launch()
      await A.createSpaceOnly('Aurora')
      await A.addOwnedFolder(ownDir)
      await A.waitText('Plates', 60000)
      await A.openFolder('Plates')
      await A.waitText('f04.txt', 30000)
      assert(!(await A.hasText('are waiting')), 'a folder at the limit holds nothing back')
    })
    await r.ok('two more files arrive: the screen says they are waiting, and they are not listed', async () => {
      writeFileSync(file(5), 'y'.repeat(64))
      writeFileSync(file(6), 'y'.repeat(64))
      await A.waitText('2 new files are waiting', 60000)
      assert(await A.hasText('past the 5-file limit'), 'the notice names the limit')
      assert(!(await A.hasText('f05.txt')), 'a waiting file is not shared, so it is not listed')
      await A.shot('s215-A-waiting', runDir)
    })
    await r.ok('two files leave the folder: the waiting ones are shared and the notice goes', async () => {
      unlinkSync(file(0))
      unlinkSync(file(1))
      await A.waitText('f06.txt', 60000)
      const deadline = Date.now() + 30000
      while (await A.hasText('are waiting')) {
        assert(Date.now() < deadline, 'the notice is gone once nothing is waiting')
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      await A.shot('s215-A-back-under', runDir)
    })
  } catch {} finally {
    delete process.env.MIRALL_MAX_FILES_PER_SHARE
  }
  return { pass: r.summary(), instances: [A] }
}
