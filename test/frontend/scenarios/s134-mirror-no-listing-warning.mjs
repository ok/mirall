import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { connectInSpace } from '../helpers.mjs'
import { makeReport, assert } from '../assert.mjs'
import { workDir } from '../paths.mjs'

// Mirroring a folder with more files than the whole-share read returns warns of nothing: the folder
// screen reads a page at a time and lists every file (s78), so the preview has no short list to
// announce. Adding an over-limit folder of your own is the case that refuses (s104).
//
// MIRALL_LIST_FILES_CAP shrinks that read's cap so a handful of files is above it.
export default async function s134({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  process.env.MIRALL_LIST_FILES_CAP = '3'
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })

  const ownDir = path.join(workDir('own-'), 'Big')
  mkdirSync(ownDir, { recursive: true })
  const N = 8 // > cap (3)
  for (let i = 0; i < N; i++) writeFileSync(path.join(ownDir, 'f' + String(i).padStart(2, '0') + '.txt'), 'x'.repeat(64))
  const mirrorDir = workDir('mirror-')

  try {
    await r.ok('launch + connect + A shares a folder with more files than the cap', async () => {
      await A.launch()
      await B.launch()
      await connectInSpace(A, B, { name: 'Aurora' })
      await A.addOwnedFolder(ownDir)
      await B.waitText('Big', 60000)
    })

    await r.ok('B\'s mirror preview counts every file and says nothing of a limit', async () => {
      await B.openMirrorPreview(mirrorDir)
      await B.waitText('Download 8 files', 30000)
      assert(!(await B.hasText('above the 3-file limit')), 'no limit is named: a mirror shares nothing')
      assert(!(await B.hasText('only show the first')), 'and no list is cut short')
      assert(
        !(await B.isDisabled({ role: 'button', name: 'Start Mirroring', last: true })),
        'the confirm is enabled',
      )
      await B.shot('s134-B-mirror-no-listing-warning', runDir)
    })
  } catch {} finally {
    delete process.env.MIRALL_LIST_FILES_CAP
  }
  return { pass: r.summary(), instances: [A, B] }
}
