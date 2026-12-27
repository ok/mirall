import { mkdirSync, renameSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { connectInSpace } from '../helpers.mjs'
import { makeReport, assert } from '../assert.mjs'
import { workDir } from '../paths.mjs'

const link = (contains) => ({ role: 'link', contains })

// A shared folder with nothing in it explains itself to whoever opens it: the owner reads how sharing
// works, a member how to get the files, and the owner whose folder left the disk how to reconnect it.
export default async function s225({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })
  const ownDir = path.join(workDir('own-'), 'Plates')
  mkdirSync(ownDir, { recursive: true })

  try {
    await r.ok('the owner of an empty folder gets the sharing docs', async () => {
      await A.launch()
      await B.launch()
      await connectInSpace(A, B, { name: 'Aurora' })
      // The preview of an empty folder has no upload to wait for, which addOwnedFolder does.
      await A.openAddFolderPreview(ownDir)
      await A.waitText('No conflicts', 20000)
      await A.click({ role: 'button', name: 'Add Folder', last: true })
      await A.waitText('Plates', 20000)
      await A.openFolder('Plates')
      await A.waitText('This folder is empty.', 20000)
      assert(await A.shows(link('Share a whole folder')), 'share-a-folder link present')
      assert(!(await A.has({ role: 'textfield', name: 'Filter files in this folder' })), 'no filter over an empty folder')
      await A.shot('s225-A-empty', runDir)
    })
    await r.ok('a member gets the mirroring docs', async () => {
      await B.waitText('Plates', 60000)
      await B.openFolder('Plates')
      await B.waitText('This folder is empty.', 20000)
      assert(await B.shows(link('Mirror a folder to disk')), 'mirror link present')
      await B.shot('s225-B-empty', runDir)
    })
    await r.ok('a folder gone from the disk gets the docs on reconnecting it', async () => {
      renameSync(ownDir, path.join(workDir('moved-'), 'Plates'))
      await A.waitText('Folder is missing on disk', 90000)
      assert(await A.shows(link('Rename a folder, or move it on disk')), 'edit-a-folder link present')
      await A.shot('s225-A-missing', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
