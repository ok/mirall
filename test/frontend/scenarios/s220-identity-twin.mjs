import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { makeReport, waitFor } from '../assert.mjs'
import { setUpBackup, firstBackupDone } from '../helpers.mjs'

const PASS = 'a long enough passphrase'

// A backup restored onto a second computer while the first still runs Mirall: both apps say the
// identity runs elsewhere, hold every change, and offer to keep using this computer only once the
// other is gone. Keeping it lifts the banner and the held controls.
export default async function s220({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const backupDir = path.join(runDir, 's220-backup')
  mkdirSync(backupDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'SecondComputer', bootstrap, slot: 1, total: 2 })
  const create = { role: 'button', name: 'Create Space' }
  const keep = { role: 'button', name: 'Keep using this computer' }
  const lead = 'Your identity is running on another computer'

  try {
    await r.ok('Alice backs up and keeps Mirall running', async () => {
      await A.launch()
      await A.createSpaceOnly('Aurora')
      await A.click({ name: 'Home' })
      await A.click({ role: 'button', name: 'Set up backup' })
      await setUpBackup(A, backupDir, PASS)
      await firstBackupDone(A)
    })
    await r.ok('the backup is restored on a second computer', async () => {
      await B.launch({ onboard: false })
      await B.waitText('Welcome to Mirall', 45000)
      await B.click({ role: 'button', name: 'Already used Mirall? Restore from a backup' })
      await B.nativeChoosePath(backupDir, { trigger: () => B.click({ role: 'button', name: 'Browse… (backup folder)' }) })
      await B.waitText('Found your backup', 15000)
      await B.setRaw({ role: 'textfield', name: 'Passphrase' }, PASS)
      await B.click({ role: 'button', name: 'Show backups' })
      await B.waitText('Another computer backed up into this folder', 60000)
      await B.click({ role: 'checkbox', name: 'My old computer no longer runs Mirall' })
      await B.click({ role: 'button', name: 'Restore' })
      await B.waitText('Aurora', 120000)
    })
    await r.ok('both computers hold every change and say why', async () => {
      for (const peer of [A, B]) {
        await peer.click({ name: 'Home' })
        await peer.waitText(lead, 120000)
        await peer.waitText('Quit Mirall on the other computer', 15000)
        await waitFor(async () => peer.isDisabled(create), 8000, 'Create Space held')
        if (!(await peer.isDisabled(keep))) throw new Error('keeping this computer is offered while the other is connected')
        if (!(await peer.shows({ role: 'link', contains: 'Why only one computer?' }))) throw new Error('no link to the page that explains it')
      }
      await B.shot('s220-twin', runDir)
    })
    await r.ok('once Alice quits, the second computer keeps the identity', async () => {
      await A.quit()
      await B.waitText('If Mirall no longer runs on the other computer', 120000)
      await waitFor(async () => !(await B.isDisabled(keep)), 15000, 'Keep using this computer available')
      await B.click(keep)
      await waitFor(async () => !(await B.hasText(lead)), 15000, 'banner gone')
      await waitFor(async () => !(await B.isDisabled(create)), 15000, 'Create Space available')
      await B.shot('s220-kept', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
