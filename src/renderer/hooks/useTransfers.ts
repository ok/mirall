// Every transfer on this device, grouped by space. A download's status change pokes its space's
// listings, so the list re-derives on every listing hint in any space; a file starting or ceasing
// to be sent pokes the transfers scope itself.
import { useQuery } from '../store/useQuery.js'
import { TRANSFERS_SCOPES } from '../store/scopes.js'
import type { TransferSpace } from '../../shared/contract/responses.js'

const NONE: TransferSpace[] = []
// The rows of each status a space lists. Tens of thousands can wait at once, and the header reads
// this list on every screen; the counts beside the rows say how many there are.
const LIMIT = 50

export function useTransfers(): TransferSpace[] {
  const { data } = useQuery('transfers:list', { limit: LIMIT }, TRANSFERS_SCOPES, { coalesceMs: 250 })
  return data ?? NONE
}
