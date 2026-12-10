import { JOIN_REQUEST_FRAME_OVERHEAD } from '../contract/limits.js'
import { buildConfig, defaultOf, ruleOf, tabledKeys } from './runtime-config-schema.js'
import { deriveChannel, versionLabel } from '../contract/release-channel.js'
import { getManagedOverlay, getOrgRelayTest } from './managed-overlay.js'
import { effectiveNetwork } from './managed-effective.js'
/** @import { RelayMode } from '../contract/relay-apply.js' */
/** @import { JsonValue } from '../contract/request-args.js' */

// The live runtime config: one built object, replaced whole by setRuntimeConfig(bootstrap) and
// patched by the live setters. getRuntimeConfig() hands back the raw overrides; the getters below
// hand back the validated read. Reach for a getter unless you specifically want what the host sent.

let config = buildConfig()

export function setRuntimeConfig(next) {
  config = buildConfig(next)
}

function patch(partial) {
  config = buildConfig({ ...config, ...partial })
}

// Validation happens here, when a getter READS, never when the config is built: the live setters
// re-ingest their own output, so buildConfig has to stay a no-op on it. A key with no rule
// resolves to its raw override, so attaching a rule later is one table row rather than an edit
// inside a getter.
function read(key) {
  const spec = ruleOf(key)
  return spec ? spec.rule(config[key], defaultOf(key), spec.min) : config[key]
}

/** @internal the ruled set is the thing a reader is most likely to "complete" by filling in a */
// blank, and every blank is a DoS bound or a user cap. runtime-config-rules.test.js pins the set.
export function _rulesForTests() {
  const ruled = {}
  for (const key of tabledKeys()) {
    const spec = ruleOf(key)
    if (spec) ruled[key] = { rule: spec.rule.name, min: spec.min }
  }
  return { ruled, defaultedKeys: tabledKeys().length }
}

export function getRuntimeConfig() {
  return config
}

export function setDownloadFolder(folder) {
  patch({ downloadFolder: folder })
}

export function setVerbose(verbose) {
  patch({ verbose })
}

// The person's own slot as saved, and whether the pinned identity it needs is waiting on a restart.
// What gets installed is derived from both (network/relay.js installableRelay).
export function setRelayConfig(mode, relay, { identityPending = false } = {}) {
  patch({ relayMode: mode, relay, relayIdentityPending: identityPending })
}

export function setBandwidthLimits({ downloadKBps, uploadKBps } = {}) {
  patch({
    downloadKBps: coerceKBps(downloadKBps, config.downloadKBps),
    uploadKBps: coerceKBps(uploadKBps, config.uploadKBps),
  })
}

// A partial update, so its fallback is the LIVE value rather than the tabled default: omitting a
// direction, or sending a corrupt one, leaves that direction's cap where the user last set it.
function coerceKBps(next, fallback) {
  if (next === undefined || next === null) return fallback
  return typeof next === 'number' && Number.isFinite(next) && next >= 0 ? next : fallback
}

// The version a report names: a dev build has none of its own, and a packaged one always does.
/** @returns {string} */
export function isTransferTraceOn() {
  return config.transferTrace
}

/** @returns {string | null} */
export function getTestRunName() {
  return config.testRunName
}

const NO_LEVERS = Object.freeze({})

// The sizing values and the path check a test run file set; empty in every run without one.
/** @returns {{ inflightCap?: number, stashBytes?: number, recvBufferBytes?: number, sendBufferBytes?: number, pathCheck?: true, pathCheckBytes?: number, deferDrain?: true }} */
export function getTransferLevers() {
  return config.transferLevers ?? NO_LEVERS
}

export function getAppVersionLabel() {
  return versionLabel({ dev: config.dev, appVersion: config.appVersion })
}

/** @returns {string | null} */
export function getStoragePath() {
  return config.storage
}

// The relay in force: the person's own, as boot assembled it or the last setRelayConfig left it,
// with an organization's locked values on top. Leaving drops them; nothing to restore.
/** @returns {{ mode: RelayMode, relay: { [key: string]: JsonValue } | null, identityPending: boolean }} */
export function getRelayConfig() {
  const { relayMode, relay } = effectiveNetwork({ relayMode: config.relayMode, relay: config.relay }, getManagedOverlay(), getOrgRelayTest())
  return { mode: relayMode, relay, identityPending: config.relayIdentityPending }
}

export function getUpgradeKey() {
  return config.upgradeKey
}

export function getPublishOrder() {
  return config.publishOrder
}

export function isMembershipControlBindingEnforced() {
  return config.membershipControlBindingEnforced
}

export function isTopicRefsEnforced() {
  return config.topicRefsEnforced
}

export function isKeyFilesInStore() {
  return config.keyFilesInStore
}

export function getPeerPresenceDwellMs() {
  return read('peerPresenceDwellMs')
}

export function getRelayAuditDwellMs() {
  return read('relayAuditDwellMs')
}

// This device keeps its identity key without an OS keychain, so a backup is its real protection.
export function isIdentityWeak() {
  return config.identityWeak
}

// The backup folder and repository this device uses, as last saved; null until set up.
export function getBackupConfig() {
  return { folder: config.backupFolder, repoId: config.backupRepoId }
}

export function setBackupConfig({ folder, repoId }) {
  patch({ backupFolder: folder, backupRepoId: repoId })
}

export function getRestoreReleaseDwellMs() {
  return read('restoreReleaseDwellMs')
}

export function getDeepReconcileEvery() {
  return read('deepReconcileEvery')
}

export function getDeriveDebounceMs() {
  return read('deriveDebounceMs')
}

export function getIpcKeepaliveMs() {
  return read('ipcKeepaliveMs')
}

export function getIpcKeepaliveGraceMs() {
  return read('ipcKeepaliveGraceMs')
}

export function getForeignPollIntervalMs() {
  return read('foreignPollIntervalMs')
}

export function getForeignFullWalkEvery() {
  return read('foreignFullWalkEvery')
}

export function getListFullReadEvery() {
  return read('listFullReadEvery')
}

export function getCaptureMemberRecordMs() {
  return read('captureMemberRecordMs')
}

export function getSupervisionProbeIntervalMs() {
  return read('supervisionProbeIntervalMs')
}

export function getSupervisionRecoverBudgetMs() {
  return read('supervisionRecoverBudgetMs')
}

export function getReconcileStallWindowMs() {
  return read('reconcileStallWindowMs')
}

export function getLoopYieldBudgetMs() {
  return read('loopYieldBudgetMs')
}

export function getPublishStallWindowMs() {
  return read('publishStallWindowMs')
}

export function getConvergenceStallWindowMs() {
  return read('convergenceStallWindowMs')
}

export function getPublishConcurrency() {
  return read('publishConcurrency')
}

export function getDownloadConcurrency() {
  return read('downloadConcurrency')
}

export function getAdmissionReadTimeoutMs() {
  return read('admissionReadTimeoutMs')
}

export function getPeerCatalogCacheLimit() {
  return read('peerCatalogCacheLimit')
}

export function getListFilesCap() {
  return read('listFilesCap')
}

export function getMaxFilesPerShare() {
  return read('maxFilesPerShare')
}

export function getFreeUpMinBytes() {
  return read('freeUpMinBytes')
}

// The organization-configuration test levers: a signing key a local fixture seals with, the local
// stack's http://127.0.0.1 API, and shortened waits. Production sets none of them.
export function getReleaseChannel() {
  return deriveChannel({ dev: config.dev, appVersion: config.appVersion })
}

export function getManagedLevers() {
  return {
    testSigningKey: config.managedTestSigningKey,
    allowHttp: config.managedAllowHttpLoopback,
    previewTimeoutMs: read('managedPreviewTimeoutMs'),
    driveGraceMs: read('managedDriveGraceMs'),
    httpsPollMs: read('managedHttpsPollMs'),
    reportDelayMs: read('managedReportDelayMs'),
    forwardDelayMs: read('managedForwardDelayMs'),
  }
}

export function getRecentDownloadFolderLimit() {
  return read('recentDownloadFolders')
}

export function getServeChunkMapCacheBytes() {
  return read('serveChunkMapCacheBytes')
}

export function getPeerFrameMaxBytes() {
  return read('peerFrameMaxBytes')
}

// The avatar budget for an avatar that travels INLINE in a peer frame, which is a different
// question from what may be stored at rest: the receiver charges the whole frame against
// peerFrameMaxBytes before it parses it, so an avatar sized by maxAvatarBytes (4x larger) makes
// the frame carrying it disappear unread. Never returns 0 while the frame cap is on —
// sanitizeAvatar reads 0 as "no size bound", so a budget eaten entirely by the overhead clamps to
// 1 byte, which is below the shortest possible data URI and therefore admits nothing.
export function joinRequestAvatarMaxBytes() {
  const frameMax = getPeerFrameMaxBytes()
  if (frameMax === 0) return read('maxAvatarBytes')
  return Math.max(1, frameMax - JOIN_REQUEST_FRAME_OVERHEAD)
}

// KB/s on the wire, bytes/s to callers: the rule validates, the getter converts. A KB is 1,000
// bytes, as in every size and speed the app shows, so a limit reads the same as the rate it holds.
export function getBandwidthLimits() {
  return { download: read('downloadKBps') * 1000, upload: read('uploadKBps') * 1000 }
}

export function getNetImpair() {
  return read('netImpair')
}

export function isLegacyTopicWireForced() {
  return read('testLegacyTopicWire') === true
}

export function isLegacyOwnerLeaveForced() {
  return read('testLegacyOwnerLeave') === true
}

export function areFileWatchersOff() {
  return read('testFileWatchersOff') === true
}

export function getIdentityFrameDropWindow() {
  return { after: read('testDropIdentityFramesAfter'), count: read('testDropIdentityFramesCount') }
}

export function getConnectionCaps() {
  return {
    maxServerConnections: read('maxServerConnections'),
    maxClientConnections: read('maxClientConnections'),
    maxPendingRequesters: read('maxPendingRequesters'),
  }
}

export function getMembershipCaps() {
  return {
    maxMembersPerSpace: read('maxMembersPerSpace'),
    maxApprovalsPerMember: read('maxApprovalsPerMember'),
    maxRequestsPerMember: read('maxRequestsPerMember'),
    maxInvitesPerMember: read('maxInvitesPerMember'),
    peerBeeCaptureMaxBlocks: read('peerBeeCaptureMaxBlocks'),
    maxAvatarBytes: read('maxAvatarBytes'),
  }
}

export function getMirrorDeletionGuard() {
  return {
    minMirrorDeletions: read('minMirrorDeletions'),
    maxMirrorDeletionRatio: read('maxMirrorDeletionRatio'),
  }
}

export function getSweepPurgeGuard() {
  return {
    minSweepPurgeCores: read('minSweepPurgeCores'),
    maxSweepPurgeCores: read('maxSweepPurgeCores'),
    maxSweepPurgeRatio: read('maxSweepPurgeRatio'),
  }
}

export function getPeerFrameLimits() {
  return {
    burst: read('peerFrameBurst'),
    refillMs: read('peerFrameRefillMs'),
    abuseThreshold: read('peerFrameAbuseThreshold'),
  }
}

export function getOverlayServeLimit() {
  return {
    burst: read('overlayServeBurst'),
    refillMs: read('overlayServeRefillMs'),
    abuseThreshold: read('overlayServeAbuseThreshold'),
  }
}

export function getHandshakeRateLimit() {
  return {
    matched: {
      burst: read('handshakeBurst'),
      burstPerTopic: read('handshakeBurstPerTopic'),
      refillMs: read('handshakeRefillMs'),
      abuseThreshold: read('handshakeAbuseThreshold'),
    },
    unmatched: {
      burst: read('handshakeUnmatchedBurst'),
      refillMs: read('handshakeUnmatchedRefillMs'),
      abuseThreshold: read('handshakeUnmatchedAbuseThreshold'),
    },
  }
}

export function getConvergenceConfig() {
  return {
    convergenceTickMs: read('convergenceTickMs'),
    announceBaseMs: read('announceBaseMs'),
    announceCapMs: read('announceCapMs'),
    announceMaxAttempts: read('announceMaxAttempts'),
    dupReciprocalFloorMs: read('dupReciprocalFloorMs'),
    convergenceEscalateTicks: read('convergenceEscalateTicks'),
    convergenceRefreshMinMs: read('convergenceRefreshMinMs'),
    convergenceMaxEscalations: read('convergenceMaxEscalations'),
  }
}
