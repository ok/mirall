import { mkdirSync } from 'node:fs'
import { Instance } from '../instance.mjs'
import { connectInSpace } from '../helpers.mjs'
import { makeReport, assert, waitFor } from '../assert.mjs'

// A member is made an owner while their app is closed, and the creator who did it steps down. When
// they start again they are the owner: their row says so and they hold the row menus. The creator
// is a member like any other from then on: the new owner can make them an owner again, and remove
// them.
export default async function s209({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })

  try {
    await r.ok('A makes B an owner while B is closed, then steps down', async () => {
      await A.launch()
      await B.launch()
      await connectInSpace(A, B, { name: 'Aurora' })
      await A.memberMenuOffered('Bob')
      await B.quit()
      await A.focus()
      await A.memberAction('Bob', 'Make owner')
      await A.waitText('Bob is now an owner of', 30000)
      await A.memberAction('Alice', 'Step down as owner')
      await A.click({ role: 'button', name: 'Step Down' })
      await A.waitText('You are now a member of', 30000)
    })

    await r.ok('B starts again as the owner, with the row menus', async () => {
      await B.launch({ onboard: false })
      // Told on start what changed while the app was closed.
      await B.waitText('Alice made you an owner of', 60000)
      await B.click({ name: 'Open Aurora' })
      await waitFor(async () => {
        if (await B.has({ name: 'Show all' })) await B.click({ name: 'Show all' })
        return B.has({ name: 'Actions for Alice' })
      }, 90000, 'Bob has the row menu for Alice')
      await B.waitText('Owner · Online', 20000)
      await B.shot('s209-B-owner-after-restart', runDir)
      await B.openMemberMenu('Alice')
      assert(!(await B.isDisabled({ name: 'Make owner' })), 'Bob can make the creator an owner again')
      assert(!(await B.isDisabled({ name: 'Remove from space…' })), 'Bob can remove the creator, who stepped down')
      await B.shot('s209-B-menu-on-creator', runDir)
      await B.press('escape')
    })

    await r.ok('the creator is made an owner again, and holds the menus again', async () => {
      await B.memberAction('Alice', 'Make owner')
      await B.waitText('Alice is now an owner of', 30000)
      await A.waitText('Bob made you an owner of', 30000)
      await A.focus()
      await waitFor(() => A.has({ name: 'Actions for Bob' }), 60000, 'Alice has row menus as an owner again')
    })

    await r.ok('the owner who made them an owner again can remove the creator', async () => {
      await B.focus()
      await B.memberAction('Alice', 'Remove from space…')
      await B.waitText('What removing does not do', 8000)
      await B.click({ role: 'button', name: 'Remove', last: true })
      await B.waitText('Alice was removed from', 30000)
      await A.waitText('You were removed from', 60000)
      // The creator has the space open: its screen says it, and no toast offers to open it.
      assert(!(await A.has({ role: 'button', name: 'Open' })), 'no toast offers to open the screen already shown')
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
