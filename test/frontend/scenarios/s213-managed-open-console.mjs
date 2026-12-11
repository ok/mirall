import { mkdirSync } from 'node:fs'
import { Instance } from '../instance.mjs'
import { makeReport, assert } from '../assert.mjs'
import { startManagedConsole } from '../managed-console.mjs'

// The way to the Console exists only once the organization's configuration names its address: the
// Organization page, reached here through the native menu's Organization item, has no Administration
// section and the palette no command before that, and both appear, without a restart, when a re-signed configuration brings the address. Nothing here follows
// the link: it would open the browser.
//
// A palette assertion is a string longer than the query typed, since the input's own value is part
// of the window text.
export default async function s213({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const fixture = await startManagedConsole()
  fixture.serve({ 'audit.enabled': true })
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 1, env: fixture.env })

  const palette = async (query) => {
    await A.press('cmd+k')
    await new Promise((res) => setTimeout(res, 600))
    await A.type({ role: 'combobox' }, query)
    await new Promise((res) => setTimeout(res, 400))
  }

  try {
    await r.ok('the menu\'s Organization item opens the page; without a Console address nothing leads to the Console', async () => {
      await A.launch()
      await A.openDeepLink(fixture.link)
      await A.waitText('Connect Mirall to Acme Test GmbH?', 20000)
      await A.click({ role: 'button', name: 'Connect' })
      await A.waitText('Connected to Acme Test GmbH', 15000)
      await palette('console')
      assert(!(await A.hasText('Open Mirall Console')), 'no palette command')
      await A.press('escape')
      await A.clickMenuItem('Managed by Acme Test GmbH…')
      await A.waitText('The organization that manages settings on this computer.', 10000)
      assert(!(await A.hasText('Administration')), 'no Administration section')
      await A.shot('s213-no-address', runDir)
    })

    await r.ok('a re-signed configuration with the address adds the row, named for its audience and host', async () => {
      fixture.serve({ 'audit.enabled': true }, { consoleUrl: 'https://console.acme.example/mirall/' })
      await A.waitText('Administration', 20000)
      assert(await A.hasText('For administrators of Acme Test GmbH · console.acme.example'), 'audience and host')
      assert(await A.has({ role: 'link', contains: 'Mirall Console (opens in browser)' }), 'the row is a link that says it opens in the browser')
      await A.shot('s213-administration', runDir)
    })

    await r.ok('the palette offers the same destination', async () => {
      await palette('console')
      assert(await A.hasText('Open Mirall Console'), 'the command is listed')
      await A.shot('s213-palette', runDir)
      await A.press('escape')
    })
  } catch {} finally {
    await fixture.close()
  }
  return { pass: r.summary(), instances: [A] }
}
