import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { connectInSpace } from '../helpers.mjs'
import { makeReport, assert, waitFor } from '../assert.mjs'
import { workDir } from '../paths.mjs'

// A mirrored folder that is short of files is one row on the Transfers page, counted and acted on
// as a download in the same state is: the header names it, Pause and Resume move it, the bulk verb
// reaches it, and the row opens its folder.
//
// The folder is mirrored while its owner is away, which keeps it short of files for the whole
// scenario: on loopback a mirror of a reachable owner is whole before the page can be read.
const NAMES = ['track-01.txt', 'track-02.txt', 'track-03.txt']

export default async function s211({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })

  const ownDir = path.join(workDir('own-'), 'Set')
  mkdirSync(ownDir, { recursive: true })
  for (const n of NAMES) writeFileSync(path.join(ownDir, n), 'x'.repeat(64))
  const mirrorDir = workDir('mirror-')

  try {
    await r.ok('launch + connect', async () => {
      await A.launch()
      await B.launch()
      await connectInSpace(A, B, { name: 'Aurora' })
    })

    await r.ok('A shares "Set" and B browses it', async () => {
      await A.addOwnedFolder(ownDir)
      await B.waitText('Set', 60000)
      await B.openFolder('Set')
      await B.waitText(NAMES[0], 60000)
    })

    await r.ok('Alice goes offline and Bob notices', async () => {
      await A.kill()
      await B.waitText('offline', 90000)
      await B.click({ name: 'Back' })
      await B.waitText('Set', 30000)
    })

    await r.ok('B mirrors the folder, and the header names it as needing attention', async () => {
      await B.mirrorShare(mirrorDir)
      await waitFor(() => B.has({ role: 'button', name: 'Transfers — 1 needs attention' }), 60000, 'header names the waiting folder')
    })

    await r.ok('B: the page lists the folder as one row, waiting for its owner', async () => {
      await B.click({ role: 'button', name: 'Transfers — 1 needs attention' })
      await B.waitText('Everything moving between this device', 8000)
      await B.waitText('Owner offline', 15000)
      assert(await B.hasText('Alice is offline'), 'the row says who it waits for')
      assert(await B.hasText('3 files not on this device yet'), 'and how many files are to come')
      assert(!(await B.hasText('No transfers right now')), 'the page is not empty')
      assert(!(await B.hasText('Mirrored folders are syncing')), 'the footnote is gone')
      assert(await B.has({ name: 'Needs attention, 1' }), 'the folder counts under Needs attention')
      assert(await B.has({ role: 'button', name: 'Pause syncing Set' }), 'the row offers Pause')
      assert(await B.has({ role: 'button', name: 'Open Set' }), 'and opens its folder')
      await B.shot('s211-B-mirror-waiting', runDir)
    })

    await r.ok('B: Pause moves the row to Paused and Resume Downloads appears', async () => {
      await B.click({ role: 'button', name: 'Pause syncing Set' })
      await waitFor(() => B.has({ role: 'button', name: 'Resume syncing Set' }), 20000, 'the row offers Resume')
      assert(await B.has({ role: 'button', name: 'Resume Downloads' }), 'the bulk verb reaches the folder')
      assert(await B.has({ name: 'Needs attention, 1' }), 'a paused folder still needs attention')
      await B.shot('s211-B-mirror-paused', runDir)
    })

    await r.ok('B: Resume Downloads resumes the folder', async () => {
      await B.click({ role: 'button', name: 'Resume Downloads' })
      await waitFor(() => B.has({ role: 'button', name: 'Pause syncing Set' }), 20000, 'the folder is waiting again')
      await B.waitText('Owner offline', 10000)
    })

    await r.ok('B: the row opens its folder, and Back leads to its space', async () => {
      await B.click({ role: 'button', name: 'Open Set' })
      await B.waitText(NAMES[0], 15000)
      assert(!(await B.hasText('Everything moving between this device')), 'the transfers page is left')
      await B.click({ name: 'Back' })
      await B.waitText('Set', 15000)
      assert(!(await B.hasText(NAMES[0])), 'the space screen, not the folder')
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
