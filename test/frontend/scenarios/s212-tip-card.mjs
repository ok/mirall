import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Instance } from '../instance.mjs'
import { makeReport, waitFor } from '../assert.mjs'

// A feature tip on Spaces: it waits for the backup question, goes when tips are switched off in General, and
// "Got it" puts it away for good. A tip with nothing to open has "Got it" alone. The harness has no clock, so the record of someone who has used the
// app for a while is written between two launches.
const TIP = 'Did you know? Mirall has a Command Palette'
const UNSHARE_TIP = 'Did you know? Unsharing never deletes a file'
const DAY_MS = 24 * 60 * 60 * 1000
const tipShown = (A) => A.hasText(TIP)
const showTips = { role: 'switch', name: 'Show tips' }

export default async function s212({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 1 })

  try {
    await r.ok('a new user gets the backup question and no tip', async () => {
      await A.launch()
      await A.createSpaceOnly('Aurora')
      await A.click({ name: 'Home' })
      await A.waitText('Protect Your Spaces', 15000)
      if (await tipShown(A)) throw new Error('a tip beside the backup question')
      await A.click({ role: 'button', name: 'Not now' })
      await waitFor(async () => !(await A.has({ role: 'button', name: 'Set up backup' })), 8000, 'offer gone')
      if (await tipShown(A)) throw new Error('a tip in the first week of use')
    })

    await r.ok('after a while of use, a tip is on Spaces with its two actions', async () => {
      await A.quit()
      const record = { v: 1, firstSeenAt: Date.now() - 30 * DAY_MS, days: { count: 3, last: 20200101 } }
      writeFileSync(join(A.store, 'tips-state.json'), JSON.stringify(record))
      await A.launch({ onboard: false })
      await A.waitText(TIP, 30000)
      for (const name of ['Open Command Palette', 'Got it']) {
        if (!(await A.shows({ role: 'button', name }))) throw new Error(`no "${name}" button on the tip`)
      }
      await A.shot('s212-tip', runDir)
    })

    await r.ok('switching tips off in General removes the tip', async () => {
      await A.gotoSettings('General')
      await A.waitText('Launch at login', 8000)
      if ((await A.nodeValue(showTips)) !== '1') throw new Error('Show tips is not on')
      await A.click(showTips)
      await waitFor(async () => (await A.nodeValue(showTips)) === '0', 8000, 'Show tips is off')
      await A.shot('s212-general', runDir)
      await A.click({ name: 'Home' })
      await A.waitText('Aurora', 15000)
      if (await tipShown(A)) throw new Error('a tip with tips switched off')
      await A.gotoSettings('General')
      await A.waitText('Launch at login', 8000)
    })

    await r.ok('switching tips back on brings the same tip back', async () => {
      await A.click(showTips)
      await waitFor(async () => (await A.nodeValue(showTips)) === '1', 8000, 'Show tips is on')
      await A.click({ name: 'Home' })
      await A.waitText(TIP, 15000)
    })

    await r.ok('"Got it" puts it away, and it stays away after a restart', async () => {
      await A.click({ role: 'button', name: 'Got it' })
      await waitFor(async () => !(await tipShown(A)), 8000, 'tip gone')
      await A.relaunch()
      await A.waitText('Aurora', 30000)
      if (await tipShown(A)) throw new Error('the dismissed tip came back')
    })

    await r.ok('a tip with nothing to open offers only "Got it"', async () => {
      await A.quit()
      const weekAgo = Date.now() - 8 * DAY_MS
      const record = {
        v: 1, firstSeenAt: Date.now() - 30 * DAY_MS, days: { count: 3, last: 20200101 },
        shown: { palette: weekAgo }, dismissed: ['palette'], paletteOpened: true, unshared: true,
      }
      writeFileSync(join(A.store, 'tips-state.json'), JSON.stringify(record))
      await A.launch({ onboard: false })
      await A.waitText(UNSHARE_TIP, 30000)
      if (!(await A.shows({ role: 'button', name: 'Got it' }))) throw new Error('no "Got it" button on the tip')
      if (await A.has({ role: 'button', name: 'Open Command Palette' })) throw new Error('a button the tip does not have')
      await A.shot('s212-tip-no-action', runDir)
      await A.click({ role: 'button', name: 'Got it' })
      await waitFor(async () => !(await A.hasText(UNSHARE_TIP)), 8000, 'tip gone')
    })
  } catch {}
  return { pass: r.summary(), instances: [A] }
}
