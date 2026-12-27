import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { capDownloads, connectInSpace, SLOW_FILE_BYTES } from '../helpers.mjs'
import { makeReport, assert, waitFor } from '../assert.mjs'
import { workDir } from '../paths.mjs'

// The owner sees who is downloading their loose file: while a peer pulls, the owner's row carries a "Show
// who is downloading" expander that lists the peer with a progress bar of its own; there is none before,
// and it goes once the file has landed. The byte accounting behind it is
// test/integration/peer-download-ledger.
export default async function s73({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })
  capDownloads(B)

  const srcDir = workDir('src-')
  const srcFile = path.join(srcDir, 'payload.bin')
  mkdirSync(srcDir, { recursive: true })
  writeFileSync(srcFile, Buffer.alloc(SLOW_FILE_BYTES, 9))
  const landed = path.join(B.downloadFolder, 'payload.bin')
  const SHOW = { role: 'button', name: 'Show who is downloading' }

  try {
    await r.ok('A shares payload.bin (loose); B sees it as Available', async () => {
      await A.launch()
      await B.launch()
      await connectInSpace(A, B, { name: 'Aurora' })
      await A.addFile(srcFile)
      await A.waitText('payload', 60000)
      await B.waitText('payload', 90000)
      // "Available" requires A's content hash to be advertised → A's publish (the
      // hash) has finished and the row has settled.
      await B.waitText('Available', 90000)
    })

    await r.ok('at rest, A shows NO downloader indicator', async () => {
      await A.focus()
      assert(!(await A.has(SHOW)), 'no downloader indicator before anyone downloads')
      await A.shot('s73-A-at-rest', runDir)
    })

    await r.ok('B downloads; A shows the downloader indicator and the per-peer list', async () => {
      await B.downloadRow()
      assert(await A.shows(SHOW, 15000), 'the indicator is on the owner\'s row')
      await A.shot('s73-A-indicator', runDir)
      await A.click(SHOW)
      assert(await A.shows({ name: 'People and this file' }), 'the list opens')
      assert(await A.shows('Bob'), 'and names Bob')
      assert(await A.shows({ role: 'progressbar', name: "Bob's download" }), 'with a progress bar for Bob')
      await A.shot('s73-A-peer-list', runDir)
      assert(!existsSync(landed), 'all of it while the file was still on its way')
    })

    await r.ok('the file lands on B; A clears the indicator', async () => {
      await waitFor(() => existsSync(landed), 120000, 'payload.bin landed on B')
      await B.waitText('On your device', 30000)
      await A.focus()
      // The indicator is transient: once Bob finishes, the expander disappears.
      await waitFor(async () => !(await A.has(SHOW)), 30000, 'owner indicator clears after completion')
      assert(!(await A.has({ role: 'button', name: 'Hide who is downloading' })),
        'expanded indicator also gone after completion')
      await A.shot('s73-A-settled', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
