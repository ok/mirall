import { mkdirSync } from 'node:fs'
import { Instance } from '../instance.mjs'
import { connectInSpace } from '../helpers.mjs'
import { makeReport, assert, waitFor } from '../assert.mjs'

// Roles in the member list. The creator is the owner and says so in their row; a member sees the
// roles and no row menus. The only owner can neither step down nor leave, and both controls say
// why. Making the member an owner opens both; stepping down asks first.
export default async function s207({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })

  try {
    await r.ok('the owner sees their role and a menu per row; the member sees no menus', async () => {
      await A.launch()
      await B.launch()
      await connectInSpace(A, B, { name: 'Aurora' })
      await A.focus()
      await A.openMemberMenu('Bob')
      assert(await A.shows({ name: 'Make owner' }), 'the row menu offers Make owner')
      assert(await A.shows({ name: 'Remove from space…' }), 'the row menu offers Remove from space')
      await A.press('escape')
      await A.waitText('Owner · Online', 20000)
      await A.shot('s207-A-owner-list', runDir)
      await B.focus()
      if (await B.has({ name: 'Show all' })) await B.click({ name: 'Show all' })
      await B.waitText('Owner · Online', 30000)
      assert(!(await B.has({ name: 'Actions for Alice' })), 'a member has no row menu')
    })

    await r.ok('the only owner cannot step down or leave, and is told why', async () => {
      await A.focus()
      await A.openMemberMenu('Alice')
      assert(await A.isDisabled({ name: 'Step down as owner' }), 'Step down is switched off')
      await A.waitText('A space needs an owner', 8000)
      await A.shot('s207-A-step-down-off', runDir)
      await A.press('escape')
      await A.click({ name: 'More' })
      await A.waitText('You are the only owner', 8000)
      assert(await A.isDisabled({ name: 'Leave Space' }), 'Leave Space is switched off')
      await A.shot('s207-A-leave-off', runDir)
      await A.press('escape')
    })

    await r.ok('Make owner acts at once; the new owner gets the menus', async () => {
      await A.memberAction('Bob', 'Make owner')
      await A.waitText('Bob is now an owner of', 30000)
      await B.waitText('Alice made you an owner of', 30000)
      await B.focus()
      await waitFor(() => B.has({ name: 'Actions for Alice' }), 60000, 'Bob has row menus as an owner')
    })

    await r.ok('stepping down asks first, then leaves the other as the owner', async () => {
      await A.focus()
      await A.memberAction('Alice', 'Step down as owner')
      await A.waitText('Step down as owner?', 8000)
      await A.waitText('Only another owner can make you an owner again', 8000)
      await A.shot('s207-A-step-down-dialog', runDir)
      await A.click({ role: 'button', name: 'Step Down' })
      await A.waitText('You are now a member of', 30000)
      await B.waitText('Alice stepped down as owner of', 30000)
      await waitFor(async () => !(await A.has({ name: 'Actions for Bob' })), 30000, 'Alice has no row menus as a member')
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
