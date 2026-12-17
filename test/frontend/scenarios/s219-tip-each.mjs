import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Instance } from '../instance.mjs'
import { makeReport, waitFor } from '../assert.mjs'
import { workDir } from '../paths.mjs'
import { TIP_ORDER } from '../../../src/shared/contract/tips.js'
import { tipView } from '../../../src/renderer/model/tip-view.js'

// Every feature tip as the Spaces card shows it: its title, its words with the space and folder
// filled in, the button that leads to the feature (or "Got it" alone), and a screenshot of each.
// MIRALL_TEST_TIPS offers the tips in order whatever the record says, so this shows each one without
// bringing about what makes it due; when each is due is the unit and integration tests' business.
const here = path.dirname(fileURLToPath(import.meta.url))
const en = JSON.parse(readFileSync(path.join(here, '../../../src/renderer/locales/en/common.json'), 'utf8'))
const words = (key, params) => key.split('.').reduce((at, part) => at[part], en)
  .replace(/{{(\w+)}}/g, (_, name) => params[name])

export default async function s219({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 1, env: { MIRALL_TEST_TIPS: '1' } })
  const ownDir = path.join(workDir('tips-'), 'Rushes')
  mkdirSync(ownDir, { recursive: true })
  writeFileSync(path.join(ownDir, 'take1.txt'), 'take one')
  const context = { spaceName: 'Aurora', folder: 'Rushes', spaceId: 'space', shareId: 'folder' }

  try {
    await r.ok('a space with a folder of its own, and the backup question answered', async () => {
      await A.launch()
      await A.createSpaceOnly('Aurora')
      await A.addOwnedFolder(ownDir)
      await A.waitText('Rushes', 60000)
      await A.click({ name: 'Home' })
      await A.waitText('Protect Your Spaces', 15000)
      await A.click({ role: 'button', name: 'Not now' })
    })

    for (const [i, tip] of TIP_ORDER.entries()) {
      const view = tipView({ tip, context }, true)
      const title = words(view.titleKey, view.params)
      await r.ok(`${i + 1}. ${title}`, async () => {
        await A.waitText(title, 15000)
        const body = words(view.bodyKey, view.params)
        if (!(await A.hasText(body.slice(0, 60)))) throw new Error(`the words are not "${body}"`)
        if (await A.hasText('{{')) throw new Error('a placeholder was left unfilled')
        if (view.actionKey) {
          const action = words(view.actionKey, view.params)
          if (!(await A.has({ role: 'button', name: action }))) throw new Error(`no "${action}" button`)
        }
        await A.shot(`s219-${String(i + 1).padStart(2, '0')}-${tip}`, runDir)
        await A.click({ role: 'button', name: 'Got it' })
        await waitFor(async () => !(await A.hasText(title)), 8000, `${tip} put away`)
      })
    }

    await r.ok('after the last tip, the slot is empty', async () => {
      await A.waitText('Aurora', 8000)
      if (await A.has({ role: 'button', name: 'Got it' })) throw new Error('a tip after the last one')
    })
  } catch {}
  return { pass: r.summary(), instances: [A] }
}
