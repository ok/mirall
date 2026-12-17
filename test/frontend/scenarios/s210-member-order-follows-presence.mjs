import { mkdirSync } from 'node:fs'
import { Instance } from '../instance.mjs'
import { connectInSpace } from '../helpers.mjs'
import { makeReport, waitFor } from '../assert.mjs'
import { findNode, flatten } from '../tree.mjs'

// Every row of faces and the member list share one order: who is online first, owners ahead of
// members. The viewer has no place of their own, and the order follows a member going offline, on
// the space card as in the space.
export default async function s210({ runDir, bootstrap }) {
  mkdirSync(runDir, { recursive: true })
  const r = makeReport()
  const A = new Instance({ name: 'Alice', bootstrap, slot: 0, total: 2 })
  const B = new Instance({ name: 'Bob', bootstrap, slot: 1, total: 2 })

  // The two members' names in the order the screen holds them, each once.
  const order = async (inst) => {
    const seen = []
    for (const n of flatten(await inst.snap())) {
      if ((n.name === 'Alice' || n.name === 'Bob') && !seen.includes(n.name)) seen.push(n.name)
    }
    return seen.join(',')
  }
  // The card's faces reach assistive tech in its description, in the order the card shows them.
  const cardOrder = async (inst) => {
    const said = findNode(await inst.snap(), { role: 'button', name: 'Open Aurora' })?.description ?? ''
    return ['Alice', 'Bob'].filter((n) => said.includes(n)).sort((a, b) => said.indexOf(a) - said.indexOf(b)).join(',')
  }
  const waitOrder = (inst, want, what) => waitFor(async () => (await order(inst)) === want, 60000, what)
  const waitCardOrder = (inst, want, what) => waitFor(async () => (await cardOrder(inst)) === want, 60000, what)

  try {
    await r.ok('in the space the owner is listed first, on both sides', async () => {
      await A.launch()
      await B.launch()
      await connectInSpace(A, B, { name: 'Aurora' })
      await B.focus()
      if (await B.has({ name: 'Show all' })) await B.click({ name: 'Show all' })
      await waitOrder(B, 'Alice,Bob', 'the member lists the owner before themselves')
      await A.focus()
      if (await A.has({ name: 'Show all' })) await A.click({ name: 'Show all' })
      await waitOrder(A, 'Alice,Bob', 'the owner lists themselves first, as the owner')
    })

    await r.ok('the space card shows the same order', async () => {
      await B.focus()
      await B.back()
      await B.waitText('Create Space', 20000)
      await waitCardOrder(B, 'Alice,Bob', 'the card shows the owner first')
      await B.shot('s210-B-card-both-online', runDir)
    })

    await r.ok('when the owner goes offline, whoever is online comes first, on the card and in the space', async () => {
      await A.quit()
      await waitCardOrder(B, 'Bob,Alice', 'the card shows the online member before the offline owner')
      await B.shot('s210-B-card-owner-offline', runDir)
      await B.click({ name: 'Open Aurora' })
      await B.waitText('Drop to Share', 20000)
      await waitOrder(B, 'Bob,Alice', 'the member list shows the online member first')
    })
  } catch {}
  return { pass: r.summary(), instances: [A, B] }
}
