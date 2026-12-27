import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Instance } from '../instance.mjs'
import { makeReport, waitFor } from '../assert.mjs'

// The theme choice on Appearance: the families are one radio group, picking one applies and stores
// it, it is still picked after a restart, and a stored family the app does not offer reads as
// Mirall. The command palette's "Change theme…" lands on the group.

const familyRadio = (name) => ({ role: 'radiobutton', name })
const storedFamily = (A) => JSON.parse(readFileSync(join(A.store, 'config.json'), 'utf8')).appearance.family

export default async function s221({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 1 })

  try {
    await r.ok('Appearance offers the theme families as one radio group, Mirall picked', async () => {
      await A.launch()
      await A.gotoSettings('Appearance')
      await A.waitText('Colors for the whole app', 8000)
      if (!(await A.shows({ role: 'radiogroup', name: 'Theme' }))) throw new Error('no Theme radio group')
      for (const name of ['Mirall', 'Solarized', 'Catppuccin', 'Gruvbox', 'High contrast']) {
        if (!(await A.shows(familyRadio(name)))) throw new Error(`no ${name} radio`)
      }
      if ((await A.nodeValue(familyRadio('Mirall'))) !== '1') throw new Error('Mirall is not the picked family')
    })
    await r.ok('picking a family applies it at once and marks it', async () => {
      await A.click(familyRadio('Gruvbox'))
      await waitFor(async () => (await A.nodeValue(familyRadio('Gruvbox'))) === '1', 8000, 'Gruvbox picked')
      if ((await A.nodeValue(familyRadio('Mirall'))) === '1') throw new Error('Mirall is still picked')
      await A.shot('s221-gruvbox', runDir)
    })
    await r.ok('the family is stored and still picked after a restart', async () => {
      await A.quit()
      if (storedFamily(A) !== 'gruvbox') throw new Error(`config.json holds ${storedFamily(A)}`)
      await A.launch({ onboard: false })
      await A.gotoSettings('Appearance')
      await waitFor(async () => (await A.nodeValue(familyRadio('Gruvbox'))) === '1', 8000, 'Gruvbox picked after restart')
    })
    await r.ok('a stored family that is not offered reads as Mirall', async () => {
      await A.quit()
      const configPath = join(A.store, 'config.json')
      const config = JSON.parse(readFileSync(configPath, 'utf8'))
      config.appearance.family = 'not-offered'
      writeFileSync(configPath, JSON.stringify(config))
      await A.launch({ onboard: false })
      await A.gotoSettings('Appearance')
      await waitFor(async () => (await A.nodeValue(familyRadio('Mirall'))) === '1', 8000, 'Mirall picked')
    })
    await r.ok('the palette\'s Change theme… opens Appearance on the theme group', async () => {
      await A.back()
      await A.back()
      await A.press('cmd+k')
      await new Promise((res) => setTimeout(res, 600))
      await A.type({ role: 'combobox' }, 'change theme')
      await A.press('return')
      await A.waitText('Colors for the whole app', 8000)
      await A.shot('s221-from-palette', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A] }
}
