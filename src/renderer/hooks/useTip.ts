// The feature tip due on the Spaces screen. It shares the storage scope with the backup status: the
// backup question holds the slot first, so an answer to it is what can make a tip due.
import { useQuery } from '../store/useQuery.js'

const TIP_SCOPES = [{ kind: 'storage' }]

export function useTip() {
  return useQuery('tips:due', {}, TIP_SCOPES).data
}
