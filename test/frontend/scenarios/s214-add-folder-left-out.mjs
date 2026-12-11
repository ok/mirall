import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { makeReport, assert } from '../assert.mjs'
import { workDir } from '../paths.mjs'

// A shared folder says what it leaves out. A folder holding two files and a link to a file outside
// it is previewed: the preview counts two uploads and names the one entry that is left out and why.
// After the folder is shared, the Activity Log entry carries the same number. A link is never
// followed, so the file it points at is not shared.
export default async function s214({ runDir }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', slot: 0, total: 1 })

  const base = workDir('own-')
  const ownDir = path.join(base, 'Plates')
  mkdirSync(ownDir, { recursive: true })
  writeFileSync(path.join(ownDir, 'a.txt'), 'a'.repeat(64))
  writeFileSync(path.join(ownDir, 'b.txt'), 'b'.repeat(64))
  writeFileSync(path.join(base, 'outside.txt'), 'not in the folder')
  symlinkSync(path.join(base, 'outside.txt'), path.join(ownDir, 'alias.txt'))

  try {
    await r.ok('A opens the Add Folder preview on a folder with a link in it', async () => {
      await A.launch()
      await A.createSpaceOnly('Aurora')
      await A.openAddFolderPreview(ownDir)
    })
    await r.ok('the preview counts the files and says what is left out, by reason', async () => {
      await A.waitText('1 entry will be left out', 30000)
      assert(await A.hasText('Upload 2 files'), 'the link is not counted as an upload')
      assert(await A.hasText('1 link'), 'the reason is named')
      assert(await A.hasText('Links are not followed'), 'and the rule behind it')
      await A.shot('s214-A-preview-left-out', runDir)
    })
    await r.ok('after sharing, the Activity Log entry carries the same number', async () => {
      await A.click({ role: 'button', name: 'Add Folder', last: true })
      await A.waitText('Plates', 30000)
      await A.openActivityLog()
      await A.waitText('1 left out', 60000)
      assert(await A.hasText('1 link'), 'with the same split')
      await A.shot('s214-A-activity-left-out', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A] }
}
