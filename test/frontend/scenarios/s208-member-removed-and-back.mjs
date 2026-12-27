import { mkdirSync } from 'node:fs'
import { Instance } from '../instance.mjs'
import { connectInSpace, joinPending } from '../helpers.mjs'
import { makeReport, assert, waitFor } from '../assert.mjs'

// An owner removes a member. The dialog says what removing does not do; the removed member is
// told, opens the space to a screen that says who removed them, and the space leaves their list
// once they go elsewhere. Asking to come back reaches the owner with who removed them.
export default async function s208({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })
  let code = ''

  try {
    await r.ok('the owner removes the member through the confirm dialog', async () => {
      await A.launch()
      await B.launch()
      code = await connectInSpace(A, B, { name: 'Aurora' })
      // The member is on the spaces list when it happens, so a toast tells them and leads there.
      await B.focus()
      await B.back()
      await B.waitText('Create Space', 20000)
      await A.focus()
      await A.memberAction('Bob', 'Remove from space…')
      await A.waitText('What removing does not do', 8000)
      await A.waitText('Bob keeps the files already on their computer', 8000)
      assert(!(await A.hasText('older version of Mirall')), 'no notice about older versions when everyone applies removals')
      await A.shot('s208-A-remove-dialog', runDir)
      await A.click({ role: 'button', name: 'Remove', last: true })
      await A.waitText('Bob was removed from', 30000)
      await waitFor(async () => !(await A.has({ name: 'Actions for Bob' })), 30000, 'Bob is off the member list')
    })

    await r.ok('the removed member is told and sees who removed them', async () => {
      await B.focus()
      await B.waitText('You were removed from', 60000)
      await B.shot('s208-B-removed-toast', runDir)
      assert(!(await B.hasText('you joined Aurora')), 'the toast that said they were let in is gone')
      await B.click({ role: 'button', name: 'Open', last: true })
      await B.waitText('Alice removed you', 20000)
      await B.waitText('The files you already downloaded stay on your computer', 8000)
      assert(!(await B.has({ name: 'More' })), 'the removed screen has no header actions')
      assert(await B.shows({ role: 'link', contains: 'What happens when someone is removed' }), 'the removed screen links to the docs')
      await B.shot('s208-B-removed-screen', runDir)
    })

    await r.ok('once seen, the space is gone from their list', async () => {
      await B.back()
      await B.waitText('Create Space', 20000)
      await waitFor(async () => !(await B.has({ name: 'Open Aurora, you were removed from this space' })), 20000, 'the removed space left the list')
      assert(!(await B.hasText('You were removed from')), 'the toast went with the notice it opened')
    })

    await r.ok('asking to come back reaches the owner with who removed them', async () => {
      await joinPending(B, code)
      await A.focus()
      await A.waitText('wants to join', 60000)
      await A.waitText('Removed by Alice. Approving lets them back in.', 20000)
      await A.shot('s208-A-come-back-banner', runDir)
      await A.click({ role: 'button', name: 'Approve Bob' })
      await B.waitText('Drop to Share', 60000)
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
