import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { capDownloads, connectInSpace, SLOW_FILE_BYTES } from '../helpers.mjs'
import { assert, makeReport, waitFor } from '../assert.mjs'
import { workDir } from '../paths.mjs'

// The owner's "who is downloading" indicator (s73) follows a peer that pauses: it says so while the peer is
// paused, and clears once the peer has resumed and finished. The accounting is test/integration/serve-ledger.
export default async function s95({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })
  capDownloads(B)

  const dir = workDir('sender-paused-')
  const big = path.join(dir, 'feed.bin')
  mkdirSync(dir, { recursive: true })
  writeFileSync(big, Buffer.alloc(SLOW_FILE_BYTES, 31))
  const landed = path.join(B.downloadFolder, 'feed.bin')
  const SHOW = { role: 'button', name: 'Show who is downloading' }

  try {
    await r.ok('A shares a big loose file; B sees it Available', async () => {
      await A.launch()
      await B.launch()
      await connectInSpace(A, B, { name: 'Aurora' })
      await A.addFile(big)
      await A.waitText('feed', 60000)
      await B.waitText('feed', 90000)
      // Row-scoped: the owner may still be indexing, and a whole-window "Available" matches
      // other text long before this row's Download control exists.
      await waitFor(() => B.has({ name: 'feed.bin: Available' }), 90000, "B's row turns Available")
    })

    await r.ok('B downloads then pauses; A shows the paused peer', async () => {
      await B.downloadRow({ last: true })
      assert(await A.shows(SHOW, 15000), 'the indicator is on the owner\'s row')
      await A.shot('s95-A-indicator', runDir)
      await B.click({ role: 'button', name: 'Pause Download' })
      assert(await B.shows({ role: 'button', name: 'Resume' }, 15000), 'the download is paused')
      // Read from the opened list: what the closed indicator shows is inside a button, which hides its content
      // from the accessibility tree.
      await A.click(SHOW)
      await A.waitText('Paused', 15000)
      await A.shot('s95-A-peer-paused', runDir)
      assert(!existsSync(landed), 'the file is still on its way')
      await B.click({ role: 'button', name: 'Resume' })
    })

    await r.ok('B completes; A clears the downloader indicator', async () => {
      await waitFor(() => existsSync(landed), 180000, 'feed.bin lands on B')
      await B.waitText('On your device', 30000)
      await A.focus()
      await waitFor(async () => !(await A.has(SHOW)) && !(await A.has({ role: 'button', name: 'Hide who is downloading' })), 30000, 'owner indicator clears after completion')
      await A.shot('s95-A-settled', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
