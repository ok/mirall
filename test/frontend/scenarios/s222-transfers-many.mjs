import { mkdirSync, writeFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { Instance } from '../instance.mjs'
import { connectInSpace } from '../helpers.mjs'
import { makeReport, assert, waitFor } from '../assert.mjs'
import { workDir } from '../paths.mjs'

// A folder of 70 files downloaded at 1 MB/s through one slot: the transfers page lists a bounded
// number of the waiting ones, says how many more there are, and counts them all. Pause Downloads
// then holds every one of them: nothing more lands. Resume Downloads puts them back in line behind the
// one slot, so the rows read Waiting again.
const FILES = 70

export default async function s222({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })
  mkdirSync(B.store, { recursive: true })
  writeFileSync(path.join(B.store, 'settings.json'), JSON.stringify({ network: { downloadConcurrency: 1, downloadKBps: 1024 } }))

  const ownDir = path.join(workDir('own-'), 'Stills')
  mkdirSync(ownDir, { recursive: true })
  for (let i = 0; i < FILES; i++) writeFileSync(path.join(ownDir, `still-${String(i).padStart(3, '0')}.raw`), Buffer.alloc(4 * 1024 * 1024, i))
  const landed = () => readdirSync(B.downloadFolder, { recursive: true }).map(String).filter((f) => f.endsWith('.raw')).length

  try {
    await r.ok('B downloads the whole folder as one batch', async () => {
      await A.launch()
      await B.launch()
      await connectInSpace(A, B, { name: 'Aurora' })
      await A.addOwnedFolder(ownDir)
      await B.waitText('Stills', 60000)
      await B.openFolder('Stills')
      await B.selectAllFiles(`Select all ${FILES} files`, 60000)
      await B.waitText(`${FILES} selected`, 20000)
      await B.downloadSelected(FILES)
      await B.waitText('Waiting', 30000)
    })

    await r.ok('the transfers page says how many downloads it does not list', async () => {
      await waitFor(() => B.has({ role: 'button', contains: 'Transfers — ' }), 20000, 'the header counts the downloads')
      await B.click({ role: 'button', contains: 'Transfers — ' })
      await B.waitText('Everything moving between this device', 8000)
      await B.waitText('more downloads', 20000)
      await B.shot('s222-many', runDir)
    })

    await r.ok('Pause Downloads holds every file, and nothing more lands', async () => {
      await B.click({ role: 'button', name: 'Pause Downloads' })
      await waitFor(() => B.has({ role: 'button', name: 'Resume Downloads' }), 30000, 'every download is paused')
      const before = landed()
      assert(before < FILES, 'the batch was still under way')
      await new Promise((resolve) => setTimeout(resolve, 10000))
      assert(landed() === before, `no file lands while paused (${before} before, ${landed()} after)`)
      assert(await B.has({ role: 'button', name: 'Resume Downloads' }), 'and the page still offers Resume Downloads')
      await B.waitText('more downloads', 8000)
      await B.shot('s222-paused', runDir)
    })

    await r.ok('Resume Downloads starts one file and the rest read Waiting', async () => {
      await B.click({ role: 'button', name: 'Resume Downloads' })
      await waitFor(() => B.has({ role: 'button', name: 'Pause Downloads' }), 30000, 'the downloads are under way again')
      await B.waitText('Waiting', 20000)
      const before = landed()
      await waitFor(() => landed() > before, 30000, 'files land one after another')
      await B.shot('s222-resumed', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
