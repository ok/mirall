// Pure description builders for the Profile screen's "This device" rows. Plain JS so it
// unit-tests under brittle-node; `t` is injected to keep it Node-loadable.
/** @import { TFunction } from 'i18next' */
/** @import { AuditConfig, AuditStats, ConnectivityState, Reachability } from '../types/types.js' */

/** @param {TFunction} t @param {ConnectivityState} state @param {number | null | undefined} peerCount */
export function connectionDesc(t, state, peerCount) {
  return t('account.connectionDesc', {
    state: t(`connectivity.${state}`),
    peers: t('settings.networkStatusDesc', { count: peerCount ?? 0 }),
  })
}

// What the Connection row says while the connection is not healthy: the headline Network status
// opens with, so the row names the problem the pulsing avatar ring pointed at. A verdict decides
// the wording only where it agrees with the state: a device that is off the network is offline,
// whatever the last verdict was.
/**
 * @param {ConnectivityState} state
 * @param {Pick<Reachability, 'verdict' | 'cause'> | null | undefined} reachability
 * @returns {{ titleKey: string, tone: 'warning' | 'error' } | null}
 */
export function connectionProblem(state, reachability) {
  if (state === 'online') return null
  const verdict = reachability?.verdict
  if (state === 'offline') {
    const blocked = verdict === 'blocked' && reachability?.cause !== 'os-offline'
    return { titleKey: `networkStatus.verdict.${blocked ? 'blocked' : 'offline'}Title`, tone: 'error' }
  }
  return { titleKey: `networkStatus.verdict.${verdict === 'at-risk' ? 'at-risk' : 'connecting'}Title`, tone: 'warning' }
}

// Never report "0 events" before the stats land — an empty log and an unread one look identical
// to the user, and only one of them is true.
/** @param {TFunction} t @param {AuditConfig | null} config @param {AuditStats | null} stats */
export function activityDesc(t, config, stats) {
  if (!config || !stats) return t('account.activityDesc')
  const kept = t('activityLogSettings.openLogSummary', { count: stats.count })
  return config.enabled ? kept : t('account.recordingOff', { kept })
}
