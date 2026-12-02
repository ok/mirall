import { mkdirSync } from 'node:fs'
import { Instance } from '../instance.mjs'
import { makeReport, assert, waitFor } from '../assert.mjs'
import { startManagedConsole } from '../managed-console.mjs'

const SENT = 'Activity on this computer is sent to Acme Test GmbH'
const WHAT = 'Only what happened and when, never the names of people, files or spaces.'

// While the organization has this computer's activity sent to it, the Activity Log settings and the
// organization's page say so and name it; once the lock goes, neither does.
export default async function s204({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const fixture = await startManagedConsole()
  fixture.serve({ 'audit.enabled': true, 'audit.forwardingEnabled': true })
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 1, env: { ...fixture.env, MIRALL_MANAGED_FORWARD_DELAY_MS: '0' } })
  try {
    await r.ok('the Activity Log settings say where activity goes and what is sent', async () => {
      await A.launch()
      await A.openDeepLink(fixture.link)
      await A.waitText('Connect Mirall to Acme Test GmbH?', 20000)
      await A.click({ role: 'button', name: 'Connect' })
      await A.waitText('Connected to Acme Test GmbH', 15000)
      await A.gotoSettings('Activity Log')
      await A.waitText(SENT, 10000)
      assert(await A.hasText(WHAT), 'what is sent and what is not')
      assert(!(await A.has({ role: 'switch', name: SENT })), 'no control of its own')
      await waitFor(() => fixture.upward.some((u) => u.call === 'audit-ingest'), 30000, 'activity reached the organization')
      await A.shot('s204-settings-sent', runDir)
    })

    await r.ok('the organization page lists it under the Activity Log', async () => {
      await A.openAccount()
      await A.click({ role: 'button', name: 'About Mirall' })
      await waitFor(() => A.has({ role: 'button', name: 'Organization' }), 10000, 'the Organization row')
      await A.click({ role: 'button', name: 'Organization' })
      await A.waitText('Managed by Acme Test GmbH', 8000)
      assert(await A.hasText(`${SENT}. ${WHAT}`), 'the line in the words of the settings')
      await A.shot('s204-organization-sent', runDir)
    })

    await r.ok('without the lock neither page says activity is sent', async () => {
      fixture.serve({ 'audit.enabled': true })
      await waitFor(async () => !(await A.hasText(SENT)), 30000, 'the line gone from the organization page after the poll')
      assert(await A.hasText('Record activity'), 'the recording lock is still listed')
      await A.gotoSettings('Activity Log')
      await A.waitText('Set by Acme Test GmbH', 10000)
      assert(!(await A.hasText(SENT)), 'no line on the Activity Log settings')
    })
  } catch {} finally {
    await fixture.close()
  }
  return { pass: r.summary(), instances: [A] }
}
