import { mkdirSync } from 'node:fs'
import b4a from 'b4a'
import idEncoding from 'hypercore-id-encoding'
import { Instance } from '../instance.mjs'
import { makeReport, waitFor } from '../assert.mjs'
import { startManagedConsole } from '../managed-console.mjs'

// An organization's relay lock arriving and leaving while the app runs, under a private relay of the
// person's own. The member identity the worker booted with must not reach the organization's open
// relay, so the app restarts the worker by itself, keeps the screen, and says so until dismissed.
// The invite is the frozen vector s137 uses.
const TICKET = 'mirall://relay/ygqac38xcbqmffk19weyomkrzhny5qbt5oag7iqzbwscj4b88h7758musqus5hrut9afmj5qjorsaigcrtpumig5gg4af6i4uzxjjm1qhz55ppy'
const ORG_RELAY = idEncoding.encode(b4a.alloc(32, 7))
const NOTICE = 'Your organization changed your relay'

export default async function s216({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const fixture = await startManagedConsole()
  fixture.serve({})
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 1, env: fixture.env })
  try {
    await r.ok('a private relay of the person\'s own is live under an organization', async () => {
      await A.launch()
      await A.openDeepLink(fixture.link)
      await A.waitText('Connect Mirall to Acme Test GmbH?', 20000)
      await A.click({ role: 'button', name: 'Connect' })
      await A.waitText('Connected to Acme Test GmbH', 15000)
      await A.gotoSettings('Network')
      await A.click({ name: 'Add relay' })
      await A.type({ name: 'Relay key or invite' }, TICKET)
      await A.click({ name: 'Continue' })
      await A.waitText('Private relay', 8000)
      await A.type({ name: 'Name (optional)' }, 'Family relay')
      await A.click({ name: 'Add relay' })
      await A.waitText('It takes effect when Mirall reconnects', 15000)
      await A.click({ name: 'Reconnect now' })
      await waitFor(async () => !(await A.hasText('It takes effect when Mirall reconnects')), 30000, 'the member identity to apply')
      if (await A.hasText(NOTICE)) throw new Error('the person\'s own change was announced as the organization\'s')
    })

    // REGRESSION (FIX-ORG-RELAY-RUNTIME: an organization's open relay locked while the app ran was
    // dialled under the member identity until the next start.)
    await r.ok('the organization locking its relay restarts the worker by itself and says so', async () => {
      fixture.serve({ 'network.relayKey': ORG_RELAY })
      await A.waitText(NOTICE, 60000)
      if (await A.hasText('Shared Spaces')) throw new Error('the restart dropped the user on the space list')
      await A.waitText('Acme Test GmbH', 8000)
      await A.shot('s216-locked', runDir)
    })

    await r.ok('the notice stays until dismissed', async () => {
      await new Promise((res) => setTimeout(res, 6000))
      await A.waitText(NOTICE, 2000)
      await A.click({ role: 'button', name: 'Dismiss' })
      await waitFor(async () => !(await A.hasText(NOTICE)), 8000, 'the notice dismissed')
    })

    await r.ok('the lock leaving brings the private relay back the same way', async () => {
      fixture.serve({})
      await A.waitText(NOTICE, 60000)
      await A.waitText('Family relay', 15000)
      if (await A.has({ name: 'Reconnect now' })) throw new Error('a restart is still asked of the person')
      await A.shot('s216-unlocked', runDir)
    })
  } catch {} finally {
    await fixture.close()
  }
  return { pass: r.summary(), instances: [A] }
}
