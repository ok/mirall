import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { makeReport, assert } from '../assert.mjs'
import { workDir } from '../paths.mjs'

// A folder holding more files than a share may contain lists every one of them: the list reads a
// page at a time and draws the rows in view, so nothing is cut off and no banner has to say so. The
// limit is shrunk via MIRALL_LIST_FILES_CAP so a handful of files is above it.
//
// A folder over the limit cannot be CREATED above the admission gate (s104 covers the refusal);
// this is the residual case, a share that grew past it and keeps syncing.
export default async function s78({ runDir }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  process.env.MIRALL_LIST_FILES_CAP = '3'
  const A = new Instance({ name: 'Alice', slot: 0, total: 1 })

  const ownDir = path.join(workDir('own-'), 'Big')
  mkdirSync(ownDir, { recursive: true })
  const N = 8 // > cap (3)
  for (let i = 0; i < N; i++) writeFileSync(path.join(ownDir, 'f' + String(i).padStart(2, '0') + '.txt'), 'x'.repeat(64))

  try {
    await r.ok('A shares a folder with more files than the cap, then opens it', async () => {
      await A.launch()
      // Add-Folder (cmd+shift+u) is registered only in space-view, so enter a space first.
      await A.createSpaceOnly('Aurora')
      await A.addOwnedFolder(ownDir)
      await A.waitText('Big', 60000)
      await A.openFolder('Big')
    })
    await r.ok('every file is listed, and no banner speaks of a limit', async () => {
      await A.waitText('f00.txt', 30000)
      await A.waitText('f0' + (N - 1) + '.txt', 30000)
      assert(await A.hasText(N + ' files'), 'the folder header shows the true total')
      assert(!(await A.hasText('above the 3-file limit')), 'nothing is cut off, so nothing says so')
      await A.shot('s78-A-all-listed', runDir)
    })
  } catch {} finally {
    delete process.env.MIRALL_LIST_FILES_CAP
  }
  return { pass: r.summary(), instances: [A] }
}
