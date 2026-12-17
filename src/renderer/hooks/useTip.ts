// The feature tip due on the Spaces screen. It shares the storage scope with the backup status: the
// backup question holds the slot first, so an answer to it is what can make a tip due. Two of the
// facts a tip reads are the window process's, so they travel with the question.
import { useQuery } from '../store/useQuery.js'
import { getPrefs } from '../notifications/prefs.js'

const TIP_SCOPES = [{ kind: 'storage' }]

export function useTip(openAtLogin: boolean | undefined) {
  const alerts = getPrefs()
  const deliveredAlerts = alerts.enabled && alerts.events.fileReceived
  return useQuery('tips:due', { openAtLogin, deliveredAlerts }, TIP_SCOPES).data
}
