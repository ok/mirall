import { mkdirSync, writeFileSync, copyFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { connectInSpace } from '../helpers.mjs'
import { makeReport, assert, waitFor } from '../assert.mjs'
import { workDir } from '../paths.mjs'

// "Check a File" in Activity Log settings: after a transfer, the receiver and the sender each check
// their own copy, away from the share, and see the same SHA-256 fingerprint. The receiver pastes the
// sender's fingerprint and Mirall compares them. An edited copy reads as different, and a file that
// never moved through Mirall as not found.
const CONTENT = 'Quarterly numbers, final.'
const SHA256 = createHash('sha256').update(CONTENT).digest('hex')
const GROUPED_HEAD = SHA256.slice(0, 4) + ' ' + SHA256.slice(4, 8)

async function checkFile(I, absPath, { again = false } = {}) {
  const trigger = again
    ? () => I.click({ role: 'button', name: 'Check Another File' })
    : () => I.click({ role: 'button', name: 'Check…' })
  await I.nativeChoosePath(absPath, { trigger })
}

export default async function s205({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })

  const srcFile = path.join(workDir('src-'), 'report.txt')
  writeFileSync(srcFile, CONTENT)
  const elsewhere = workDir('moved-')
  const movedCopy = path.join(elsewhere, 'renamed-report.txt')
  const editedCopy = path.join(workDir('edited-'), 'report.txt')
  const unrelated = path.join(workDir('other-'), 'notes.txt')
  writeFileSync(editedCopy, CONTENT + ' Edited.')
  writeFileSync(unrelated, 'never sent')

  try {
    await r.ok('A shares report.txt and B downloads it', async () => {
      await A.launch()
      await B.launch()
      await connectInSpace(A, B, { name: 'Aurora' })
      await A.addFile(srcFile)
      await B.waitText('report.txt', 60000)
      await B.downloadRow()
      const landed = path.join(B.downloadFolder, 'report.txt')
      await waitFor(() => existsSync(landed), 60000, 'the download landed')
      copyFileSync(landed, movedCopy)
    })

    await r.ok('B checks its copy, moved and renamed: identical, with the fingerprint', async () => {
      await B.gotoSettings('Activity Log')
      await B.waitText('Compare with a transfer', 20000)
      await checkFile(B, movedCopy)
      await B.waitText('Identical', 30000)
      await B.waitText('exactly the file you downloaded in Aurora', 5000)
      await B.waitText(GROUPED_HEAD, 5000)
      await B.shot('s205-receiver-identical', runDir)
    })

    await r.ok('B pastes the sender’s fingerprint and Mirall compares it', async () => {
      await B.type({ name: 'Compare with a fingerprint' }, SHA256.toUpperCase())
      await B.waitText('Matches this file’s fingerprint', 5000)
      await B.type({ name: 'Compare with a fingerprint' }, '0'.repeat(64))
      await B.waitText('Doesn’t match this file’s fingerprint', 5000)
    })

    await r.ok('an edited copy is different, an unrelated file is not found', async () => {
      await checkFile(B, editedCopy, { again: true })
      await B.waitText('This copy is different', 30000)
      await B.shot('s205-receiver-different', runDir)
      await checkFile(B, unrelated, { again: true })
      await B.waitText('No transfer of this file found', 30000)
      await B.click({ role: 'button', name: 'Done' })
      assert(!(await B.hasText('No transfer of this file found')), 'Done closes the dialog')
    })

    await r.ok('A checks the original: identical, with the same fingerprint', async () => {
      await A.gotoSettings('Activity Log')
      await A.waitText('Compare with a transfer', 20000)
      // The sender's receipt lands when B confirms its download; check again until it has.
      await waitFor(async () => {
        await checkFile(A, srcFile, { again: await A.hasText('Check Another File') })
        await A.waitText('Check Another File', 30000)
        return await A.hasText('exactly the file you shared in Aurora')
      }, 60000, 'the sender’s copy matches the served row')
      await A.waitText(GROUPED_HEAD, 5000)
      await A.shot('s205-sender-identical', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
