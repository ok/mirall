import { mkdirSync } from 'node:fs'
import { Instance } from '../instance.mjs'
import { makeReport, waitFor } from '../assert.mjs'

// Settings toggles (role=switch, aria-checked) round-trip: "Launch at login" in
// General and "Play sound" in Notifications flip when clicked. Advanced holds the command line's.
// The login service's switch is shown and cannot be used here: the suite runs a source checkout,
// which has no installed back end for a service to run, and no bundled `mirall` command to install.
export default async function s16({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 1 })

  try {
    await r.ok('launch', async () => { await A.launch() })
    await r.ok('General: the launch-at-login switch flips', async () => {
      await A.gotoSettings('General')
      const before = await A.nodeValue({ name: 'Launch at login' })
      await A.click({ name: 'Launch at login' })
      await waitFor(async () => (await A.nodeValue({ name: 'Launch at login' })) !== before, 8000, 'login switch flips')
    })
    await r.ok('General: the keep-sharing switch is shown, disabled, and says it needs an installed Mirall', async () => {
      await A.waitText('Keep sharing when Mirall is closed', 8000)
      await A.waitText('Needs an installed Mirall.', 8000)
      await waitFor(async () => A.isDisabled({ name: 'Keep sharing when Mirall is closed' }), 8000, 'keep-sharing switch disabled')
      await A.shot('s16-general', runDir)
    })
    await r.ok('Advanced: the command line\'s switch is shown, off and disabled, since only an installed Mirall carries the command', async () => {
      await A.gotoSettings('Advanced')
      await A.waitText('Extra tools for using Mirall in other ways, such as from a terminal.', 8000)
      await A.waitText('Install the mirall command', 8000)
      await waitFor(async () => A.isDisabled({ name: 'Install the mirall command' }), 8000, 'command line switch disabled')
      if ((await A.nodeValue({ name: 'Install the mirall command' })) === '1') throw new Error('the command line switch is on in a source checkout')
      await A.shot('s16-advanced', runDir)
    })
    await r.ok('Notifications: the play-sound switch flips', async () => {
      await A.gotoSettings('Notifications')
      const before = await A.nodeValue({ name: 'Play sound' })
      await A.click({ name: 'Play sound' })
      await waitFor(async () => (await A.nodeValue({ name: 'Play sound' })) !== before, 8000, 'sound switch flips')
      await A.shot('s16-notifications', runDir)
    })
  } catch {}
  return { pass: r.summary(), instances: [A] }
}
