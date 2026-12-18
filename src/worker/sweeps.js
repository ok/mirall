// The worker's periodic backstops: presence, invite expiry, overlay-index compaction followed by a
// storage measurement (a boot delay plus an interval) and audit prune. Each one is a missed-event catch-up, never the primary
// path: the live signals (watcher unlinks, invite expiry checks, the audit retention read) already
// enforce the same thing, so a tick that fails or never runs only defers cleanup.
import { Subsystem } from '../shared/core/subsystem.js'
import { overlayBackend } from '../shared/transfer/overlay/index.js'
import { listSpaces } from '../shared/spaces/space.js'
import { reclaimMetaBee } from '../shared/storage/reclaim-journal.js'
import { sweepExpiredInvites } from '../shared/spaces/profile.js'
import { pruneAudit } from '../shared/audit/audit-reclaim.js'
import { measureHistory } from '../shared/storage/storage-history.js'
import { profileWritesPaused } from '../shared/core/restore-guard.js'
import { timedJob } from '../shared/core/job-timing.js'

const PRESENCE_SWEEP_INTERVAL_MS = 60_000
const INVITE_SWEEP_INTERVAL_MS = 60 * 60 * 1000
const AUDIT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000
const INDEX_COMPACT_INTERVAL_MS = 6 * 60 * 60 * 1000
// Long enough that it never competes with the initial publish scan, short enough that a session
// that lasts an afternoon still pays its due pass.
const INDEX_COMPACT_BOOT_DELAY_MS = 5 * 60 * 1000
const LAST_COMPACT_KEY = 'overlay-index-compacted'

// The overlay's local index keeps a chunk map per content hash, and a republish supersedes the old
// hash without retiring its map. Desktop sessions are routinely shorter than the interval, so a
// bare interval would never fire for many users and every launch would restart the clock: the last
// run is persisted and the schedule is "due?", not "6h since this process started".
/** @internal */
export async function compactIndexIfDue() {
  const bee = reclaimMetaBee()
  try {
    await bee.ready()
    const last = (await bee.get(LAST_COMPACT_KEY))?.value?.at ?? 0
    if (Date.now() - last < INDEX_COMPACT_INTERVAL_MS) return false
    const { compactOverlayIndex } = await import('../shared/transfer/overlay/overlay-maintenance.js')
    await compactOverlayIndex()
    await bee.put(LAST_COMPACT_KEY, { at: Date.now() })
    return true
  } finally {
    try { await bee.close() } catch {}
  }
}

// Prune our own expired invite links (reusable-until-expiry records are never consumed).
// Best-effort: enforcement is by timestamp regardless, so a missed run only defers cleanup.
async function sweepAllExpiredInvites() {
  if (profileWritesPaused()) return
  for (const s of await listSpaces()) await sweepExpiredInvites(s.spaceId)
}

export class Sweeps extends Subsystem {
  constructor(name, deps) { super(name, deps); this.require('auditLog') }

  async _open() {
    const { log } = this

    // Backstop for catalog-backed shares: tombstone catalog entries whose source vanished
    // (watcher unlinks cover the live case; this catches missed events).
    this.timers.setInterval(() => {
      timedJob('presence-sweep', () => overlayBackend.sweepPresence()).catch((err) => log.debug('presence sweep failed:', err.message))
    }, PRESENCE_SWEEP_INTERVAL_MS)

    this.timers.setInterval(() => {
      sweepAllExpiredInvites().catch((err) => log.debug('invite sweep failed:', err.message))
    }, INVITE_SWEEP_INTERVAL_MS)
    sweepAllExpiredInvites().catch((err) => log.debug('invite sweep failed:', err.message))

    // The measurement follows the compaction, so the Storage screen reads what the compaction left.
    const maintain = () => timedJob('index-maintain', async () => {
      await compactIndexIfDue().catch((err) => log.debug('overlay index compaction failed:', err.message))
      await measureHistory().catch((err) => log.debug('storage history measurement failed:', err.message))
      this.deps.ipc?.emit('event:storage-updated', {})
    })
    this.timers.setTimeout(maintain, INDEX_COMPACT_BOOT_DELAY_MS)
    this.timers.setInterval(maintain, INDEX_COMPACT_INTERVAL_MS)

    // The prune reads and writes the audit bee, so it runs only when that bee actually opened —
    // a failed AuditLog._open must not turn every daily tick into a rejection.
    if (this.deps.auditLog.opened) {
      pruneAudit().catch((err) => log.warn('audit prune failed:', err.message))
      this.timers.setInterval(() => {
        pruneAudit().catch((err) => log.debug('audit prune failed:', err.message))
      }, AUDIT_PRUNE_INTERVAL_MS)
    }
  }
}
