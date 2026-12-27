import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { capDownloads, createSpaceWithInvite, joinPending, openJoinRequests, SLOW_FILE_BYTES } from '../helpers.mjs'
import { assert, makeReport, waitFor } from '../assert.mjs'
import { workDir } from '../paths.mjs'

// Two peers download the same loose file and one cancels: the owner's "who is downloading" list drops the
// one who cancelled, keeps the other, and the indicator clears once that one has the file.
export default async function s96({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 3 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 3 })
  const C = new Instance({ name: 'Carol', bootstrap, slot: 2, total: 3 })
  for (const peer of [B, C]) capDownloads(peer)

  const dir = workDir('two-peer-cancel-')
  const big = path.join(dir, 'shared.bin')
  mkdirSync(dir, { recursive: true })
  writeFileSync(big, Buffer.alloc(SLOW_FILE_BYTES, 37))
  const landedB = path.join(B.downloadFolder, 'shared.bin')
  const SHOW = { role: 'button', name: 'Show who is downloading' }
  const pulling = (name) => ({ role: 'progressbar', name: `${name}'s download` })

  try {
    await r.ok('A creates a space; Bob and Carol join and are approved', async () => {
      await A.launch(); await B.launch(); await C.launch()
      const code = await createSpaceWithInvite(A, { name: 'Aurora' })
      await joinPending(B, code)
      await joinPending(C, code)
      await A.focus()
      await openJoinRequests(A, 2)
      await A.click({ role: 'button', contains: 'Approve all' })
      await B.waitText('Drop to Share', 40000)
      await C.waitText('Drop to Share', 40000)
    })

    await r.ok('A shares; both peers see Available', async () => {
      await A.focus()
      await A.addFile(big)
      await A.waitText('shared', 60000)
      for (const P of [B, C]) { await P.focus(); await P.waitText('shared', 90000); await P.waitText('Available', 90000) }
    })

    await r.ok('at rest, A shows no downloader indicator', async () => {
      await A.focus()
      await waitFor(async () => !(await A.has(SHOW)), 5000, 'no indicator at rest')
    })

    await r.ok('both download; Carol cancels and leaves the owner\'s list, Bob stays', async () => {
      await B.downloadRow({ last: true })
      await C.downloadRow({ last: true })
      assert(await A.shows(SHOW, 15000), 'the indicator is on the owner\'s row')
      await A.click(SHOW)
      assert(await A.shows(pulling('Bob')), 'Bob is listed')
      assert(await A.shows(pulling('Carol')), 'and so is Carol')
      await C.click({ role: 'button', name: 'Cancel' })
      await waitFor(async () => !(await A.has(pulling('Carol'))), 10000, 'Carol leaves the list')
      assert(await A.has(pulling('Bob')), 'Bob is still listed')
      assert(!existsSync(landedB), 'while his file is still on its way')
      await A.shot('s96-A-one-left', runDir)
    })

    await r.ok('Bob completes; A clears the indicator', async () => {
      await waitFor(() => existsSync(landedB), 180000, 'Bob receives shared.bin')
      await B.waitText('On your device', 30000)
      await waitFor(async () => !(await A.has(SHOW)) && !(await A.has({ role: 'button', name: 'Hide who is downloading' })), 40000, 'owner indicator clears after the surviving download completes')
      await A.shot('s96-A-settled', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B, C] }
}
