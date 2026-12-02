// The organization's forwarding position, kept in the audit bee beside the rows it points into, and
// the rows from it onward. The position is the next seq to send; absent means nothing is forwarded
// yet, and a purge, which empties the bee, drops it with the rows.
import { auditBee } from './audit-log.js'
import { FORWARD_KEY, evtKey, evtRange } from './audit-keys.js'

export async function readForwardPosition() {
  const bee = auditBee()
  if (!bee) return null
  const node = await bee.get(FORWARD_KEY)
  return Number.isInteger(node?.value) && node.value >= 0 ? node.value : null
}

export async function writeForwardPosition(seq) {
  const bee = auditBee()
  if (!bee || !Number.isInteger(seq) || seq < 0) return
  await bee.put(FORWARD_KEY, seq)
}

export async function clearForwardPosition() {
  const bee = auditBee()
  if (!bee) return
  await bee.del(FORWARD_KEY)
}

// The stored rows from `seq` upward, oldest first, at most `limit` of them.
export async function readRecordsFrom(seq, limit) {
  const bee = auditBee()
  const out = []
  if (!bee) return out
  for await (const entry of bee.createReadStream({ ...evtRange(), gte: evtKey(seq) }, { limit })) out.push(entry.value)
  return out
}
